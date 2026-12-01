// routes/admin/backup.js
// Async backup and restore endpoints. All routes require server admin auth
// (enforced by the parent router in routes/admin/index.js).

import express from 'express'
import multer from 'multer'
import { BackupJob } from '#schema'
import { getStorageAdapter } from '#methods/files/index.js'
import logger from '#methods/utils/logger.js'
import { backupSummary, saveSchedule, deleteBackup } from '#methods/backup/manage.js'
import {
  s3StreamStorage, startRestoreUpload, uploadRestorePart, completeRestoreUpload,
  abortRestoreUpload, RestoreUploadError,
} from '#methods/backup/restoreUpload.js'

const router = express.Router()
// Streams straight to storage -- this used to be memoryStorage with a 512 MB
// cap, which is why bigger restores failed. See methods/backup/restoreUpload.js.
const upload = multer({ storage: s3StreamStorage(getStorageAdapter), limits: { files: 1 } })

const activeJob = () => BackupJob.findOne({ status: { $in: ['pending', 'running'] } })

function uploadError(res, err, what) {
  if (err instanceof RestoreUploadError) return res.status(err.status).json({ error: err.message })
  logger.error(`[admin/backup] ${what} failed`, { error: err.message })
  return res.status(500).json({ error: err.message })
}

async function queueRestore(req, archiveKey, archiveName) {
  const job = await BackupJob.create({
    type: 'restore',
    requestedBy: req.user?.id || 'unknown',
    status: 'pending',
    archiveKey,
    archiveName: archiveName || 'archive.tar.gz',
  })
  logger.info('[admin/backup] Restore job queued', { jobId: job._id, archiveKey })
  return job
}

// ── POST /admin/backup — queue a new backup job ───────────────────────────────

router.post('/', async (req, res) => {
  try {
    const existing = await BackupJob.findOne({ status: { $in: ['pending', 'running'] } })
    if (existing) {
      return res.status(409).json({ error: 'A backup or restore job is already in progress', job: existing })
    }

    const job = await BackupJob.create({
      type: 'backup',
      kind: req.body?.kind === 'database' ? 'database' : 'full',
      trigger: 'manual',
      requestedBy: req.user?.id || 'unknown',
      status: 'pending',
    })

    logger.info('[admin/backup] Backup job queued', { jobId: job._id })
    return res.status(202).json({ job })
  } catch (err) {
    logger.error('[admin/backup] Failed to queue backup', { error: err.message })
    return res.status(500).json({ error: err.message })
  }
})

// ── GET /admin/backup — every backup on the server, plus recent jobs ────────
// (in progress, failed, restores) that aren't finished backups.

router.get('/', async (req, res) => {
  try {
    const [backups, others] = await Promise.all([
      BackupJob.find({ type: 'backup', status: 'done' }).sort({ createdAt: -1 }).lean(),
      BackupJob.find({ $or: [{ type: 'restore' }, { status: { $ne: 'done' } }] })
        .sort({ createdAt: -1 }).limit(10).lean(),
    ])
    const jobs = [...others, ...backups].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    return res.json({ jobs })
  } catch (err) {
    return res.status(500).json({ error: err.message })
  }
})

// ── GET /admin/backup/summary — schedule, space used, estimates, free disk ──

router.get('/summary', async (req, res) => {
  try {
    return res.json(await backupSummary())
  } catch (err) {
    logger.error('[admin/backup] Summary failed', { error: err.message })
    return res.status(500).json({ error: err.message })
  }
})

// ── PUT /admin/backup/schedule — automatic backups on/off ───────────────────
// { database: off|daily|weekly, full: off|daily|weekly, keep, hour (UTC) }

router.put('/schedule', async (req, res) => {
  try {
    const schedule = await saveSchedule(req.body || {})
    logger.info('[admin/backup] Schedule saved', { by: req.user?.id, schedule })
    return res.json({ schedule, ...(await backupSummary()) })
  } catch (err) {
    return res.status(500).json({ error: err.message })
  }
})

// ── GET /admin/backup/:id — get single job status ────────────────────────────

router.get('/:id', async (req, res) => {
  try {
    const job = await BackupJob.findById(req.params.id).lean()
    if (!job) return res.status(404).json({ error: 'Job not found' })
    return res.json({ job })
  } catch (err) {
    return res.status(500).json({ error: err.message })
  }
})

// ── GET /admin/backup/:id/download — stream archive from S3 ──────────────────

router.get('/:id/download', async (req, res) => {
  try {
    const job = await BackupJob.findById(req.params.id).lean()
    if (!job) return res.status(404).json({ error: 'Job not found' })
    if (job.status !== 'done' || !job.archiveKey) {
      return res.status(409).json({ error: 'Archive not ready' })
    }

    const storage = await getStorageAdapter()
    const stream = await storage.getStream(job.archiveKey)

    const filename = job.archiveName || `kowloon-backup-${job._id}.tar.gz`
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.setHeader('Content-Type', 'application/gzip')

    stream.pipe(res)
    stream.on('error', (err) => {
      logger.error('[admin/backup] Stream error on download', { error: err.message })
      if (!res.headersSent) res.status(500).end()
    })
  } catch (err) {
    logger.error('[admin/backup] Download failed', { error: err.message })
    if (!res.headersSent) res.status(500).json({ error: err.message })
  }
})

// ── DELETE /admin/backup/:id — delete job record and archive from S3 ─────────

router.delete('/:id', async (req, res) => {
  try {
    const job = await BackupJob.findById(req.params.id).lean()
    if (!job) return res.status(404).json({ error: 'Job not found' })
    if (['pending', 'running'].includes(job.status)) {
      return res.status(409).json({ error: 'That job is still running' })
    }
    await deleteBackup(job)
    return res.json({ ok: true })
  } catch (err) {
    return res.status(500).json({ error: err.message })
  }
})

// ── Restore upload, part by part ─────────────────────────────────────────────
// POST   /admin/backup/restore/uploads            { name, size } -> { key, uploadId, partSize }
// PUT    /admin/backup/restore/uploads/part?key=&uploadId=&partNumber=   (raw bytes)
// POST   /admin/backup/restore/uploads/complete   { key, uploadId, size, name } -> { job }
// DELETE /admin/backup/restore/uploads?key=&uploadId=
// The archive never sits in memory and no request runs long, so archives of
// many GB get through proxies and Node's request timeout.

router.post('/restore/uploads', async (req, res) => {
  try {
    const existing = await activeJob()
    if (existing) {
      return res.status(409).json({ error: 'A backup or restore job is already in progress', job: existing })
    }
    const storage = await getStorageAdapter()
    const started = await startRestoreUpload(storage, { name: req.body?.name, size: req.body?.size })
    return res.status(201).json(started)
  } catch (err) {
    return uploadError(res, err, 'Starting restore upload')
  }
})

router.put('/restore/uploads/part', async (req, res) => {
  try {
    const storage = await getStorageAdapter()
    const part = await uploadRestorePart(storage, {
      key: req.query.key,
      uploadId: req.query.uploadId,
      partNumber: req.query.partNumber,
      body: req,
      contentLength: req.headers['content-length'],
    })
    return res.json(part)
  } catch (err) {
    if (!req.complete) req.resume() // drain the rest of a refused body
    return uploadError(res, err, 'Restore upload part')
  }
})

router.post('/restore/uploads/complete', async (req, res) => {
  try {
    const { key, uploadId, size, name } = req.body || {}
    const existing = await activeJob()
    if (existing) {
      return res.status(409).json({ error: 'A backup or restore job is already in progress', job: existing })
    }
    const storage = await getStorageAdapter()
    await completeRestoreUpload(storage, { key, uploadId, size })
    const job = await queueRestore(req, key, name)
    return res.status(202).json({ job })
  } catch (err) {
    return uploadError(res, err, 'Completing restore upload')
  }
})

router.delete('/restore/uploads', async (req, res) => {
  try {
    const storage = await getStorageAdapter()
    await abortRestoreUpload(storage, { key: req.query.key, uploadId: req.query.uploadId })
    return res.json({ ok: true })
  } catch (err) {
    return uploadError(res, err, 'Aborting restore upload')
  }
})

// ── POST /admin/backup/restore — upload archive in one request (older clients)
// Streams to storage now, so there is no size cap here -- but a single long
// request can still hit proxy / Node timeouts; the web admin uses the
// part-by-part route above.

router.post('/restore', upload.single('archive'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No archive file uploaded' })

    const existing = await activeJob()
    if (existing) {
      const storage = await getStorageAdapter()
      await storage.delete(req.file.key).catch(() => {})
      return res.status(409).json({ error: 'A backup or restore job is already in progress', job: existing })
    }

    const job = await queueRestore(req, req.file.key, req.file.originalname)
    return res.status(202).json({ job })
  } catch (err) {
    logger.error('[admin/backup] Failed to queue restore', { error: err.message })
    return res.status(500).json({ error: err.message })
  }
})

export default router
