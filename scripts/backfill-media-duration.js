#!/usr/bin/env node
// Backfill play length (File.duration, seconds) for audio and video uploaded
// before it was measured at upload, then copy it onto the attachment
// snapshots that reference each file -- Post, Page, Reply and the
// denormalized FeedItems copy. See methods/files/probeDuration.js.
//
// Idempotent: only touches files whose duration is still unset. Files are
// copied to a temp file one at a time (ffprobe needs a seekable path).
//
// Usage:
//   node scripts/backfill-media-duration.js              # dry run (counts only)
//   node scripts/backfill-media-duration.js --write      # apply
//   node scripts/backfill-media-duration.js --write --limit 50

import "dotenv/config";
import mongoose from "mongoose";
import { createWriteStream } from "fs";
import { unlink } from "fs/promises";
import { pipeline } from "stream/promises";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { getStorageAdapter } from "../methods/files/index.js";
import { probeDuration } from "../methods/files/probeDuration.js";

const raw = (name, collection) =>
  mongoose.model(name, new mongoose.Schema({}, { strict: false, collection }));
const RawFile = raw("RawFile", "files");
const RawPost = raw("RawPost", "posts");
const RawPage = raw("RawPage", "pages");
const RawReply = raw("RawReply", "replies");
const RawFeed = raw("RawFeed", "feeditems");

const args = process.argv.slice(2);
const DRY_RUN = !args.includes("--write");
const limitIdx = args.indexOf("--limit");
const LIMIT = limitIdx >= 0 ? parseInt(args[limitIdx + 1], 10) : 0;

async function patchAttachments(fileId, duration) {
  const arrayFilters = [{ "elem.fileId": fileId }];
  const results = await Promise.all([
    ...[RawPost, RawPage, RawReply].map((M) =>
      M.updateMany(
        { "attachments.fileId": fileId },
        { $set: { "attachments.$[elem].duration": duration } },
        { arrayFilters }
      )
    ),
    RawFeed.updateMany(
      { "object.attachments.fileId": fileId },
      { $set: { "object.attachments.$[elem].duration": duration } },
      { arrayFilters }
    ),
  ]);
  return results.reduce((n, r) => n + (r.modifiedCount || 0), 0);
}

async function main() {
  const mongoUrl = process.env.MONGO_URI || process.env.MONGO_URL || "mongodb://localhost:27017/kowloon";
  await mongoose.connect(mongoUrl);
  console.log(DRY_RUN ? "DRY RUN -- pass --write to apply changes" : "WRITE MODE");

  const storage = await getStorageAdapter();
  const query = {
    mediaType: { $regex: /^(audio|video)\// },
    storageKey: { $exists: true, $ne: null },
    deletedAt: null,
    $or: [{ duration: null }, { duration: { $exists: false } }],
  };
  const cursor = RawFile.find(query).limit(LIMIT > 0 ? LIMIT : 0).lean().cursor();

  let processed = 0;
  let unknown = 0;
  let snapshots = 0;
  let errored = 0;
  for await (const file of cursor) {
    if (DRY_RUN) {
      console.log(`  ${file.id}  [${file.mediaType}]`);
      processed++;
      continue;
    }
    const tmp = join(tmpdir(), `kowloon-dur-${randomUUID()}`);
    try {
      await pipeline(await storage.getStream(file.storageKey), createWriteStream(tmp));
      const duration = await probeDuration(tmp);
      if (duration == null) {
        unknown++;
        console.log(`  ${file.id}: length unknown, skipped`);
      } else {
        await RawFile.updateOne({ _id: file._id }, { $set: { duration } });
        snapshots += await patchAttachments(file.id, duration);
        processed++;
      }
    } catch (err) {
      errored++;
      console.error(`  Error on ${file.id}: ${err.message}`);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  console.log("");
  console.log(`Files ${DRY_RUN ? "to process" : "measured"}: ${processed}`);
  if (!DRY_RUN) {
    console.log(`Length unknown: ${unknown}`);
    console.log(`Attachment snapshots updated: ${snapshots}`);
  }
  console.log(`Errors: ${errored}`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
