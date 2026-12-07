#!/usr/bin/env node
// Seed the five canonical Discover rows (one per content type). Idempotent:
// creates a section for any type that doesn't have one yet; leaves existing
// sections (and any admin edits to them) untouched.
//
// Usage: node scripts/seed-discover-sections.js

import "dotenv/config";
import mongoose from "mongoose";
import { Settings } from "#schema";
import { loadSettings } from "#methods/settings/cache.js";
import { createMissingSections } from "#methods/discovery/ensureDefaultSections.js";

// The server also does this by itself on first start (init.js); this script
// is for putting back rows an admin deleted.
async function main() {
  const mongoUrl =
    process.env.MONGO_URI || process.env.MONGO_URL || "mongodb://localhost:27017/kowloon";
  await mongoose.connect(mongoUrl);
  await loadSettings(Settings);

  const created = await createMissingSections();
  for (const id of created) console.log(`  created: ${id}`);

  console.log(`\nDone: ${created.length} created.`);
  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
