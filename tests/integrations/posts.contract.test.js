// POSTS CONTRACT -- the rules Josh set on 2026-12-06. These are product rules,
// not implementation details; if a test here fails, the code is wrong.
//
//   1. A person can create a post, and every field they fill in is saved and
//      shown -- on the post itself AND in the feed copy the app lists.
//   A. The author can change or clear ANY field of their post afterwards
//      (everything except what the server generates), as often and as quickly
//      as they like.
//   B. ONLY the author can edit a post. Not another member, not a moderator,
//      not an admin, not anyone on another server.
//   C. The author can delete their post, and so can the admins and moderators
//      of the server the post lives on -- and only of that server.
//
// Everything goes through the real HTTP API with the real client library the
// app uses (@kowloon/client), with the outbox middleware ON as in production
// (CI otherwise runs with RATE_LIMITING_ENABLED=false, which also switched
// off the duplicate guard -- that is how "Duplicate activity" on a second
// edit reached people without a single test failing).
process.env.RATE_LIMITING_ENABLED = "true";

import path from "node:path";
import sharp from "sharp";
import { spawnSync } from "node:child_process";
import { useMemoryStorageIfNoBucket } from "../helpers/memoryStorage.js";

const CLIENT_DIR =
  process.env.KOWLOON_CLIENT_DIR ||
  (process.env.KOWLOON_LOCALES_DIR
    ? path.resolve(process.env.KOWLOON_LOCALES_DIR, "../..")
    : path.resolve(process.cwd(), "../client"));

const D = "kwln.org";
const AUTHOR = `@author@${D}`;
const OTHER = `@other@${D}`;
const ADMIN = `@boss@${D}`;
const MOD = `@mod@${D}`;
const REMOTE_ADMIN = "@admin@elsewhere.example";

let KowloonClient, User, Post, Circle, Settings, UpdateHandler, DeleteHandler;
let author, other, admin, mod, anon;
let circleId;
const base = () => global.__TEST_BASE_URL__;

// ---------------------------------------------------------------- helpers

async function signIn(username) {
  const c = new KowloonClient({ baseUrl: base() });
  await c.auth.login({ username, password: `${username}-pass` });
  return c;
}

// The client uploads with XMLHttpRequest (browser/RN only); this is the same
// multipart POST /files it makes.
async function upload(c, name = "pic.png", bytes = null, type = "image/png") {
  const png = bytes || await sharp({ create: { width: 40, height: 30, channels: 3, background: "#c33" } }).png().toBuffer();
  const fd = new FormData();
  fd.append("file", new Blob([png], { type }), name);
  fd.append("generateThumbnail", "true");
  // The upload limit (30 a minute) isn't under test here and this file
  // uploads far more than that; lift it for the upload only. The duplicate
  // guard and everything else stay on.
  process.env.RATE_LIMITING_ENABLED = "false";
  let res;
  try {
    res = await fetch(base() + "/files/", {
      method: "POST",
      headers: { authorization: `Bearer ${await c.http.getToken()}` },
      body: fd,
    });
  } finally {
    process.env.RATE_LIMITING_ENABLED = "true";
  }
  const j = await res.json();
  const id = j.file?.id || j.id;
  if (!id) throw new Error(`upload failed: ${res.status} ${JSON.stringify(j)}`);
  return id;
}

// Every test post gets its own text: two posts with identical text inside 30
// seconds are refused as a double-tap by design.
let serial = 0;
async function create(c, opts) {
  if (opts.content) opts = { ...opts, content: `${opts.content}\n\n(${++serial})` };
  const res = await c.activities.createPost({ to: "@public", canReply: "@public", canReact: "@public", ...opts });
  const id = res?.result?.id || res?.created?.id;
  if (!id) throw new Error(`create returned no id: ${JSON.stringify(res).slice(0, 300)}`);
  return id;
}

// Run an action; report { ok, status, error } instead of throwing.
async function attempt(fn) {
  try {
    const r = await fn();
    return { ok: true, result: r };
  } catch (e) {
    return { ok: false, status: e?.statusCode, error: e?.message || String(e) };
  }
}

const edit = (c, postId, updates) => attempt(() => c.activities.updatePost({ postId, updates }));

// What the post page shows (GET /posts/:id, as the author).
async function page(c, id) {
  return c.feeds.getPost({ postId: id });
}

// What the profile feed lists (FeedItems copy, as the author).
async function feedCopy(c, id) {
  const r = await c.feeds.getUserPosts({ userId: AUTHOR });
  return (r.orderedItems || r.items || []).find((p) => p.id === id) || null;
}

const fileIds = (p) => (p?.attachments || []).map((a) => a.fileId);
const startOf = (p) => p?.startTime ?? p?.event?.startDate ?? null;
const endOf = (p) => p?.endTime ?? p?.event?.endDate ?? null;
const iso = (d) => (d ? new Date(d).toISOString() : null);

// The fields a person can see, normalised, for comparing page vs feed.
function visible(p) {
  return {
    type: p.type,
    title: p.title || "",
    body: p.body || "",
    href: p.href || "",
    image: p.image || null,
    attachments: (p.attachments || []).map((a) => ({ fileId: a.fileId, name: a.name || "", alt: a.alt || "", focus: a.focus || null })),
    tags: p.tags || [],
    location: p.location?.name || null,
    coordinates: p.location?.coordinates || null,
    contentWarning: p.contentWarning?.categories?.length ? p.contentWarning : null,
    sensitive: !!p.sensitive,
    start: iso(startOf(p)),
    end: iso(endOf(p)),
  };
}

async function expectFeedMatchesPage(c, id) {
  const pg = await page(c, id);
  const fd = await feedCopy(c, id);
  expect(fd).not.toBeNull();
  expect(visible(fd)).toEqual(visible(pg));
}

// A post with every field filled, for a given type.
async function fullPost(c, type) {
  const feat = await upload(c, "featured.png");
  const a1 = await upload(c, "one.png");
  const a2 = await upload(c, "two.png");
  const common = {
    type,
    content: "First paragraph with **bold**.\n\nSecond paragraph.",
    tags: ["#alpha", "beta"],
    location: { name: "The corner cafe", lat: 36.17, lon: -115.14 },
    contentWarning: { categories: ["spoilers"], note: "the ending" },
    sensitive: true,
  };
  const byType = {
    Note: {},
    Article: { title: "An article", featuredImage: feat },
    Link: { title: "A link", href: "https://example.com/story", featuredImage: feat },
    Media: {
      title: "Some photos",
      attachments: [
        { fileId: a1, title: "one", alt: "first photo", focus: { x: 0.2, y: 0.8 } },
        { fileId: a2, title: "two", alt: "second photo" },
      ],
    },
    Event: {
      title: "A gig",
      featuredImage: feat,
      startTime: "2027-03-01T19:00:00.000Z",
      endTime: "2027-03-01T23:00:00.000Z",
    },
  };
  const id = await create(c, { ...common, ...byType[type] });
  return { id, feat, a1, a2 };
}

// ---------------------------------------------------------------- setup

beforeAll(async () => {
  await useMemoryStorageIfNoBucket();
  ({ default: KowloonClient } = await import(path.resolve(CLIENT_DIR, "src/index.js")));
  ({ User, Post, Circle, Settings } = await import("#schema"));
  ({ default: UpdateHandler } = await import("#ActivityParser/handlers/Update/index.js"));
  ({ default: DeleteHandler } = await import("#ActivityParser/handlers/Delete/index.js"));

  for (const u of ["author", "other", "boss", "mod"]) {
    await User.create({ username: u, password: `${u}-pass`, email: `${u}@example.com`, emailVerified: true });
  }
  // Staff: put boss in the admin circle and mod in the moderator circle.
  for (const [setting, who] of [["adminCircle", ADMIN], ["modCircle", MOD]]) {
    const s = await Settings.findOne({ name: setting }).lean();
    await Circle.updateOne({ id: s.value }, { $push: { members: { id: who } } });
  }

  author = await signIn("author");
  other = await signIn("other");
  admin = await signIn("boss");
  mod = await signIn("mod");
  anon = new KowloonClient({ baseUrl: base() });

  const c = await author.activities.createCircle({ name: "Close friends", to: AUTHOR });
  circleId = c?.result?.id || c?.created?.id;
  expect(circleId).toMatch(/^circle:/);
}, 60000);

// ---------------------------------------------------------------- 1. create

describe("1. creating a post saves every field", () => {
  test.each(["Note", "Article", "Link", "Media", "Event"])("%s", async (type) => {
    const { id, feat, a1, a2 } = await fullPost(author, type);
    const p = await page(author, id);

    expect(p.type).toBe(type);
    expect(p.actorId).toBe(AUTHOR);
    expect(p.source.content).toMatch(/^First paragraph with \*\*bold\*\*\.\n\nSecond paragraph\./);
    expect(p.body).toContain("<strong>bold</strong>");
    expect(p.body).toContain("Second paragraph.");
    expect(p.tags).toEqual(["alpha", "beta"]);
    expect(p.location.name).toBe("The corner cafe");
    expect(p.location.coordinates).toEqual([-115.14, 36.17]);
    expect(p.contentWarning).toEqual({ categories: ["spoilers"], note: "the ending" });
    expect(p.to).toBe("@public");
    expect(p.canReplyTo).toBe("@public");
    expect(p.canReactTo).toBe("@public");

    if (type !== "Note") expect(p.title).toBeTruthy();
    if (type === "Link") expect(p.href).toBe("https://example.com/story");
    if (["Article", "Link", "Event"].includes(type)) {
      expect(p.image).toBe(feat);
      expect(p.featuredImage).toContain(feat);
    }
    if (type === "Media") {
      expect(fileIds(p)).toEqual([a1, a2]);
      expect(p.attachments[0]).toMatchObject({ name: "one", alt: "first photo", focus: { x: 0.2, y: 0.8 } });
      expect(p.attachments[1]).toMatchObject({ name: "two", alt: "second photo" });
      expect(p.sensitive).toBe(true);
    }
    if (type === "Event") {
      expect(iso(startOf(p))).toBe("2027-03-01T19:00:00.000Z");
      expect(iso(endOf(p))).toBe("2027-03-01T23:00:00.000Z");
    }

    await expectFeedMatchesPage(author, id);
  });

  test.each([
    ["everyone", () => "@public"],
    ["this server", () => `@${D}`],
    ["a circle", () => circleId],
    ["only me", () => AUTHOR],
  ])("audience: %s", async (_label, to) => {
    const id = await create(author, { type: "Note", content: "audience test", to: to(), canReply: to(), canReact: to() });
    const p = await page(author, id);
    expect(p.to).toBe(to());
    expect(p.canReplyTo).toBe(to());
    expect(p.canReactTo).toBe(to());
  });

  test("a bad file id is refused, not silently dropped", async () => {
    const r = await attempt(() =>
      author.activities.createPost({
        type: "Media", to: "@public", canReply: "@public", canReact: "@public",
        title: "x", attachments: [{ fileId: `file:000000000000000000000000@${D}` }],
      })
    );
    expect(r.ok).toBe(false);
  });
});

// ---------------------------------------------------------------- A. edit

describe("A. the author can change or clear any field", () => {
  // Each case: post type to start from, the edit, and what must be true after.
  const cases = [
    ["body text", "Note", () => ({ content: "Completely new text." }),
      (p) => { expect(p.source.content).toBe("Completely new text."); expect(p.body).toContain("Completely new text."); expect(p.textPreview).toBe("Completely new text."); }],
    ["title", "Article", () => ({ title: "A new title" }), (p) => expect(p.title).toBe("A new title")],
    ["title cleared", "Article", () => ({ title: "" }), (p) => expect(p.title || "").toBe("")],
    ["tags", "Note", () => ({ tags: ["gamma"] }), (p) => expect(p.tags).toEqual(["gamma"])],
    ["tags cleared", "Note", () => ({ tags: [] }), (p) => expect(p.tags).toEqual([])],
    ["location", "Note", () => ({ location: { name: "Somewhere else", lat: 40.7, lon: -74.0 } }),
      (p) => { expect(p.location.name).toBe("Somewhere else"); expect(p.location.coordinates).toEqual([-74.0, 40.7]); }],
    ["location cleared", "Note", () => ({ location: null }), (p) => expect(p.location?.name || null).toBeNull()],
    ["content warning changed", "Note", () => ({ contentWarning: { categories: ["violence", "death"], note: "new note" } }),
      (p) => expect(p.contentWarning).toEqual({ categories: ["violence", "death"], note: "new note" })],
    ["content warning removed", "Note", () => ({ contentWarning: null }),
      (p) => expect(p.contentWarning?.categories?.length || 0).toBe(0)],
    ["sensitive turned off", "Media", () => ({ sensitive: false }), (p) => expect(p.sensitive).toBe(false)],
    ["link URL", "Link", () => ({ href: "https://example.org/other" }), (p) => expect(p.href).toBe("https://example.org/other")],
    ["event start and end", "Event", () => ({ startTime: "2027-04-02T18:00:00.000Z", endTime: "2027-04-02T21:00:00.000Z" }),
      (p) => { expect(iso(startOf(p))).toBe("2027-04-02T18:00:00.000Z"); expect(iso(endOf(p))).toBe("2027-04-02T21:00:00.000Z"); }],
    ["event end cleared", "Event", () => ({ endTime: "" }), (p) => expect(endOf(p)).toBeFalsy()],
    ["post type", "Note", () => ({ type: "Article", title: "Now an article" }),
      (p) => { expect(p.type).toBe("Article"); expect(p.title).toBe("Now an article"); }],
    ["audience: everyone -> this server", "Note", () => ({ to: `@${D}` }), (p) => expect(p.to).toBe(`@${D}`)],
    ["audience: everyone -> a circle", "Note", () => ({ to: circleId }), (p) => expect(p.to).toBe(circleId)],
    ["audience: everyone -> only me", "Note", () => ({ to: AUTHOR }), (p) => expect(p.to).toBe(AUTHOR)],
    ["who can reply", "Note", () => ({ canReply: circleId }), (p) => expect(p.canReplyTo).toBe(circleId)],
    ["who can react", "Note", () => ({ canReact: AUTHOR }), (p) => expect(p.canReactTo).toBe(AUTHOR)],
    ["featured image cleared", "Article", () => ({ featuredImage: "" }), (p) => expect(p.image || null).toBeNull()],
    ["photos: all removed", "Media", () => ({ attachments: [] }), (p) => expect(p.attachments).toEqual([])],
  ];

  test.each(cases)("%s", async (_label, type, patch, check) => {
    const { id } = await fullPost(author, type);
    const before = visible(await page(author, id));
    const r = await edit(author, id, patch());
    expect(r).toMatchObject({ ok: true });
    const p = await page(author, id);
    check(p);
    // Nothing the person didn't touch changed. (Fields the edit changes on
    // purpose are compared by the check above, so drop them here.)
    const after = visible(p);
    const touched = Object.keys(patch());
    const map = { content: ["body"], featuredImage: ["image"], location: ["location", "coordinates"], startTime: ["start"], endTime: ["end"], contentWarning: ["contentWarning"], to: [], canReply: [], canReact: [] };
    for (const k of touched) for (const f of map[k] || [k]) { delete before[f]; delete after[f]; }
    expect(after).toEqual(before);
    await expectFeedMatchesPage(author, id);
  });

  test("featured image replaced with a new one", async () => {
    const { id } = await fullPost(author, "Article");
    const fresh = await upload(author, "new-featured.png");
    expect(await edit(author, id, { featuredImage: fresh })).toMatchObject({ ok: true });
    const p = await page(author, id);
    expect(p.image).toBe(fresh);
    expect(p.featuredImage).toContain(fresh);
    await expectFeedMatchesPage(author, id);
  });

  test("featured image added to a Note", async () => {
    const id = await create(author, { type: "Note", content: "no picture yet" });
    const fresh = await upload(author, "late.png");
    expect(await edit(author, id, { featuredImage: fresh })).toMatchObject({ ok: true });
    expect((await page(author, id)).image).toBe(fresh);
  });

  test("photos: add one, remove one, reorder, change alt text", async () => {
    const { id, a1, a2 } = await fullPost(author, "Media");
    const a3 = await upload(author, "three.png");
    const r = await edit(author, id, {
      attachments: [
        { fileId: a3, title: "three", alt: "third photo" },
        { fileId: a1, title: "one", alt: "first photo, new alt" },
      ],
    });
    expect(r).toMatchObject({ ok: true });
    const p = await page(author, id);
    expect(fileIds(p)).toEqual([a3, a1]);
    expect(fileIds(p)).not.toContain(a2);
    expect(p.attachments[1].alt).toBe("first photo, new alt");
    await expectFeedMatchesPage(author, id);
  });

  test("changing the text keeps the photos (on the post AND in the feed)", async () => {
    const { id, a1, a2 } = await fullPost(author, "Media");
    expect(await edit(author, id, { content: "New caption." })).toMatchObject({ ok: true });
    expect(fileIds(await page(author, id))).toEqual([a1, a2]);
    expect(fileIds(await feedCopy(author, id))).toEqual([a1, a2]);
  });

  test("changing text and photos in the same save", async () => {
    const { id, a1 } = await fullPost(author, "Media");
    const a3 = await upload(author, "three.png");
    const r = await edit(author, id, { content: "Caption and photos.", attachments: [{ fileId: a1 }, { fileId: a3 }] });
    expect(r).toMatchObject({ ok: true });
    const p = await page(author, id);
    expect(p.source.content).toBe("Caption and photos.");
    expect(fileIds(p)).toEqual([a1, a3]);
    await expectFeedMatchesPage(author, id);
  });

  test("a long post's feed summary follows an edit", async () => {
    const long = (w) => Array.from({ length: 5 }, (_, i) => `${w} paragraph ${i + 1}.`).join("\n\n");
    const id = await create(author, { type: "Article", title: "Long", content: long("Original") });
    expect(await edit(author, id, { content: long("Edited") })).toMatchObject({ ok: true });
    const fd = await feedCopy(author, id);
    expect(JSON.stringify(fd)).not.toContain("Original paragraph");
    const p = await page(author, id);
    expect(p.summary || "").not.toContain("Original paragraph");
  });

  test("several saves in quick succession on the same post all go through", async () => {
    const { id } = await fullPost(author, "Article");
    const text = (await page(author, id)).source.content;
    // Exactly what an edit screen does: every save resends the text, only
    // the audience (or one other setting) changes.
    for (const to of [`@${D}`, circleId, AUTHOR, "@public", `@${D}`]) {
      const r = await edit(author, id, { content: text, to, canReply: to, canReact: to });
      expect(r).toMatchObject({ ok: true });
      expect((await page(author, id)).to).toBe(to);
    }
    // And saving with nothing changed at all is not an error either.
    expect(await edit(author, id, { content: text })).toMatchObject({ ok: true });
  });

  test("a full save from the web edit page, every field at once", async () => {
    const { id } = await fullPost(author, "Event");
    const fresh = await upload(author, "poster.png");
    const r = await edit(author, id, {
      type: "Event",
      title: "Renamed gig",
      content: "New details.",
      href: "",
      startTime: "2027-05-05T20:00:00.000Z",
      endTime: "2027-05-05T22:00:00.000Z",
      tags: ["music"],
      location: { type: "Place", name: "The hall", lat: 51.5, lon: -0.12 },
      to: circleId, canReply: circleId, canReact: circleId,
      contentWarning: null, sensitive: false,
      featuredImage: fresh,
    });
    expect(r).toMatchObject({ ok: true });
    const p = await page(author, id);
    expect(p).toMatchObject({ type: "Event", title: "Renamed gig", tags: ["music"], to: circleId, image: fresh });
    expect(p.source.content).toBe("New details.");
    expect(p.location.name).toBe("The hall");
    expect(iso(startOf(p))).toBe("2027-05-05T20:00:00.000Z");
    expect(p.contentWarning?.categories?.length || 0).toBe(0);
    await expectFeedMatchesPage(author, id);
  });

  test("server-generated fields can't be set by an edit", async () => {
    const { id } = await fullPost(author, "Note");
    const before = await Post.findOne({ id }).lean();
    await edit(author, id, { content: "x" }); // baseline real edit
    const r = await attempt(() =>
      author.activities._post({
        type: "Update", objectType: "Post", target: id,
        object: { actorId: OTHER, replyCount: 99, reactCount: 99, id: "post:hijack@x", createdAt: "2001-01-01", body: "<script>x</script>", deletedAt: new Date() },
      })
    );
    const after = await Post.findOne({ id }).lean();
    expect(after.actorId).toBe(AUTHOR);
    expect(after.replyCount).toBe(before.replyCount);
    expect(after.reactCount).toBe(before.reactCount);
    expect(after.id).toBe(id);
    expect(after.deletedAt).toBeNull();
    expect(after.body).not.toContain("<script>");
    expect(new Date(after.createdAt).getTime()).toBe(new Date(before.createdAt).getTime());
    void r;
  });
});

// ---------------------------------------------------------------- B. who can edit

describe("B. only the author can edit a post", () => {
  let id;
  let snapshot;
  beforeAll(async () => {
    ({ id } = await fullPost(author, "Article"));
    snapshot = visible(await page(author, id));
  });
  afterEach(async () => {
    // Whatever was attempted, the post is exactly as the author left it.
    expect(visible(await page(author, id))).toEqual(snapshot);
  });

  test("another member can't", async () => {
    expect((await edit(other, id, { content: "hijacked" })).ok).toBe(false);
  });
  test("a moderator can't", async () => {
    expect((await edit(mod, id, { content: "hijacked by a mod" })).ok).toBe(false);
  });
  test("a server admin can't", async () => {
    expect((await edit(admin, id, { content: "hijacked by an admin" })).ok).toBe(false);
  });
  test("a server admin can't through the admin panel either", async () => {
    const r = await attempt(() =>
      admin.http.patch(`/admin/posts/${encodeURIComponent(id)}`, { source: { content: "admin panel edit" }, title: "admin title" })
    );
    expect(r.ok).toBe(false);
  });
  test("nobody signed out can", async () => {
    expect((await edit(anon, id, { content: "anonymous" })).ok).toBe(false);
  });
  test("an admin of another server can't", async () => {
    const res = await UpdateHandler({
      type: "Update", actorId: REMOTE_ADMIN, objectType: "Post", target: id,
      object: { source: { content: "from another server" } },
      _federation: { inbound: true, domain: "elsewhere.example" },
    });
    expect(res.error).toBeTruthy();
  });
});

// ---------------------------------------------------------------- C. who can delete

describe("C. delete: the author, and this server's admins and moderators only", () => {
  const del = (c, postId) => attempt(() => c.activities.deletePost({ postId }));
  async function gone(id) {
    const r = await attempt(() => page(author, id));
    expect(r.ok).toBe(false);
    expect(await feedCopy(author, id)).toBeNull();
    const row = await Post.findOne({ id }).lean();
    expect(row.deletedAt).toBeTruthy();
  }
  async function stillThere(id) {
    const p = await page(author, id);
    expect(p.id).toBe(id);
    expect(await feedCopy(author, id)).not.toBeNull();
  }

  test("the author can", async () => {
    const { id } = await fullPost(author, "Media");
    expect(await del(author, id)).toMatchObject({ ok: true });
    await gone(id);
  });
  test("a deleted post can't be edited back", async () => {
    const { id } = await fullPost(author, "Note");
    await del(author, id);
    expect((await edit(author, id, { content: "back from the dead" })).ok).toBe(false);
  });
  test("a server admin can", async () => {
    const { id } = await fullPost(author, "Note");
    expect(await del(admin, id)).toMatchObject({ ok: true });
    await gone(id);
  });
  test("a server moderator can", async () => {
    const { id } = await fullPost(author, "Note");
    expect(await del(mod, id)).toMatchObject({ ok: true });
    await gone(id);
  });
  test("a server moderator can remove an admin's post too", async () => {
    const { id } = await fullPost(admin, "Note");
    expect(await del(mod, id)).toMatchObject({ ok: true });
    const row = await Post.findOne({ id }).lean();
    expect(row.deletedAt).toBeTruthy();
  });
  // Reports: a moderator may remove (soft delete) but never permanently delete.
  async function reported(id) {
    await other.activities.flag({ targetId: id, reason: "spam" });
    const { Flag } = await import("#schema");
    const f = await Flag.findOne({ target: id }).lean();
    expect(f).toBeTruthy();
    return f.id;
  }
  const staffPost = async (c, flagId, action) => {
    const r = await fetch(`${base()}/admin/flagged/${encodeURIComponent(flagId)}/${action}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await c.auth.getToken()}`, "Content-Type": "application/json" },
      body: "{}",
    });
    return r.status;
  };
  test("a moderator can remove a reported post (soft delete)", async () => {
    const { id } = await fullPost(author, "Note");
    expect(await staffPost(mod, await reported(id), "remove")).toBeLessThan(300);
    const row = await Post.findOne({ id }).lean();
    expect(row.deletedAt).toBeTruthy();
  });
  test("a moderator can't permanently delete a reported post", async () => {
    const { id } = await fullPost(author, "Note");
    expect(await staffPost(mod, await reported(id), "hard-delete")).toBe(403);
    await stillThere(id);
  });
  test("an admin can permanently delete a reported post", async () => {
    const { id } = await fullPost(author, "Note");
    expect(await staffPost(admin, await reported(id), "hard-delete")).toBeLessThan(300);
  });
  test("another member can't", async () => {
    const { id } = await fullPost(author, "Note");
    expect((await del(other, id)).ok).toBe(false);
    await stillThere(id);
  });
  test("nobody signed out can", async () => {
    const { id } = await fullPost(author, "Note");
    expect((await del(anon, id)).ok).toBe(false);
    await stillThere(id);
  });
  test("an admin of another server can't", async () => {
    const { id } = await fullPost(author, "Note");
    const res = await DeleteHandler({
      type: "Delete", actorId: REMOTE_ADMIN, objectType: "Post", target: id,
      _federation: { inbound: true, domain: "elsewhere.example" },
    });
    expect(res.error).toBeTruthy();
    await stillThere(id);
  });
  test("our admin removing another server's post removes it here only (no Delete sent to its home server)", async () => {
    const remoteId = "post:0000000000000000000000aa@elsewhere.example";
    await Post.create({
      id: remoteId, actorId: "@someone@elsewhere.example", originDomain: "elsewhere.example",
      type: "Note", source: { content: "remote post" }, to: "@public", canReply: "@public", canReact: "@public",
    });
    const res = await DeleteHandler({ type: "Delete", actorId: ADMIN, objectType: "Post", target: remoteId });
    expect(res.error).toBeUndefined();
    expect(res.federation?.shouldFederate).toBeFalsy();
  });
});

// Audio length is measured at upload (methods/files/probeDuration.js) and
// shown on the post, so apps never have to load the file to know it.
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
(hasFfmpeg ? describe : describe.skip)("audio length", () => {
  it("an uploaded mp3's length reaches the post and the feed copy", async () => {
    const r = spawnSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-metadata", "title=tagged", "-f", "mp3", "pipe:1",
    ], { maxBuffer: 10 * 1024 * 1024 });
    expect(r.status).toBe(0);
    const fileId = await upload(author, "tone.mp3", r.stdout, "audio/mpeg");
    const id = await create(author, { type: "Media", title: "A tone", attachments: [{ fileId }] });
    for (const p of [await page(author, id), await feedCopy(author, id)]) {
      const a = p.attachments.find((x) => x.fileId === fileId);
      expect(a.kind).toBe("audio");
      expect(a.duration).toBeGreaterThan(3.8);
      expect(a.duration).toBeLessThan(4.2);
    }
  });
});
