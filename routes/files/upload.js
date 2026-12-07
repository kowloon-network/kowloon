// /routes/files/upload.js
// Handle file uploads via multipart/form-data

import route from '../utils/route.js';
import { getStorageAdapter } from '#methods/files/index.js';
import { validateUploadFile } from '#methods/files/validateUpload.js';
import { createReadStream } from 'fs';
import { unlink, stat } from 'fs/promises';
import { stripMediaMetadata } from '#methods/files/stripMediaMetadata.js';
import { probeDuration } from '#methods/files/probeDuration.js';
import File from '#schema/File.js';
import MediaJob from '#schema/MediaJob.js';
import { canonicalTo } from '#methods/parse/canonicalTo.js';
import isServerAdmin from '#methods/auth/isServerAdmin.js';
import getSettings from '#methods/settings/get.js';

// Thumbnail sizes come from the client; only these are made, at most four
// (2026-11-29 audit: any list was accepted, so one upload could ask for
// thousands of resizes).
const THUMBNAIL_SIZES = [100, 200, 400, 600, 800, 1200];
function allowedThumbnailSizes(raw) {
  let asked;
  try { asked = raw ? JSON.parse(raw) : null; } catch { asked = null; }
  if (!Array.isArray(asked)) return [200, 400];
  const ok = [...new Set(asked.map(Number).filter((n) => THUMBNAIL_SIZES.includes(n)))].slice(0, 4);
  return ok.length ? ok : [200, 400];
}
import { parseFocus, detectFocus } from '#methods/files/focusPoint.js';
import { userTitle } from '#methods/files/resolveAttachment.js';

const MAX_IMAGE_DIMENSION = 2048
// Video types that need async faststart processing
const NEEDS_MEDIA_JOB = new Set(['video/mp4', 'video/quicktime', 'video/x-m4v'])

export default route(
  async (ctx) => {
    // Temp file from multer diskStorage (routes/files/index.js). Also removed
    // there on response end; unlinking here too frees disk promptly.
    try {
      return await handleUpload(ctx);
    } finally {
      if (ctx.req.file?.path) await unlink(ctx.req.file.path).catch(() => {});
      if (ctx.req.strippedPath) await unlink(ctx.req.strippedPath).catch(() => {});
    }
  },
  { allowUnauth: false }
);

async function handleUpload({ req, body, user, setStatus, set }) {
    if (req.multerError) {
      setStatus(413);
      set('error', req.multerError.message || 'File too large');
      return;
    }

    if (!req.file) {
      setStatus(400);
      set('error', 'No file uploaded');
      return;
    }

    const { mimetype, path: rawPath } = req.file;
    let { originalname: originalFileName, size: tempSize } = req.file;
    let tempPath = rawPath;
    // null for audio/video: those are streamed from the temp file to storage
    // without being loaded into memory.
    let buffer = null;
    const { title, summary, thumbnailSizes, parentObject } = body;
    // Default to generating thumbnails; allow opting out by sending "false".
    // The S3Adapter will skip non-image MIME types regardless.
    const generateThumbnail = body.generateThumbnail === 'false' || body.generateThumbnail === false
      ? false
      : true;

    // Validate MIME type against allowlist, verify magic bytes, sanitize SVGs,
    // and re-encode raster images to strip embedded payloads.
    let mimeType;
    try {
      ({ buffer, mimeType } = await validateUploadFile(tempPath, mimetype));
    } catch (err) {
      setStatus(415);
      set('error', err.message);
      return;
    }

    // HEIC/HEIF arrive converted to JPEG; name the file to match.
    if (mimeType === 'image/jpeg' && /\.(heic|heif)$/i.test(originalFileName)) {
      originalFileName = originalFileName.replace(/\.(heic|heif)$/i, '.jpg');
    }

    // Audio/video: remove metadata (location, device, chapters) before it
    // is stored. See methods/files/stripMediaMetadata.js.
    if (!buffer) {
      try {
        const cleaned = await stripMediaMetadata(tempPath, mimeType);
        if (cleaned) {
          req.strippedPath = cleaned;
          tempPath = cleaned;
          tempSize = (await stat(cleaned)).size;
        }
      } catch (err) {
        setStatus(415);
        set('error', err.message);
        return;
      }
    }

    // How long it plays. Read from the stream, so stripping tags above
    // doesn't lose it. null when ffprobe can't tell.
    let duration = null;
    if (!buffer && /^(audio|video)\//.test(mimeType)) {
      duration = await probeDuration(tempPath);
    }

    // Cap raster images to MAX_IMAGE_DIMENSION on the long edge.
    // GIFs and SVGs are excluded — sharp doesn't preserve GIF animation,
    // and SVGs are vector so dimension capping doesn't apply.
    if (buffer && mimeType.startsWith('image/') && mimeType !== 'image/svg+xml' && mimeType !== 'image/gif') {
      try {
        const { default: sharp } = await import('sharp')
        const meta = await sharp(buffer).metadata()
        const longEdge = Math.max(meta.width || 0, meta.height || 0)
        // Bake in EXIF orientation whenever the image carries one — iPhone photos
        // are stored sideways with an Orientation tag. Browsers usually honor it
        // for <img>, but canvas, CSS backgrounds, the mobile app, and federated
        // servers do not, so the image shows rotated there. Normalize the pixels
        // and drop the tag at the source (this also strips EXIF GPS — a privacy win).
        const needsOrient = (meta.orientation ?? 1) > 1
        const needsResize = longEdge > MAX_IMAGE_DIMENSION
        if (needsOrient || needsResize) {
          let pipeline = sharp(buffer).rotate() // auto-orient from EXIF, then strip it
          if (needsResize) {
            // fit:'inside' caps the long edge correctly regardless of post-rotation orientation.
            pipeline = pipeline.resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, {
              fit: 'inside',
              withoutEnlargement: true,
            })
          }
          buffer = await pipeline.toBuffer()
        }
      } catch (err) {
        console.warn('[files/upload] Image normalize/resize failed, using original:', err.message)
      }
    }

    // Focus point: the poster's tap in the composer wins; otherwise detect it.
    // Raster images only (SVG has no pixels to look at; video is cropped
    // centred). Runs after orientation is baked in so the axes match.
    let focus = null;
    if (buffer && mimeType.startsWith('image/') && mimeType !== 'image/svg+xml') {
      focus = parseFocus(body.focus) || (await detectFocus(buffer));
    }

    // Admins may specify an explicit actorId; otherwise use auth user
    let actorId = user.id;
    if (body.actorId && body.actorId !== user.id) {
      const admin = await isServerAdmin(user.id);
      if (!admin) {
        setStatus(403);
        set('error', 'Only admins may upload on behalf of another actor');
        return;
      }
      actorId = body.actorId;
    }

    try {
      const storage = await getStorageAdapter();

      // Always store private in the backend — visibility enforced by the proxy
      const result = buffer
        ? await storage.upload(buffer, {
            originalFileName,
            actorId,
            title,
            summary,
            contentType: mimeType,
            generateThumbnail,
            thumbnailSizes: allowedThumbnailSizes(thumbnailSizes),
            isPublic: false,
          })
        : await storage.uploadStream(createReadStream(tempPath), {
            originalFileName,
            actorId,
            title,
            summary,
            contentType: mimeType,
            size: tempSize,
            isPublic: false,
          });

      // Store thumbnail storage keys (not URLs) — proxy builds URLs at serve time
      let thumbnails = null;
      if (result.thumbnails) {
        thumbnails = {};
        for (const [size] of Object.entries(result.thumbnails)) {
          thumbnails[size] = `thumbnails/${result.key.replace(/\.[^.]+$/, '')}_${size}.webp`;
        }
      }

      // Create the File record first so we get the canonical file.id from the pre-save hook
      const settings = await getSettings();
      const domain = settings?.domain || process.env.DOMAIN || 'localhost';

      const needsJob = NEEDS_MEDIA_JOB.has(mimeType)

      const file = new File({
        actorId,
        // If parentObject is provided, visibility is inherited from it at serve time.
        // Normalize to the canonical scheme so bare "public" etc. don't slip in
        // (they broke cross-server media caching — #71). Empty → @public.
        to: canonicalTo(body.to),
        parentObject: typeof parentObject === 'string' && parentObject.trim()
          ? parentObject.trim()
          : undefined,
        originalFileName,
        // Deliberately no fallback to originalFileName here — a bare filename
        // ("IMG_4213.jpg") isn't a caption anyone wants shown as a title; the
        // original name is already preserved above for anything that needs it
        // (e.g. download-as). Leave name blank when the uploader didn't type one
        // -- or when the "title" a client sent is just the file's own name.
        name: userTitle(title, req.file.originalname) || "",
        summary,
        type: getFileType(mimeType),
        mediaType: result.metadata.contentType,
        extension: originalFileName.split('.').pop()?.toLowerCase(),
        url: 'pending', // filled in below once we have the id
        size: result.metadata.size,
        width: result.metadata.width,
        height: result.metadata.height,
        duration,
        focus,
        storageKey: result.key,
        thumbnails,
        processingStatus: needsJob ? 'pending' : 'ready',
      });

      await file.save(); // pre-save hook sets file.id = file:<_id>@domain

      // Build the canonical app-proxied URL. Honors X-Forwarded-Proto (Caddy /
      // nginx in front of the app) and the actual request Host so dev URLs land
      // at http://kwln.org:3000/... while prod URLs are https://kwln.org/...
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const host  = req.headers['x-forwarded-host'] || req.headers.host || domain;
      const baseUrl = `${proto}://${host}`;
      file.url = `${baseUrl}/files/${file.id}`;
      await file.save();

      // Build thumbnail response URLs (same pattern: /files/<id>?size=<n>)
      const thumbnailUrls = thumbnails
        ? Object.fromEntries(
            Object.keys(thumbnails).map((size) => [
              size,
              `${baseUrl}/files/${file.id}?size=${size}`,
            ])
          )
        : null;

      // Enqueue async processing job for video types that need faststart
      if (needsJob) {
        await MediaJob.create({
          fileId: file.id,
          storageKey: result.key,
          mimeType,
          nextAttemptAt: new Date(),
        })
      }

      setStatus(200);
      set('file', {
        id: file.id,
        url: file.url,
        thumbnails: thumbnailUrls,
        processingStatus: file.processingStatus,
        focus: file.focus ?? null,
        duration: file.duration ?? null,
        metadata: result.metadata,
      });
    } catch (error) {
      console.error('[files/upload] Error:', error);
      setStatus(500);
      set('error', error.message || 'Failed to upload file');
    }
}

function getFileType(mimeType) {
  if (!mimeType) return 'Document';
  if (mimeType.startsWith('image/')) return 'Image';
  if (mimeType.startsWith('video/')) return 'Video';
  if (mimeType.startsWith('audio/')) return 'Audio';
  return 'Document';
}
