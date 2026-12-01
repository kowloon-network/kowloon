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
    // Path-style URLs (endpoint/bucket/key) are needed by MinIO, Ceph, Garage
    // and the like; hosted providers mostly want virtual-hosted style.
    // S3_FORCE_PATH_STYLE=true/false decides; unset keeps the old rule
    // (path-style whenever a custom endpoint is set), so existing installs
    // behave exactly as before.
    forcePathStyle: parseBool(process.env.S3_FORCE_PATH_STYLE) ?? !!process.env.S3_ENDPOINT,
  };
}

function parseBool(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return undefined;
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
