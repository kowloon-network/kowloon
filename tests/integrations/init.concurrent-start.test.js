// A fresh server starts the app and four workers at once, and each runs init()
// on the empty database. It used to check-then-create every setting, so two
// processes could both create "domain" (and two different server keys) -- the
// admin login then failed. And Kowloon.js hands init() process.env, whose
// names (DOMAIN, SITE_TITLE) init didn't read, so the domain came out empty.

let init, Settings, Circle;

beforeAll(async () => {
  ({ default: init } = await import("#methods/utils/init.js"));
  ({ Settings, Circle } = await import("#schema"));
  await Settings.syncIndexes();
});

test("five processes starting together create each setting once", async () => {
  await Settings.deleteMany({});
  await Circle.deleteMany({ name: / (Admins|Moderators)$/ });

  const env = { DOMAIN: process.env.DOMAIN || "kwln.org", SITE_TITLE: "Race Test" };
  await Promise.all([1, 2, 3, 4, 5].map(() => init({}, env)));

  const dupes = await Settings.aggregate([
    { $group: { _id: "$name", n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  expect(dupes).toEqual([]);

  const domain = await Settings.findOne({ name: "domain" }).lean();
  expect(domain.value).toBe(env.DOMAIN); // read from process.env-style names

  const adminCircle = await Settings.findOne({ name: "adminCircle" }).lean();
  expect(adminCircle.value).toBeTruthy();
  expect(await Circle.exists({ id: adminCircle.value })).toBeTruthy();
  // Losers dropped their pair: exactly one admin circle and one mod circle.
  expect(await Circle.countDocuments({ name: / Admins$/ })).toBe(1);
  expect(await Circle.countDocuments({ name: / Moderators$/ })).toBe(1);
});

test("setting names are unique in the database", async () => {
  await expect(Settings.collection.insertOne({ name: "domain", value: "x" })).rejects.toMatchObject({ code: 11000 });
});
