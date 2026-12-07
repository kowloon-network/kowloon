// Cache a remote file's metadata AND bytes locally, so our own /files/:id
// proxy can serve it directly instead of clients fetching the origin server
// (see routes/files/serve.js's header comment: storage is private, our own
// proxy is the only public URL — this closes the gap where remote media was
// the one exception).
//
// Cross-server posts reference their media as `file:<id>@<remote-domain>`. The
// receiving server has no File record for those ids, so attachment enrichment
// dropped them entirely — every federated post with an image / audio / video
// showed no media (#71). This fetches (and, since issue #45, signs the
// request to) the origin's `/files/:id/meta`, upserts a local File shadow,
// and — once, per file — fetches the actual
// bytes and stores them locally under a `remote-cache/` key prefix (kept
// separate from real uploads so the GC worker can expire stale cache entries
// without ever touching user-uploaded content; see methods/gc/index.js).
//
// Bytes are fetched with a signed S2S request (methods/federation/signHttpRequest.js
// — the same HTTP-signature scheme used for inbox delivery), so this now also
// works for restricted (circle/group-only) remote media: the origin
// authorizes us by DOMAIN (does the audience have a member on our domain? —
// see methods/visibility/domainHasAudienceMember.js), not by local viewer
// identity. Once cached, WHICH of our own local viewers can see the bytes is
// gated separately by routes/files/serve.js (via methods/files/authorizeFileAccess.js's
// canAccessRemoteParent()) using FeedFanOut — see that function's comment
// for why that's a different mechanism than local files use (issue #57).

import { File } from "#schema";
import kowloonId from "#methods/parse/kowloonId.js";
import isLocalDomain from "#methods/parse/isLocalDomain.js";
import { getStorageAdapter } from "#methods/files/index.js";
import signHttpRequest from "#methods/federation/signHttpRequest.js";
import { isSafeUrl, safeFetch } from "#methods/utils/safeUrl.js";
import { ALLOWED_MIME_TYPES } from "#methods/files/validateUpload.js";
import { parseFocus } from "#methods/files/focusPoint.js";

// SECURITY: a remote origin's /meta response used to choose BOTH the URL we
// fetch bytes from (no SSRF check -- any internal host) AND the Content-Type
// we later serve those bytes with from OUR origin (text/html => stored XSS on
// our domain). Now:
//   - the bytes URL must be on the file's own origin domain and pass the
//     shared SSRF guard (all fetches go through safeFetch, which re-checks
//     every redirect hop);
//   - mediaType is restricted to the same allowlist uploads use, minus SVG
//     (remote SVGs never went through our upload-time SVG sanitizer).
const REMOTE_ALLOWED_MIME_TYPES = new Set(
  [...ALLOWED_MIME_TYPES].filter((t) => t !== "image/svg+xml")
);

export function normalizeRemoteMediaType(mt) {
  const base = String(mt || "").toLowerCase().split(";")[0].trim();
  return REMOTE_ALLOWED_MIME_TYPES.has(base) ? base : "";
}

async function isAllowedBytesUrl(url, domain) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.hostname.toLowerCase() !== String(domain).toLowerCase()) return false;
  return isSafeUrl(url);
}

const FRESH_MS = 24 * 60 * 60 * 1000; // re-fetch a shadow's meta at most daily
const REMOTE_CACHE_PREFIX = "remote-cache";
// Largest remote file we'll copy locally; bigger ones are served by the
// origin instead.
const REMOTE_BYTES_MAX = 100 * 1024 * 1024;

// Read a response body, giving up (null) once it passes `max` bytes.
async function readCapped(res, max) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > max ? null : buf;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// Fetch a remote file's bytes and store them locally. Returns the new
// storageKey, or null on any failure (non-fatal — retried on next hydration,
// or self-healed via serve.js's lazy fallback).
async function fetchAndStoreBytes({ fileId, url, mediaType, extension, actorId, domain }, fetcher) {
  if (!url) return null;
  // Only cache bytes for allowlisted media types, fetched from the file's
  // own origin (see the SECURITY note above).
  if (!normalizeRemoteMediaType(mediaType)) return null;
  if (!(await isAllowedBytesUrl(url, domain))) return null;
  try {
    // Signed so the origin can authorize us for restricted media by domain
    // (see routes/files/serve.js's S2S branch) — harmless/ignored by the
    // origin for public files, which don't check the signature at all.
    const { headers } = await signHttpRequest({ method: "GET", url });
    const res = await fetcher(url, { headers });
    if (!res.ok) return null;
    // Size cap (2026-11-29 audit): the whole body used to be read into
    // memory with no limit, so a hostile server could exhaust the app's RAM.
    const declared = Number(res.headers?.get?.("content-length") || 0);
    if (declared > REMOTE_BYTES_MAX) return null;
    const buffer = await readCapped(res, REMOTE_BYTES_MAX);
    if (!buffer) return null;
    const storage = await getStorageAdapter();
    const safeName = fileId.replace(/[^a-zA-Z0-9]/g, "_") + (extension ? `.${extension}` : "");
    const result = await storage.upload(buffer, {
      originalFileName: safeName,
      actorId,
      contentType: mediaType || undefined,
      generateThumbnail: false,
      isPublic: false,
      prefix: REMOTE_CACHE_PREFIX,
    });
    return result.key;
  } catch {
    return null;
  }
}

// Returns the cached File doc (lean) or null. Never throws.
export async function hydrateRemoteFile(fileId, { fetcher = safeFetch } = {}) {
  if (typeof fileId !== "string" || !fileId.startsWith("file:")) return null;
  const parsed = kowloonId(fileId);
  const domain = parsed?.domain;
  if (!domain || isLocalDomain(domain)) return null; // local file — nothing to do

  const existing = await File.findOne({ id: fileId }).lean();
  const metaFresh =
    existing?.updatedAt && Date.now() - new Date(existing.updatedAt).getTime() < FRESH_MS;

  let doc;
  if (metaFresh) {
    // Metadata is fresh; bytes may still be missing (a prior fetch failed,
    // or this shadow predates byte-caching). Reuse cached metadata instead
    // of hammering /meta again just to retry the bytes.
    const { _id, __v, createdAt, updatedAt, ...rest } = existing;
    doc = rest;
  } else {
    let meta;
    try {
      // Signed for the same reason the bytes fetch below is: as of issue
      // #45, /meta enforces the same authorizeFileAccess() check /files/:id
      // does (it used to have none at all), so an anonymous request for a
      // RESTRICTED file's metadata would now 401 without this. Harmless for
      // public files — authorizeFileAccess() allows those regardless of how
      // the request is authenticated.
      const metaUrl = `https://${domain}/files/${encodeURIComponent(fileId)}/meta`;
      const { headers } = await signHttpRequest({ method: "GET", url: metaUrl });
      const res = await fetcher(metaUrl, { headers: { ...headers, accept: "application/json" } });
      if (!res.ok) return existing || null;
      const body = await res.json();
      meta = body?.file || body?.item || body;
    } catch {
      return existing || null;
    }
    if (!meta) return existing || null;

    doc = {
      id: fileId,
      actorId: meta.actorId || `@${domain}`,
      // A title only if the origin has one -- never the filename (2026-12-06).
      name: meta.name || "",
      summary: meta.summary || "",
      type: meta.type || "",
      mediaType: normalizeRemoteMediaType(meta.mediaType),
      extension: String(meta.extension || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 10),
      // Honest passthrough of the origin's own File.to. NOT the real
      // restriction signal for post attachments — a File's own `to` is
      // almost always "@public" regardless of its parent post's real
      // restriction (same convention locally); it's only a meaningful
      // fallback for files with no parentObject (avatars, server images).
      // Real local gating for attachment files is via parentObject below +
      // methods/files/authorizeFileAccess.js's canAccessRemoteParent().
      to: meta.to || "@public",
      // Propagated from the origin so serve.js knows which (federated) post
      // this belongs to — every attachment File reliably has this set
      // server-side (ActivityParser/handlers/Create's back-link pass), even
      // if the client never supplied it at upload time.
      // ...unless WE already tied this shadow to one of our own objects
      // (adoptRemoteAttachments below: a peer's reply to our post). Our own
      // link is the one that matches how we show it, and the origin's
      // claim about a parent on some third server is worth less than that.
      parentObject: localParentOf(existing) || meta.parentObject || undefined,
      // The origin's own proxy URL — used to fetch bytes below; superseded
      // as the client-facing URL once storageKey is set (fileServeUrl then
      // builds a URL on OUR proxy instead).
      // Must be on the origin's own domain; anything else falls back to the
      // canonical proxy URL there.
      url:
        (typeof meta.url === "string" && (await isAllowedBytesUrl(meta.url, domain)) && meta.url) ||
        `https://${domain}/files/${encodeURIComponent(fileId)}`,
      server: `@${domain}`,
      originDomain: domain,
      size: meta.size,
      width: meta.width,
      height: meta.height,
      duration: Number.isFinite(meta.duration) && meta.duration > 0 ? meta.duration : null,
      focus: parseFocus(meta.focus),
      storageKey: existing?.storageKey,
    };
  }

  if (!doc.storageKey) {
    const key = await fetchAndStoreBytes(
      { fileId, url: doc.url, mediaType: doc.mediaType, extension: doc.extension, actorId: doc.actorId, domain },
      fetcher
    );
    if (key) doc.storageKey = key;
  }

  if (metaFresh && doc.storageKey === existing?.storageKey) {
    return existing; // nothing changed — metadata fresh, bytes still unavailable
  }

  try {
    return await File.findOneAndUpdate(
      { id: fileId },
      { $set: doc },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
  } catch {
    return existing || null;
  }
}

// The shadow's parentObject, if it points at one of OUR objects.
function localParentOf(existing) {
  const p = existing?.parentObject;
  if (typeof p !== "string" || !p) return null;
  const d = kowloonId(p)?.domain;
  return d && isLocalDomain(d) ? p : null;
}

/**
 * Attachments a PEER put on one of OUR objects -- today, a reply from
 * another server to one of our posts (ActivityParser/handlers/Reply).
 *
 * Those replies are listed from here (routes/posts/replies.js), so their
 * attachment URLs point at OUR /files/:id proxy -- but nothing ever made a
 * File record for the peer's file id, so every such attachment 404'd ("File
 * not found"), for every viewer on every server. Feed posts don't hit this
 * because pullFromRemote hydrates their media; inbound replies never did.
 *
 * For each file id on `authorDomain` (a peer may only attach ITS OWN files
 * this way -- otherwise it could re-point a shadow of some third server's
 * restricted media at one of our public posts): hydrate (meta + bytes,
 * signed, so restricted media works too), then pin the shadow's parentObject
 * to `parentObject` -- the reply's ROOT post, whose visibility a reply
 * inherits -- so authorizeFileAccess gates it exactly like the post. If the
 * origin can't be reached right now, a bare shadow is still recorded (origin
 * URL, no bytes) so routes/files/serve.js's cache-miss self-heal can fetch
 * it later. Never throws.
 */
export async function adoptRemoteAttachments(attachments, { parentObject, authorDomain, fetcher = safeFetch } = {}) {
  const owner = String(authorDomain || "").toLowerCase();
  if (!parentObject || !owner || isLocalDomain(owner)) return;
  const byId = new Map();
  for (const a of attachments || []) {
    const fileId = a?.fileId;
    if (typeof fileId !== "string" || !fileId.startsWith("file:")) continue;
    if (kowloonId(fileId)?.domain?.toLowerCase() !== owner) continue;
    if (!byId.has(fileId)) byId.set(fileId, a);
  }
  await Promise.all([...byId.entries()].slice(0, 20).map(async ([fileId, a]) => {
    try {
      await hydrateRemoteFile(fileId, { fetcher });
      // Later re-hydrations keep this link (localParentOf above).
      await File.updateOne(
        { id: fileId },
        {
          $set: { parentObject },
          $setOnInsert: {
            id: fileId,
            actorId: `@${owner}`,
            server: `@${owner}`,
            url: `https://${owner}/files/${encodeURIComponent(fileId)}`,
            mediaType: normalizeRemoteMediaType(a?.mediaType),
            to: "@public",
          },
        },
        { upsert: true }
      );
    } catch {
      /* non-fatal: serve.js self-heals a shadow with no bytes */
    }
  }));
}

// Hydrate many ids concurrently (deduped). Silent per-item failures.
export async function hydrateRemoteFiles(fileIds, opts = {}) {
  const unique = [...new Set((fileIds || []).filter(Boolean))];
  await Promise.all(unique.map((id) => hydrateRemoteFile(id, opts).catch(() => null)));
}
