// In-memory stand-in for the S3 adapter, for tests that store and serve file
// bytes where there is no MinIO (CI). Only the methods those paths use.
import { Readable } from "node:stream";

export async function useMemoryStorageIfNoBucket() {
  if (process.env.S3_BUCKET) return null;
  const { setStorageAdapterForTests } = await import("#methods/files/StorageManager.js");
  const objects = new Map();
  let n = 0;
  const adapter = {
    async upload(buffer, { originalFileName = "file", prefix = "", contentType } = {}) {
      const key = `${prefix}${Date.now()}-${++n}-${originalFileName}`;
      objects.set(key, { buffer: Buffer.from(buffer), contentType });
      // Same shape as S3Adapter.upload(): routes/files/upload.js reads
      // result.metadata, so a bare { key, size } made every test upload fail.
      return {
        key,
        size: buffer.length,
        url: null,
        thumbnails: null,
        metadata: { size: buffer.length, contentType, originalFileName },
      };
    },
    // Audio/video arrive as a stream (routes/files/upload.js).
    async uploadStream(stream, opts = {}) {
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      return adapter.upload(Buffer.concat(chunks), opts);
    },
    async exists(key) { return objects.has(key); },
    async getMetadata(key) {
      const o = objects.get(key);
      return o ? { size: o.buffer.length, contentType: o.contentType } : null;
    },
    async getStream(key, range = null) {
      const o = objects.get(key);
      if (!o) throw new Error("NoSuchKey");
      let buf = o.buffer;
      const m = range && /bytes=(\d+)-(\d*)/.exec(range);
      if (m) buf = buf.subarray(Number(m[1]), m[2] ? Number(m[2]) + 1 : undefined);
      return Readable.from([buf]);
    },
    async delete(key) { objects.delete(key); },
  };
  setStorageAdapterForTests(adapter);
  return adapter;
}
