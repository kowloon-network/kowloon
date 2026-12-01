// StorageManager.js — S3-compatible storage only (AWS S3, MinIO, Backblaze B2, etc.)

import S3Adapter from './adapters/S3Adapter.js';

let adapterInstance = null;

function getConfig() {
  return {
    bucket: process.env.S3_BUCKET,
    region: process.env.S3_REGION || 'us-east-1',
    endpoint: process.env.S3_ENDPOINT,
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
    publicUrl: process.env.S3_PUBLIC_URL,
    forcePathStyle: !!process.env.S3_ENDPOINT, // required for MinIO
  };
}

let bucketReady = false;
let bucketCheckedAt = 0;
const BUCKET_RETRY_MS = 30_000;

export async function getStorageAdapter() {
  if (!adapterInstance) {
    adapterInstance = new S3Adapter(getConfig());
    console.log('[Storage] Using S3 adapter');
  }
  // Make sure the bucket exists (a fresh install has none). Checked once per
  // process; if storage isn't up yet, tried again at most every 30 s.
  // Never fatal: the caller's own request reports any real storage error.
  if (!bucketReady && Date.now() - bucketCheckedAt > BUCKET_RETRY_MS && adapterInstance.ensureBucket) {
    bucketCheckedAt = Date.now();
    try {
      if (await adapterInstance.ensureBucket()) console.log(`[Storage] Created bucket ${adapterInstance.bucket}`);
      bucketReady = true;
    } catch (err) {
      console.error(`[Storage] Could not check/create bucket ${adapterInstance.bucket}: ${err.message}`);
    }
  }
  return adapterInstance;
}

export function resetAdapter() {
  adapterInstance = null;
  bucketReady = false;
  bucketCheckedAt = 0;
}

// Tests only: install a stand-in adapter (e.g. in-memory) where there is no
// object storage, as in CI.
export function setStorageAdapterForTests(adapter) {
  adapterInstance = adapter;
}

export default { getStorageAdapter, resetAdapter };
