// methods/backup/restoreUpload.js
// Getting a restore archive from the admin's browser into storage, and back
// out again, without ever holding it in memory.
//
// Why this exists (2026-12-01): restoring a backup larger than 512 MB failed.
// The upload route used multer's memoryStorage with a 512 MB fileSize cap, so
// a bigger archive was refused outright -- and anything under the cap was
// held in RAM whole, then sent with a single PutObject (itself capped at
// 5 GB). Even with the cap lifted, one multi-GB request does not survive the
// path: Node's http server kills a request still uploading after 5 minutes
// (server.requestTimeout) and the installer's Caddy gives a request body 120
// seconds (read_body).
//
// So the browser now sends the archive in parts, one ordinary-sized request
// each, and the server streams every part straight into an S3 multipart
// upload under _restore-tmp/. Nothing is buffered beyond what the socket
// holds, no single request runs long, and a failed part can be retried on
// its own. S3 allows 10,000 parts, so the part size grows with the archive
// (8 MB minimum -> 80 GB before it has to grow).
//
// The single-request form upload (POST /admin/backup/restore) still works
// for older clients; it now streams too (s3StreamStorage below), but is still
// subject to the proxy and Node timeouts above, so large archives need the
// part-by-part route.

import { basename } from 'path'
import { Transform } from 'stream'
import {
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'

export const RESTORE_PREFIX = '_restore-tmp/'
export const MIN_PART_SIZE = 8 * 1024 * 1024     // S3's floor is 5 MB
export const MAX_PART_SIZE = 512 * 1024 * 1024   // S3's ceiling is 5 GB
export const MAX_PARTS = 10000                   // S3's limit
// A part must arrive well inside the proxy's 120 s body timeout even on a
// slow uplink, which is why parts stay small unless the archive is huge.
const PART_HEADROOM = 9000

export class RestoreUploadError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

// Part size for an archive of `size` bytes: 8 MB, or just big enough to stay
// under the part limit with some room for a client that rounds differently.
export function partSizeFor(size) {
  const n = Number(size)
  if (!Number.isFinite(n) || n <= 0) return MIN_PART_SIZE
  const needed = Math.ceil(n / PART_HEADROOM)
  const mb = 1024 * 1024
  return Math.min(MAX_PART_SIZE, Math.max(MIN_PART_SIZE, Math.ceil(needed / mb) * mb))
}

// A storage key for an uploaded archive. The name is the admin's file name,
// reduced to something that can't climb out of the prefix.
export function restoreTmpKey(name, now = Date.now()) {
  const base = basename(String(name || 'archive.tar.gz'))
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120) || 'archive.tar.gz'
  return `${RESTORE_PREFIX}${now}-${base}`
}

export function isRestoreTmpKey(key) {
  if (typeof key !== 'string' || !key.startsWith(RESTORE_PREFIX)) return false
  const rest = key.slice(RESTORE_PREFIX.length)
  return rest.length > 0 && !rest.includes('/') && !rest.includes('\\') && !rest.startsWith('.')
}

function checkKey(key) {
  if (!isRestoreTmpKey(key)) throw new RestoreUploadError('Not a restore upload')
}

function checkUploadId(uploadId) {
  if (typeof uploadId !== 'string' || !uploadId || uploadId.length > 1024) {
    throw new RestoreUploadError('Missing upload id')
  }
}

// ── Part-by-part upload ──────────────────────────────────────────────────────

export async function startRestoreUpload(storage, { name, size } = {}) {
  const declared = Number(size)
  if (size != null && (!Number.isFinite(declared) || declared <= 0)) {
    throw new RestoreUploadError('Archive size must be a positive number of bytes')
  }
  const partSize = partSizeFor(declared)
  if (Number.isFinite(declared) && Math.ceil(declared / partSize) > MAX_PARTS) {
    throw new RestoreUploadError('Archive is too large to upload', 413)
  }
  const key = restoreTmpKey(name)
  const res = await storage.client.send(new CreateMultipartUploadCommand({
    Bucket: storage.bucket,
    Key: key,
    ContentType: 'application/gzip',
  }))
  return { key, uploadId: res.UploadId, partSize, maxParts: MAX_PARTS }
}

// Stream one part (`body` is the request itself) into the multipart upload.
// S3 needs the length up front for a streamed body; the request's
// Content-Length is it.
export async function uploadRestorePart(storage, { key, uploadId, partNumber, body, contentLength }) {
  checkKey(key)
  checkUploadId(uploadId)
  const n = Number(partNumber)
  if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) {
    throw new RestoreUploadError(`Part number must be 1..${MAX_PARTS}`)
  }
  const len = Number(contentLength)
  if (!Number.isInteger(len) || len <= 0) {
    throw new RestoreUploadError('Each part needs a Content-Length', 411)
  }
  if (len > MAX_PART_SIZE) {
    throw new RestoreUploadError('Part is too large', 413)
  }
  const res = await storage.client.send(new UploadPartCommand({
    Bucket: storage.bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: n,
    Body: body,
    ContentLength: len,
  }))
  return { partNumber: n, etag: res.ETag, size: len }
}

// Every part S3 holds for this upload (ListParts pages at 1,000).
export async function listAllParts(storage, { key, uploadId }) {
  const parts = []
  let marker
  for (;;) {
    const res = await storage.client.send(new ListPartsCommand({
      Bucket: storage.bucket,
      Key: key,
      UploadId: uploadId,
      ...(marker != null ? { PartNumberMarker: marker } : {}),
    }))
    for (const p of res.Parts || []) {
      parts.push({ PartNumber: p.PartNumber, ETag: p.ETag, Size: p.Size })
    }
    if (!res.IsTruncated) break
    marker = res.NextPartNumberMarker
    if (marker == null) break
  }
  return parts.sort((a, b) => a.PartNumber - b.PartNumber)
}

// Stitch the parts together. The parts are read back from S3 rather than
// trusted from the client, and must run 1..N without a gap and add up to the
// size the client declared -- otherwise we'd queue a restore of a truncated
// archive, which would fail halfway through, after --drop.
export async function completeRestoreUpload(storage, { key, uploadId, size }) {
  checkKey(key)
  checkUploadId(uploadId)
  const parts = await listAllParts(storage, { key, uploadId })
  if (parts.length === 0) throw new RestoreUploadError('Nothing was uploaded')
  parts.forEach((p, i) => {
    if (p.PartNumber !== i + 1) throw new RestoreUploadError(`Part ${i + 1} is missing`)
  })
  const total = parts.reduce((sum, p) => sum + (Number(p.Size) || 0), 0)
  if (size != null && Number(size) !== total) {
    throw new RestoreUploadError(`Upload is incomplete: received ${total} of ${Number(size)} bytes`)
  }
  await storage.client.send(new CompleteMultipartUploadCommand({
    Bucket: storage.bucket,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: { Parts: parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })) },
  }))
  return { key, size: total, parts: parts.length }
}

export async function abortRestoreUpload(storage, { key, uploadId }) {
  checkKey(key)
  checkUploadId(uploadId)
  await storage.client.send(new AbortMultipartUploadCommand({
    Bucket: storage.bucket,
    Key: key,
    UploadId: uploadId,
  }))
}

// Parts of an upload the browser walked away from sit in the bucket
// (invisible to a normal listing) until aborted. Run hourly by the backup
// worker. Lists without a Prefix: MinIO only honours a prefix here when it
// is a whole object name, so `_restore-tmp/` finds nothing there.
export async function abortStaleRestoreUploads(storage, { olderThanMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  let aborted = 0
  let KeyMarker
  let UploadIdMarker
  for (;;) {
    const res = await storage.client.send(new ListMultipartUploadsCommand({
      Bucket: storage.bucket,
      ...(KeyMarker ? { KeyMarker } : {}),
      ...(UploadIdMarker ? { UploadIdMarker } : {}),
    }))
    for (const u of res.Uploads || []) {
      if (!isRestoreTmpKey(u.Key)) continue
      const started = u.Initiated ? new Date(u.Initiated).getTime() : 0
      if (now - started < olderThanMs) continue
      try {
        await storage.client.send(new AbortMultipartUploadCommand({
          Bucket: storage.bucket, Key: u.Key, UploadId: u.UploadId,
        }))
        aborted++
      } catch { /* best effort */ }
    }
    if (!res.IsTruncated) break
    KeyMarker = res.NextKeyMarker
    UploadIdMarker = res.NextUploadIdMarker
    if (!KeyMarker && !UploadIdMarker) break
  }
  return aborted
}

// ── Single-request form upload (older clients) ───────────────────────────────

// Stream a readable into storage at `key`, multipart, without buffering it.
export async function streamToKey(storage, key, stream, contentType = 'application/octet-stream') {
  let size = 0
  // Count bytes on the way through (a 'data' listener on `stream` itself
  // would start it flowing before the uploader reads it).
  const counter = new Transform({
    transform(chunk, _enc, cb) { size += chunk.length; cb(null, chunk) },
  })
  stream.on('error', (err) => counter.destroy(err))
  stream.pipe(counter)
  await new Upload({
    client: storage.client,
    params: { Bucket: storage.bucket, Key: key, Body: counter, ContentType: contentType },
  }).done()
  return size
}

// A multer storage engine that sends the file straight to _restore-tmp/
// instead of into memory. req.file gets { key, size }.
export function s3StreamStorage(getStorage, { upload = streamToKey, keyFor = restoreTmpKey } = {}) {
  return {
    _handleFile(req, file, cb) {
      Promise.resolve()
        .then(async () => {
          const storage = await getStorage()
          const key = keyFor(file.originalname)
          const size = await upload(storage, key, file.stream, 'application/gzip')
          return { key, size }
        })
        .then((info) => cb(null, info), (err) => {
          file.stream.resume() // drain, so busboy can finish the request
          cb(err)
        })
    },
    _removeFile(req, file, cb) {
      Promise.resolve()
        .then(async () => {
          if (!file.key) return
          const storage = await getStorage()
          await storage.delete(file.key)
        })
        .then(() => cb(null), () => cb(null))
    },
  }
}
