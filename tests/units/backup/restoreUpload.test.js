// Restore uploads stream: the archive goes to storage part by part, and is
// read back out through tar without ever being buffered whole. Restores over
// 512 MB used to fail (multer memoryStorage with a 512 MB cap).

import { spawnSync } from "child_process";
import { randomBytes } from "crypto";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, createReadStream, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { Readable, PassThrough } from "stream";
import {
  partSizeFor, restoreTmpKey, isRestoreTmpKey, startRestoreUpload, uploadRestorePart,
  listAllParts, completeRestoreUpload, abortRestoreUpload, abortStaleRestoreUploads,
  s3StreamStorage, RestoreUploadError, MIN_PART_SIZE, MAX_PARTS,
} from "../../../methods/backup/restoreUpload.js";
import { extractArchiveStream } from "../../../methods/backup/archiveStream.js";

const MB = 1024 * 1024;

// A stand-in S3 client: records every command and answers from `handlers`.
function fakeStorage(handlers = {}) {
  const sent = [];
  return {
    bucket: "test-bucket",
    sent,
    client: {
      async send(cmd) {
        const name = cmd.constructor.name;
        sent.push({ name, input: cmd.input });
        const h = handlers[name];
        return h ? h(cmd.input, sent) : {};
      },
    },
  };
}

describe("part sizing", () => {
  test("8 MB parts until the 10,000-part limit forces them up", () => {
    expect(partSizeFor(600 * MB)).toBe(MIN_PART_SIZE);
    expect(partSizeFor(undefined)).toBe(MIN_PART_SIZE);
    const huge = 200 * 1024 * MB; // 200 GB
    const size = partSizeFor(huge);
    expect(size % MB).toBe(0);
    expect(Math.ceil(huge / size)).toBeLessThan(MAX_PARTS);
  });
});

describe("restore keys", () => {
  test("file names can't climb out of _restore-tmp/", () => {
    const key = restoreTmpKey("../../users/x/../evil name.tar.gz", 42);
    expect(key).toBe("_restore-tmp/42-evil_name.tar.gz");
    expect(isRestoreTmpKey(key)).toBe(true);
    expect(restoreTmpKey("...", 1)).toBe("_restore-tmp/1-archive.tar.gz");
  });

  test("only flat keys under the prefix are accepted", () => {
    expect(isRestoreTmpKey("_restore-tmp/a.tar.gz")).toBe(true);
    expect(isRestoreTmpKey("_backups/a.tar.gz")).toBe(false);
    expect(isRestoreTmpKey("_restore-tmp/../users/a")).toBe(false);
    expect(isRestoreTmpKey("_restore-tmp/")).toBe(false);
    expect(isRestoreTmpKey(undefined)).toBe(false);
  });
});

describe("part-by-part upload", () => {
  test("start opens a multipart upload under _restore-tmp/", async () => {
    const storage = fakeStorage({ CreateMultipartUploadCommand: () => ({ UploadId: "u1" }) });
    const r = await startRestoreUpload(storage, { name: "kowloon-full.tar.gz", size: 3 * 1024 * MB });
    expect(r.uploadId).toBe("u1");
    expect(r.key).toMatch(/^_restore-tmp\/\d+-kowloon-full\.tar\.gz$/);
    expect(r.partSize).toBe(MIN_PART_SIZE);
    expect(storage.sent[0].input).toMatchObject({ Bucket: "test-bucket", Key: r.key });
  });

  test("start refuses a nonsense size", async () => {
    const storage = fakeStorage();
    await expect(startRestoreUpload(storage, { name: "a", size: -5 })).rejects.toBeInstanceOf(RestoreUploadError);
    expect(storage.sent).toHaveLength(0);
  });

  test("a part is passed through as a stream, never buffered", async () => {
    const storage = fakeStorage({ UploadPartCommand: () => ({ ETag: '"e3"' }) });
    const body = new PassThrough();
    const r = await uploadRestorePart(storage, {
      key: "_restore-tmp/1-a.tar.gz", uploadId: "u1", partNumber: "3", body, contentLength: String(8 * MB),
    });
    expect(r).toEqual({ partNumber: 3, etag: '"e3"', size: 8 * MB });
    const input = storage.sent[0].input;
    expect(input.Body).toBe(body); // the request stream itself
    expect(input.ContentLength).toBe(8 * MB);
    expect(input.PartNumber).toBe(3);
  });

  test("parts are refused without a length, out of range, or outside the prefix", async () => {
    const storage = fakeStorage();
    const base = { key: "_restore-tmp/1-a.tar.gz", uploadId: "u1", partNumber: 1, body: Readable.from([]), contentLength: 10 };
    await expect(uploadRestorePart(storage, { ...base, contentLength: undefined })).rejects.toMatchObject({ status: 411 });
    await expect(uploadRestorePart(storage, { ...base, contentLength: 6 * 1024 * MB })).rejects.toMatchObject({ status: 413 });
    await expect(uploadRestorePart(storage, { ...base, partNumber: 0 })).rejects.toBeInstanceOf(RestoreUploadError);
    await expect(uploadRestorePart(storage, { ...base, partNumber: MAX_PARTS + 1 })).rejects.toBeInstanceOf(RestoreUploadError);
    await expect(uploadRestorePart(storage, { ...base, key: "users/a.jpg" })).rejects.toBeInstanceOf(RestoreUploadError);
    expect(storage.sent).toHaveLength(0);
  });

  // 1,500 parts at 8 MB is a ~12 GB archive; ListParts answers 1,000 at a time.
  function pagedParts(count, size = MIN_PART_SIZE, skip = null) {
    const all = Array.from({ length: count }, (_, i) => i + 1)
      .filter((n) => n !== skip)
      .map((n) => ({ PartNumber: n, ETag: `"e${n}"`, Size: size }));
    return (input) => {
      const from = input.PartNumberMarker ?? 0;
      const page = all.filter((p) => p.PartNumber > from).slice(0, 1000);
      const more = all.some((p) => p.PartNumber > (page.at(-1)?.PartNumber ?? Infinity));
      return { Parts: page, IsTruncated: more, NextPartNumberMarker: more ? page.at(-1).PartNumber : undefined };
    };
  }

  test("complete reads every part back from storage, across pages", async () => {
    const storage = fakeStorage({ ListPartsCommand: pagedParts(1500) });
    const r = await completeRestoreUpload(storage, {
      key: "_restore-tmp/1-a.tar.gz", uploadId: "u1", size: 1500 * MIN_PART_SIZE,
    });
    expect(r).toEqual({ key: "_restore-tmp/1-a.tar.gz", size: 1500 * MIN_PART_SIZE, parts: 1500 });
    expect(storage.sent.filter((c) => c.name === "ListPartsCommand")).toHaveLength(2);
    const done = storage.sent.find((c) => c.name === "CompleteMultipartUploadCommand").input;
    expect(done.MultipartUpload.Parts).toHaveLength(1500);
    expect(done.MultipartUpload.Parts[1499]).toEqual({ PartNumber: 1500, ETag: '"e1500"' });
  });

  test("complete refuses a gap or a short upload, so a truncated archive is never restored", async () => {
    const gap = fakeStorage({ ListPartsCommand: pagedParts(5, MIN_PART_SIZE, 3) });
    await expect(completeRestoreUpload(gap, { key: "_restore-tmp/1-a", uploadId: "u1" }))
      .rejects.toThrow("Part 3 is missing");

    const short = fakeStorage({ ListPartsCommand: pagedParts(4) });
    await expect(completeRestoreUpload(short, { key: "_restore-tmp/1-a", uploadId: "u1", size: 5 * MIN_PART_SIZE }))
      .rejects.toThrow(/incomplete/);

    const none = fakeStorage({ ListPartsCommand: () => ({ Parts: [] }) });
    await expect(completeRestoreUpload(none, { key: "_restore-tmp/1-a", uploadId: "u1" }))
      .rejects.toThrow("Nothing was uploaded");

    for (const s of [gap, short, none]) {
      expect(s.sent.some((c) => c.name === "CompleteMultipartUploadCommand")).toBe(false);
    }
  });

  test("abort, and stale uploads are swept", async () => {
    const storage = fakeStorage({
      ListMultipartUploadsCommand: () => ({
        Uploads: [
          { Key: "_restore-tmp/1-old", UploadId: "old", Initiated: new Date(Date.now() - 2 * 86400000) },
          { Key: "_restore-tmp/2-new", UploadId: "new", Initiated: new Date() },
          { Key: "users/a/photo.jpg", UploadId: "media", Initiated: new Date(0) }, // not ours
        ],
      }),
    });
    expect(await abortStaleRestoreUploads(storage)).toBe(1);
    expect(storage.sent[0].input.Prefix).toBeUndefined(); // MinIO ignores a partial prefix
    const aborted = storage.sent.filter((c) => c.name === "AbortMultipartUploadCommand");
    expect(aborted.map((c) => c.input.UploadId)).toEqual(["old"]);

    await abortRestoreUpload(storage, { key: "_restore-tmp/1-old", uploadId: "x" });
    await expect(abortRestoreUpload(storage, { key: "_backups/b", uploadId: "x" })).rejects.toBeInstanceOf(RestoreUploadError);
  });

  test("listAllParts stops when storage stops paging", async () => {
    const storage = fakeStorage({ ListPartsCommand: () => ({ Parts: [{ PartNumber: 1, ETag: "a", Size: 1 }], IsTruncated: true }) });
    expect(await listAllParts(storage, { key: "_restore-tmp/1-a", uploadId: "u" })).toHaveLength(1);
  });
});

describe("single-request upload (multer engine)", () => {
  test("the file stream goes to storage, not into memory", async () => {
    const seen = [];
    const engine = s3StreamStorage(async () => ({ id: "storage" }), {
      keyFor: () => "_restore-tmp/9-a.tar.gz",
      upload: async (storage, key, stream, type) => {
        let n = 0;
        for await (const chunk of stream) n += chunk.length;
        seen.push({ storage, key, type, isStream: typeof stream.pipe === "function" });
        return n;
      },
    });
    const file = { originalname: "a.tar.gz", stream: Readable.from([Buffer.alloc(1000), Buffer.alloc(24)]) };
    const info = await new Promise((resolve, reject) => engine._handleFile({}, file, (e, i) => (e ? reject(e) : resolve(i))));
    expect(info).toEqual({ key: "_restore-tmp/9-a.tar.gz", size: 1024 });
    expect(seen).toEqual([{ storage: { id: "storage" }, key: "_restore-tmp/9-a.tar.gz", type: "application/gzip", isStream: true }]);
  });

  test("a failed upload is reported and the request drained", async () => {
    const engine = s3StreamStorage(async () => ({}), { upload: async () => { throw new Error("s3 down"); } });
    const stream = new PassThrough();
    const file = { originalname: "a.tar.gz", stream };
    const err = await new Promise((resolve) => engine._handleFile({}, file, (e) => resolve(e)));
    expect(err.message).toBe("s3 down");
    expect(stream.readableFlowing).toBe(true);
  });
});

describe("extractArchiveStream", () => {
  const work = mkdtempSync(join(tmpdir(), "bak-extract-test-"));

  function makeArchive(name) {
    const src = join(work, `${name}-src`);
    mkdirSync(join(src, "files", "uploads"), { recursive: true });
    writeFileSync(join(src, "manifest.json"), JSON.stringify({ version: 2 }));
    writeFileSync(join(src, "files", "uploads", "a.bin"), randomBytes(256 * 1024));
    const archive = join(work, `${name}.tar.gz`);
    const r = spawnSync("tar", ["-czf", archive, "-C", src, "manifest.json", "files"]);
    expect(r.status).toBe(0);
    return archive;
  }

  test("extracts a .tar.gz from a stream and counts the bytes", async () => {
    const archive = makeArchive("ok");
    const dest = join(work, "ok-out");
    mkdirSync(dest);
    const counts = [];
    const read = await extractArchiveStream(createReadStream(archive, { highWaterMark: 1024 }), dest, {
      onBytes: (n) => counts.push(n),
    });
    expect(read).toBe(readFileSync(archive).length);
    expect(counts.length).toBeGreaterThan(1);
    expect(JSON.parse(readFileSync(join(dest, "manifest.json"), "utf8"))).toEqual({ version: 2 });
    expect(readFileSync(join(dest, "files", "uploads", "a.bin")).length).toBe(256 * 1024);
  });

  test("a corrupt archive rejects instead of hanging", async () => {
    const dest = join(work, "bad-out");
    mkdirSync(dest);
    const junk = Readable.from([Buffer.alloc(4 * MB, 1)]);
    await expect(extractArchiveStream(junk, dest)).rejects.toThrow(/tar -xzf exited/);
  });

  test("a source that fails mid-stream rejects", async () => {
    const archive = makeArchive("cut");
    const bytes = readFileSync(archive);
    const dest = join(work, "cut-out");
    mkdirSync(dest);
    const source = new Readable({
      read() {
        this.push(bytes.subarray(0, 100));
        this.destroy(new Error("connection reset"));
      },
    });
    await expect(extractArchiveStream(source, dest)).rejects.toThrow("connection reset");
    expect(existsSync(dest)).toBe(true);
  });
});
