// A fresh server gets the five canonical Discover sections on first start,
// so "Add to Discovery" has somewhere to file a post, circle or group
// (2026-12-07: kwln.dev had none and the modal said "No Discover section is
// set up for this content type yet."). Seeding happens once per database.

let ensureDefaultSections, CANONICAL_SECTIONS, DiscoverySection, Settings;

beforeAll(async () => {
  ({ default: ensureDefaultSections, CANONICAL_SECTIONS } = await import("#methods/discovery/ensureDefaultSections.js"));
  ({ DiscoverySection, Settings } = await import("#schema"));
  // The test DB is dropped after the models compiled; rebuild the unique
  // index on Settings.name that the once-only claim relies on.
  await Settings.syncIndexes();
});

async function reset() {
  await DiscoverySection.deleteMany({});
  await Settings.deleteOne({ name: "discoverSectionsSeeded" });
}

test("first start creates one section per content type, once", async () => {
  await reset();
  // The app and its workers start together.
  const runs = await Promise.all([1, 2, 3].map(() => ensureDefaultSections()));
  expect(runs.flat()).toHaveLength(CANONICAL_SECTIONS.length);

  const sections = await DiscoverySection.find({ deletedAt: null }).lean();
  expect(sections.map((s) => s.contentType).sort()).toEqual(
    CANONICAL_SECTIONS.map((c) => c.contentType).sort()
  );
  for (const s of sections) {
    expect(s.id).toMatch(/^section:/);
    expect(s.to).toBe("@public");
    expect(s.active).toBe(true);
  }
});

test("a later start doesn't bring back a row an admin deleted", async () => {
  await reset();
  await ensureDefaultSections();
  await DiscoverySection.deleteOne({ contentType: "servers" });
  expect(await ensureDefaultSections()).toEqual([]);
  expect(await DiscoverySection.exists({ contentType: "servers" })).toBeNull();
});

test("a server that already has a section for a type keeps it", async () => {
  await reset();
  const mine = await DiscoverySection.create({ name: "Our Picks", contentType: "posts", source: "curated" });
  await ensureDefaultSections();
  const posts = await DiscoverySection.find({ contentType: "posts", deletedAt: null }).lean();
  expect(posts.map((s) => s.id)).toEqual([mine.id]);
});
