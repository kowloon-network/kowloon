// methods/discovery/ensureDefaultSections.js
// The five canonical Discover rows, one per content type. "Add to Discovery"
// (web + app) files a post, circle or group under the section for its type,
// so a server with no sections can't feature anything -- fresh servers hit
// "No Discover section is set up for this content type yet." (2026-12-07).
//
// init() calls ensureDefaultSections() on every start. It seeds ONCE per
// database: a unique Settings row ("discoverSectionsSeeded") is claimed first,
// so the app and its workers starting together can't create duplicates, and
// an admin who later deletes a row doesn't see it come back on restart.
// Servers that already have a section for a type keep it untouched.
//
// scripts/seed-discover-sections.js uses the same list to (re)create any
// missing rows by hand.

import { DiscoverySection, Settings } from "#schema";

export const CANONICAL_SECTIONS = [
  { contentType: "media", name: "Media", order: 0, targetCount: 12 },
  { contentType: "posts", name: "Posts", order: 1, targetCount: 8 },
  { contentType: "circles", name: "Circles", order: 2, targetCount: 8 },
  { contentType: "groups", name: "Groups", order: 3, targetCount: 8 },
  { contentType: "servers", name: "Servers", order: 4, targetCount: 8 },
];

const CLAIM = "discoverSectionsSeeded";

/**
 * Create a section for every canonical content type that has none.
 * @returns {Promise<string[]>} ids of the sections created
 */
export async function createMissingSections() {
  const created = [];
  for (const c of CANONICAL_SECTIONS) {
    const exists = await DiscoverySection.exists({ contentType: c.contentType, deletedAt: null });
    if (exists) continue;
    const section = new DiscoverySection({
      name: c.name,
      contentType: c.contentType,
      source: "hybrid",
      targetCount: c.targetCount,
      order: c.order,
      active: true,
      to: "@public",
    });
    await section.save(); // pre-save sets id/slug/url/signature/actor
    created.push(section.id);
  }
  return created;
}

/**
 * First start only: claim the seed flag, then create the missing rows.
 * @returns {Promise<string[]>} ids created (empty when already seeded)
 */
export default async function ensureDefaultSections() {
  let claimed = false;
  try {
    const r = await Settings.updateOne(
      { name: CLAIM },
      { $setOnInsert: { name: CLAIM, value: true, to: "@private", canEdit: "@private" } },
      { upsert: true }
    );
    claimed = r.upsertedCount === 1;
  } catch (e) {
    if (e?.code !== 11000) throw e; // another process claimed it first
  }
  if (!claimed) return [];
  return createMissingSections();
}
