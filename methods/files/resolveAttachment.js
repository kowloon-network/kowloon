// methods/files/resolveAttachment.js
// Resolves raw attachment references — legacy bare strings, the client's
// {fileId, title, alt} create/update shape, or already-resolved objects sent
// back by edit screens — into persisted Attachment subdocuments (see
// schema/subschema/Attachment.js). One batched File lookup for the whole
// array, not N queries.

import { File } from "#schema";
import { fileIdFromValue } from "./fileRef.js";
import { parseFocus } from "./focusPoint.js";

export function mapKind(mediaType) {
  const mt = String(mediaType || "");
  if (mt.startsWith("image/")) return "photo";
  if (mt.startsWith("video/")) return "video";
  if (mt.startsWith("audio/")) return "audio";
  return "file";
}

// Normalize one raw entry to { fileId, title?, alt? }, or null if no fileId
// can be resolved — dropped, since Kowloon-only federation means every
// legitimate attachment always has one.
function normalizeEntry(raw) {
  if (typeof raw === "string") {
    const fileId = fileIdFromValue(raw);
    return fileId ? { fileId } : null;
  }
  if (raw && typeof raw === "object") {
    const fileId = raw.fileId || fileIdFromValue(raw.url) || fileIdFromValue(raw.id);
    if (!fileId) return null;
    // `name` is the AS2 wire field (normalizeInboundActivity.js); `title` is
    // the client's create/update shape. mediaType is wire-carried metadata
    // (#53) — only meaningful as a fallback for a not-yet-hydrated remote file.
    // `focus` lets an edit screen move the focus point after posting.
    return {
      fileId,
      title: raw.title ?? raw.name,
      alt: raw.alt ?? raw.summary,
      mediaType: raw.mediaType,
      focus: parseFocus(raw.focus),
    };
  }
  return null;
}

// A media title is only ever what the person typed (Josh, 2026-12-06). Clients
// used to send the picked file's name ("IMG_4213.jpg") as the title, and old
// File records stored it as `name`, so it showed as the photo's title in the
// viewer. Drop a title that is just the uploaded file's name, extension and
// all ("IMG_4213.HEIC" also matches a stored "IMG_4213.jpg", since HEIC
// uploads are renamed on the way in). A typed title that merely equals the
// name WITHOUT an extension ("one" for one.png) is a real title and is kept.
const EXT_RE = /\.[a-z0-9]{1,5}$/i;
const stem = (s) => String(s || "").trim().toLowerCase().replace(EXT_RE, "");
export function userTitle(title, originalFileName) {
  if (typeof title !== "string") return undefined;
  const t = title.trim();
  if (!t) return "";
  if (originalFileName && EXT_RE.test(t) && stem(t) === stem(originalFileName)) return "";
  return t;
}

export async function resolveAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];

  const entries = rawAttachments.map(normalizeEntry).filter(Boolean);
  if (entries.length === 0) return [];

  const fileIds = [...new Set(entries.map((e) => e.fileId))];
  const files = await File.find({ id: { $in: fileIds } })
    .select("id mediaType name summary width height duration focus originalFileName")
    .lean();
  const fileMap = new Map(files.map((f) => [f.id, f]));

  // Unresolved fileId (not yet hydrated for a remote peer, or a race with an
  // in-flight upload) degrades to empty metadata rather than being dropped —
  // it may resolve on a later read once the File record catches up. Until
  // then, prefer whatever mediaType the wire itself carried (#53) over blank.
  return entries.map((entry) => {
    const file = fileMap.get(entry.fileId);
    const mediaType = file?.mediaType || entry.mediaType || "";
    return {
      fileId: entry.fileId,
      mediaType,
      kind: mapKind(mediaType),
      // Only a real, user-typed title -- never the filename (see userTitle).
      name:
        userTitle(entry.title, file?.originalFileName) ??
        userTitle(file?.name, file?.originalFileName) ??
        "",
      alt: entry.alt ?? file?.summary ?? "",
      width: file?.width ?? null,
      height: file?.height ?? null,
      duration: file?.duration ?? null,
      focus: entry.focus ?? parseFocus(file?.focus),
    };
  });
}

export default resolveAttachments;

// For activities from OUR OWN users: every attachment / featured image that
// names a file on this server must actually exist. A missing one used to be
// posted silently without the photo (2026-12-07); now the post is refused so
// the person can try the upload again. Remote (federated) activities keep the
// lenient path above -- their files may not be hydrated yet.
export async function missingLocalFiles({ attachments, image, domain }) {
  const ids = new Set();
  const own = (id) =>
    typeof id === "string" && id.startsWith("file:") &&
    id.split("@").pop().toLowerCase() === String(domain || "").toLowerCase();
  for (const a of Array.isArray(attachments) ? attachments : []) {
    const id = a?.fileId ?? (typeof a === "string" ? fileIdFromValue(a) : null);
    if (own(id)) ids.add(id);
  }
  const img = typeof image === "string" ? fileIdFromValue(image) || image : null;
  if (own(img)) ids.add(img);
  if (ids.size === 0) return [];
  const found = await File.find({ id: { $in: [...ids] }, deletedAt: null }).select("id").lean();
  const have = new Set(found.map((f) => f.id));
  return [...ids].filter((id) => !have.has(id));
}
