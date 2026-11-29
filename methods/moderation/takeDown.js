// methods/moderation/takeDown.js
//
// Take content down for a moderator or admin -- the same end state as the
// author deleting it, plus (hard) immediate removal of what it said and its
// media.
//
// 2026-11-29 audit: the admin and report "remove" paths only set
// deletedAt on the Post, but every read path works from FeedItems, so the
// post stayed in every feed and on its own page, and peers kept pulling it.
// Its photos stayed served too (hard deletes: forever).
//
//   soft: tombstone + drop it from feeds + hide its files (bytes removed
//         later by GC pass 3 after the retention period)
//   hard: soft, plus strip the text now and delete the files now. The
//         tombstone row stays so other servers learn it's gone via the
//         normal tombstone pull (deleting the row hid that from them).

import { Post, Reply, Page, Bookmark, FeedItems, FeedFanOut, File } from "#schema";
import { getStorageAdapter } from "#methods/files/index.js";

const MODELS = { Post, Reply, Page, Bookmark };

const CONTENT_FIELDS = {
  body: "", source: "", summary: "", name: "", title: "", image: "",
  attachments: "", href: "", location: "", tags: "", event: "", content: "",
};

async function deleteStoredFile(file) {
  try {
    const storage = await getStorageAdapter();
    const keys = [file.storageKey, ...Object.values(file.thumbnails || {})].filter(Boolean);
    for (const key of keys) await storage.delete(key).catch(() => {});
  } catch (err) {
    console.error(`[takeDown] storage delete failed for ${file.id}:`, err.message);
  }
}

export default async function takeDown(objectType, objectId, { by, hard = false } = {}) {
  const Model = MODELS[objectType];
  if (!Model) return { ok: false, error: `Can't take down a ${objectType}` };
  const doc = await Model.findOne({ id: objectId }).lean();
  if (!doc) return { ok: false, notFound: true };

  const wasDeleted = Boolean(doc.deletedAt);
  const set = {};
  if (!wasDeleted) Object.assign(set, { deletedAt: new Date(), deletedBy: by || null });
  // Soft takedowns keep the original type so an admin can restore them.
  if (hard) set.type = "Tombstone";
  const update = { ...(Object.keys(set).length ? { $set: set } : {}), ...(hard ? { $unset: CONTENT_FIELDS } : {}) };
  if (Object.keys(update).length) await Model.updateOne({ id: objectId }, update);

  // Out of every feed.
  await FeedItems.deleteMany({ id: objectId });
  await FeedFanOut.deleteMany({ feedItemId: objectId });

  // A reply leaving the thread: keep the parent's count right (first time only).
  if (objectType === "Reply" && !wasDeleted && doc.target) {
    for (const M of [Post, Page, Bookmark]) {
      const r = await M.updateOne({ id: doc.target, replyCount: { $gt: 0 } }, { $inc: { replyCount: -1 } });
      if (r.modifiedCount) break;
    }
  }

  // Its media.
  const files = await File.find({ parentObject: objectId, deletedAt: null }).lean();
  if (hard) {
    for (const f of files) await deleteStoredFile(f);
    if (files.length) await File.deleteMany({ _id: { $in: files.map((f) => f._id) } });
  } else if (files.length) {
    await File.updateMany({ _id: { $in: files.map((f) => f._id) } }, { $set: { deletedAt: new Date() } });
  }

  return { ok: true, files: files.length, alreadyDeleted: wasDeleted };
}
