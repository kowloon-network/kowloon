// GET /discover/feed -- the Discover FEED (methods/discover/feed.js).
//
// Covers: response shape; stability (same seed+anchor -> same pages, nothing
// repeated across pages); a new seed reshuffles; exclusions (own posts,
// followed authors, joined groups, blocked/muted people and servers, group
// posts, server-only for signed-out viewers, remote server-only never,
// non-discoverable people); the remote cap per page; max 2 posts per author
// per page and never two in a row; signed-out = public only; curated picks
// appear labelled.
import { TestClient } from "../helpers/client.js";
import { User, Group, Circle, FeedItems, Discovery, DiscoverySection } from "#schema";
import createActivity from "#methods/activities/create.js";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";
import { buildLayout, clearDiscoverCache, DISCOVER, remoteQuota } from "#methods/discover/feed.js";

const REMOTE = "remote.example";
const EVIL = "evil.example";

let domain;
let viewer, followed, blocked, muted, hiddenPerson, srvProfile;
const authors = [];
let viewerC, anonC;
const fx = {}; // fixture ids

async function mkUser(username, extra = {}) {
  const u = await User.create({
    id: `@${username}@${domain}`,
    username,
    email: `${username}@${domain}`,
    password: "pw",
    profile: { name: username },
    ...extra,
  });
  return u.id;
}

async function mkPost(actorId, to, content) {
  const r = await createActivity({
    type: "Create",
    objectType: "Post",
    actorId,
    to,
    canReply: to,
    canReact: to,
    object: { type: "Note", source: { content }, to },
  });
  if (r.error) throw new Error("post create: " + r.error);
  return r.result?.created?.id || r.activity?.objectId;
}

async function mkGroup(actorId, name) {
  const r = await createActivity({
    type: "Create",
    objectType: "Group",
    actorId,
    to: "@public",
    canReply: "@public",
    canReact: "@public",
    object: { type: "Group", name, summary: "x", rsvpPolicy: "open", to: "@public" },
  });
  if (r.error) throw new Error("group create: " + r.error);
  const gid = r.result?.created?.id || r.activity?.objectId;
  await Group.updateOne({ id: gid }, { $set: { to: "@public" } });
  return gid;
}

async function join(actorId, groupId) {
  const r = await createActivity({
    type: "Join",
    objectType: "Group",
    actorId,
    to: groupId,
    target: groupId,
    object: { id: groupId },
  });
  if (r.error) throw new Error("join: " + r.error);
}

async function addToSystemCircle(userId, which, memberId) {
  const u = await User.findOne({ id: userId }).select("circles").lean();
  await Circle.updateOne(
    { id: u.circles[which] },
    { $push: { members: { id: memberId, name: memberId } } }
  );
}

let remoteN = 0;
async function mkRemote(actor, { to = "public", media = false, host = REMOTE } = {}) {
  const id = `post:r${++remoteN}@${host}`;
  await FeedItems.create({
    id,
    actorId: `@${actor}@${host}`,
    objectType: "Post",
    type: media ? "Media" : "Note",
    origin: "remote",
    originDomain: host,
    to,
    publishedAt: new Date(Date.now() - remoteN * 1000),
    object: {
      id,
      type: media ? "Media" : "Note",
      actorId: `@${actor}@${host}`,
      actor: { name: actor },
      textPreview: `remote ${remoteN}`,
      attachments: media
        ? [{ fileId: `file:f${remoteN}@${host}`, kind: "photo", mediaType: "image/jpeg", name: "x.jpg" }]
        : [],
    },
  });
  return id;
}

// ---- helpers over responses ----
const postsOf = (item) =>
  item.kind === "post" ? [item.post] : item.kind === "media" ? item.posts : [];
const allPosts = (items) => items.flatMap(postsOf);
const isRemoteId = (id) => !String(id).endsWith(`@${domain}`);

async function getPage(client, params = {}) {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])
  ).toString();
  const res = await client.request(`/discover/feed${qs ? "?" + qs : ""}`);
  expect(res.status).toBe(200);
  return res.json;
}

async function allPages(client, seed, anchor) {
  const pages = [];
  let next = { seed, anchor, page: 0 };
  while (next && pages.length < 60) {
    const r = await getPage(client, next);
    pages.push(r);
    next = r.next;
  }
  return pages;
}

// A stable identity for an item, for comparing/duplicate checks.
const keyOf = (it) =>
  it.kind === "post"
    ? `post:${it.post.id}`
    : it.kind === "media"
      ? `media:${it.posts.map((p) => p.id).join(",")}`
      : `${it.kind}:${it[it.kind].id}`;

const idsOf = (it) =>
  it.kind === "post" ? [it.post.id] : it.kind === "media" ? it.posts.map((p) => p.id) : [it[it.kind].id];

let SEED = 12345;
let anchor;
let viewerPages, anonPages;

beforeAll(async () => {
  domain = getServerSettings().domain;
  viewer = await mkUser("dsviewer");
  followed = await mkUser("dsfollowed");
  blocked = await mkUser("dsblocked");
  muted = await mkUser("dsmuted");
  hiddenPerson = await mkUser("dshidden", { prefs: { discoverable: false } });
  srvProfile = await mkUser("dssrvprof", { to: `@${domain}` });
  for (let i = 0; i < 6; i++) authors.push(await mkUser(`dsauthor${i}`));

  viewerC = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  anonC = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  await viewerC.login("dsviewer", "pw");

  // Relationships.
  await addToSystemCircle(viewer, "following", followed);
  await addToSystemCircle(viewer, "blocked", blocked);
  await addToSystemCircle(viewer, "muted", muted);
  await addToSystemCircle(viewer, "blocked", `@${EVIL}`); // a whole server

  // Local posts: 4 public per author, plus one server-only each.
  fx.authorPosts = [];
  for (const a of authors) {
    for (let k = 0; k < 4; k++) fx.authorPosts.push(await mkPost(a, "@public", `p ${a} ${k}`));
  }
  // More writers, so early pages never need the soft cap to relax.
  for (let i = 0; i < 8; i++) {
    const extra = await mkUser(`dsextra${i}`);
    for (let k = 0; k < 2; k++) fx.authorPosts.push(await mkPost(extra, "@public", `x ${extra} ${k}`));
  }
  fx.serverOnly = [];
  for (const a of authors.slice(0, 2)) fx.serverOnly.push(await mkPost(a, `@${domain}`, `srv ${a}`));
  fx.own = await mkPost(viewer, "@public", "mine");
  fx.followedPost = await mkPost(followed, "@public", "followed");
  fx.blockedPost = await mkPost(blocked, "@public", "blocked");
  fx.mutedPost = await mkPost(muted, "@public", "muted");

  // Groups: one the viewer joined, one they didn't; a post in the open one.
  fx.joinedGroup = await mkGroup(authors[0], "Joined group");
  fx.openGroup = await mkGroup(authors[1], "Open group");
  await join(viewer, fx.joinedGroup);
  fx.groupPost = await mkPost(authors[1], fx.openGroup, "group post");

  // Circles: a public circle with 2 members (eligible), the viewer's own public
  // circle (not eligible), a 1-member circle (not eligible).
  const mkCircle = async (actorId, members, name) =>
    (
      await Circle.create({
        type: "Circle",
        name,
        actorId,
        to: "@public",
        members: members.map((id) => ({ id, name: id })),
        memberCount: members.length,
      })
    ).id;
  fx.goodCircle = await mkCircle(authors[2], [authors[3], authors[4]], "Good circle");
  fx.ownCircle = await mkCircle(viewer, [authors[3], authors[4]], "Own circle");
  fx.tinyCircle = await mkCircle(authors[2], [authors[3]], "Tiny circle");

  // Remote: 30 public posts from 6 authors (8 with photos), server-only ones
  // that must never show, and posts from a server the viewer blocked.
  fx.remote = [];
  for (let i = 0; i < 30; i++) fx.remote.push(await mkRemote(`ra${i % 6}`, { media: i % 4 === 0 }));
  fx.remoteServerOnly = [await mkRemote("rs1", { to: "server" }), await mkRemote("rs2", { to: "server" })];
  fx.evil = [await mkRemote("bad", { host: EVIL }), await mkRemote("bad2", { host: EVIL })];

  // Local photo posts (FeedItems only) so media rows have local material too.
  fx.localMedia = [];
  for (let i = 0; i < 4; i++) {
    const id = `post:media${i}@${domain}`;
    await FeedItems.create({
      id,
      actorId: authors[i],
      objectType: "Post",
      type: "Media",
      origin: "local",
      originDomain: domain,
      to: "public",
      publishedAt: new Date(),
      object: { id, type: "Media", actorId: authors[i], attachments: [{ fileId: `file:lm${i}@${domain}`, kind: "photo", mediaType: "image/jpeg" }] },
    });
    fx.localMedia.push(id);
  }

  // A curated pick (local public post by author 5).
  const section = await DiscoverySection.create({ name: "Picks", contentType: "posts", source: "curated" });
  fx.pickPost = await mkPost(authors[5], "@public", "picked post");
  await Discovery.create({ section: section.id, ref: fx.pickPost, refType: "Post", note: "Read this" });

  const first = await getPage(viewerC, { seed: SEED });
  anchor = first.anchor;
  viewerPages = await allPages(viewerC, SEED, anchor);
  anonPages = await allPages(anonC, SEED, anchor);
}, 120000);

describe("shape", () => {
  test("no params: server picks seed + anchor, returns page 0 and next", async () => {
    const r = await getPage(anonC);
    expect(Number.isInteger(r.seed)).toBe(true);
    expect(Number.isNaN(Date.parse(r.anchor))).toBe(false);
    expect(r.page).toBe(0);
    expect(Array.isArray(r.items)).toBe(true);
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.next).toEqual({ seed: r.seed, anchor: r.anchor, page: 1 });
  });

  test("items are one of the five kinds, each with its payload", () => {
    const kinds = new Set();
    for (const p of viewerPages) {
      for (const it of p.items) {
        kinds.add(it.kind);
        if (it.kind === "post") {
          expect(it.post.id).toBeTruthy();
          expect(it.post.actorId).toBeTruthy();
          expect("myReact" in it.post).toBe(true);
        } else if (it.kind === "media") {
          expect(it.posts.length).toBeGreaterThanOrEqual(DISCOVER.MEDIA_ROW_MIN);
          expect(it.posts.length).toBeLessThanOrEqual(DISCOVER.MEDIA_ROW);
        } else if (it.kind === "group") {
          expect(it.group).toMatchObject({ id: expect.any(String), rsvpPolicy: expect.any(String) });
          expect("memberCount" in it.group).toBe(true);
        } else if (it.kind === "circle") {
          expect(it.circle).toMatchObject({ id: expect.any(String), memberCount: expect.any(Number) });
          expect(typeof it.circle.userReacted).toBe("boolean");
        } else if (it.kind === "person") {
          expect(it.person).toMatchObject({ id: expect.any(String), username: expect.any(String) });
        } else {
          throw new Error("unknown kind " + it.kind);
        }
      }
    }
    for (const k of ["post", "media", "group", "circle", "person"]) expect(kinds).toContain(k);
  });

  test("the last page has next: null", () => {
    expect(viewerPages[viewerPages.length - 1].next).toBeNull();
  });
});

describe("stability", () => {
  test("same seed + anchor -> identical pages, also after a cache rebuild", async () => {
    clearDiscoverCache();
    for (let p = 0; p < Math.min(3, viewerPages.length); p++) {
      const again = await getPage(viewerC, { seed: SEED, anchor, page: p });
      expect(again.items.map(keyOf)).toEqual(viewerPages[p].items.map(keyOf));
    }
  });

  test("nothing repeats across pages", () => {
    const seen = new Set();
    for (const p of viewerPages) {
      for (const it of p.items) {
        for (const id of idsOf(it)) {
          expect(seen.has(id)).toBe(false);
          seen.add(id);
        }
      }
    }
  });

  test("a new seed reshuffles", async () => {
    const other = await getPage(viewerC, { seed: SEED + 1, anchor, page: 0 });
    expect(other.items.map(keyOf)).not.toEqual(viewerPages[0].items.map(keyOf));
  });

  test("things created after the anchor don't appear", async () => {
    const late = await mkPost(authors[0], "@public", "after the anchor");
    const pages = await allPages(viewerC, SEED, anchor);
    const ids = pages.flatMap((p) => allPosts(p.items).map((x) => x.id));
    expect(ids).not.toContain(late);
  });
});

describe("exclusions (signed in)", () => {
  let postIds, groupIds, circleIds, personIds;
  beforeAll(() => {
    const items = viewerPages.flatMap((p) => p.items);
    postIds = allPosts(items).map((p) => p.id);
    groupIds = items.filter((i) => i.kind === "group").map((i) => i.group.id);
    circleIds = items.filter((i) => i.kind === "circle").map((i) => i.circle.id);
    personIds = items.filter((i) => i.kind === "person").map((i) => i.person.id);
  });

  test("ordinary content does show up", () => {
    expect(postIds.some((id) => fx.authorPosts.includes(id))).toBe(true);
    expect(postIds.some((id) => fx.remote.includes(id))).toBe(true);
    expect(groupIds).toContain(fx.openGroup);
    expect(circleIds).toContain(fx.goodCircle);
    expect(personIds).toContain(authors[0]);
  });

  test("local members get server-only local posts", () => {
    expect(postIds.some((id) => fx.serverOnly.includes(id))).toBe(true);
  });

  test("no own, followed, blocked or muted posts", () => {
    for (const id of [fx.own, fx.followedPost, fx.blockedPost, fx.mutedPost]) expect(postIds).not.toContain(id);
  });

  test("no group posts, no joined groups", () => {
    expect(postIds).not.toContain(fx.groupPost);
    expect(groupIds).not.toContain(fx.joinedGroup);
  });

  test("no remote server-only posts, nothing from a blocked server", () => {
    for (const id of [...fx.remoteServerOnly, ...fx.evil]) expect(postIds).not.toContain(id);
  });

  test("circles: not the viewer's own, not tiny ones", () => {
    expect(circleIds).not.toContain(fx.ownCircle);
    expect(circleIds).not.toContain(fx.tinyCircle);
  });

  test("people: not self, not followed/blocked/muted, not non-discoverable", () => {
    for (const id of [viewer, followed, blocked, muted, hiddenPerson]) expect(personIds).not.toContain(id);
  });

  test("a fresh block hides that author on later pages straight away", async () => {
    const victim = authors[0];
    await addToSystemCircle(viewer, "muted", victim);
    try {
      const pages = await allPages(viewerC, SEED, anchor); // cached layout
      const items = pages.flatMap((p) => p.items);
      expect(allPosts(items).map((p) => p.actorId)).not.toContain(victim);
      expect(items.filter((i) => i.kind === "person").map((i) => i.person.id)).not.toContain(victim);
    } finally {
      const u = await User.findOne({ id: viewer }).select("circles").lean();
      await Circle.updateOne({ id: u.circles.muted }, { $pull: { members: { id: victim } } });
    }
  });
});

describe("signed out", () => {
  test("public only: no server-only posts or server-only profiles", () => {
    const items = anonPages.flatMap((p) => p.items);
    const posts = allPosts(items);
    expect(posts.length).toBeGreaterThan(0);
    for (const p of posts) expect(p.to).toBe("@public");
    for (const id of fx.serverOnly) expect(posts.map((p) => p.id)).not.toContain(id);
    const people = items.filter((i) => i.kind === "person").map((i) => i.person.id);
    expect(people).not.toContain(srvProfile);
    expect(people).not.toContain(hiddenPerson);
    for (const id of [...fx.remoteServerOnly]) expect(posts.map((p) => p.id)).not.toContain(id);
  });

  test("but the signed-in local member does see the server-only profile", () => {
    const people = viewerPages.flatMap((p) => p.items).filter((i) => i.kind === "person").map((i) => i.person.id);
    expect(people).toContain(srvProfile);
  });

  test("no viewer-specific exclusions: followed author's post can show", () => {
    const ids = allPosts(anonPages.flatMap((p) => p.items)).map((p) => p.id);
    expect(ids).toContain(fx.followedPost);
  });
});

describe("mixing rules", () => {
  test("remote posts per page never exceed the quota", () => {
    const quota = remoteQuota(fx.remote.length);
    expect(quota).toBe(DISCOVER.REMOTE_MIN);
    let sawRemote = false;
    for (const p of viewerPages) {
      const n = allPosts(p.items).filter((x) => isRemoteId(x.id)).length;
      expect(n).toBeLessThanOrEqual(quota);
      if (n) sawRemote = true;
    }
    expect(sawRemote).toBe(true);
    const n0 = allPosts(viewerPages[0].items).filter((x) => isRemoteId(x.id)).length;
    expect(n0).toBe(quota);
  });

  test("page 0 (plenty of authors): max 2 posts per author", () => {
    // The cap is soft (see buildLayout tests) but page 0 here has enough
    // distinct authors that it never needs relaxing.
    for (const pages of [viewerPages, anonPages]) {
      const p = pages[0];
      const counts = new Map();
      for (const x of allPosts(p.items)) counts.set(x.actorId, (counts.get(x.actorId) || 0) + 1);
      for (const n of counts.values()) expect(n).toBeLessThanOrEqual(DISCOVER.PER_AUTHOR);
    }
  });

  test("never the same author in adjacent post slots while alternatives exist", () => {
    for (const pages of [viewerPages, anonPages]) {
      pages.forEach((p, pi) => {
        // Authors still unshown from here on; with only one, adjacency is allowed.
        const later = new Set(pages.slice(pi).flatMap((q) => allPosts(q.items).map((x) => x.actorId)));
        if (later.size <= 1) return;
        for (let i = 1; i < p.items.length; i++) {
          const a = p.items[i - 1];
          const b = p.items[i];
          if (a.kind === "post" && b.kind === "post") expect(a.post.actorId).not.toBe(b.post.actorId);
        }
      });
    }
  });

  test("curated pick appears labelled", () => {
    const items = viewerPages.flatMap((p) => p.items);
    const pick = items.find((i) => i.pick);
    expect(pick).toBeTruthy();
    expect(pick.kind).toBe("post");
    expect(pick.post.id).toBe(fx.pickPost);
    expect(pick.pick.note).toBe("Read this");
    expect(typeof pick.pick.by).toBe("string");
    // ...and only once, as a pick.
    expect(allPosts(items).filter((p) => p.id === fx.pickPost).length).toBe(1);
  });
});

describe("buildLayout (pure)", () => {
  const mk = (n, authorOf) =>
    Array.from({ length: n }, (_, i) => ({ id: `p${i}`, actorId: authorOf(i), media: false, remote: false }));
  const poolsOf = (local) => ({ local, remote: [], groups: [], circles: [], people: [], picks: [] });
  const maxPerAuthor = (page) => {
    const c = new Map();
    for (const it of page) c.set(it.actorId, (c.get(it.actorId) || 0) + 1);
    return Math.max(...c.values());
  };
  const adjacent = (page) => page.some((it, i) => i > 0 && it.actorId === page[i - 1].actorId);

  test("deterministic", () => {
    const pools = poolsOf(mk(40, (i) => `@a${i % 5}@x`));
    expect(buildLayout(pools, 7, 20)).toEqual(buildLayout(pools, 7, 20));
  });

  test("multi-author pool: max 2 per author, never adjacent", () => {
    // 10 authors x 10 posts: every page can be filled within the cap.
    const pages = buildLayout(poolsOf(mk(100, (i) => `@a${i % 10}@x`)), 7, 20);
    expect(pages.length).toBe(5);
    for (const page of pages) {
      expect(page.length).toBe(20);
      expect(maxPerAuthor(page)).toBeLessThanOrEqual(DISCOVER.PER_AUTHOR);
      expect(adjacent(page)).toBe(false);
    }
  });

  test("single-author pool: the cap relaxes and pages fill to the limit", () => {
    const pages = buildLayout(poolsOf(mk(100, () => "@solo@x")), 7, 20);
    expect(pages.length).toBe(5);
    for (const page of pages) expect(page.length).toBe(20);
  });

  test("small server (3 writers): pages fill, same author never adjacent", () => {
    const pages = buildLayout(poolsOf(mk(60, (i) => `@w${i % 3}@x`)), 7, 20);
    expect(pages.length).toBe(3);
    for (const page of pages) {
      expect(page.length).toBe(20);
      expect(maxPerAuthor(page)).toBeGreaterThan(DISCOVER.PER_AUTHOR); // relaxed
      expect(adjacent(page)).toBe(false);
    }
  });

  test("one dominant author + a few others: full page, kept apart", () => {
    const pages = buildLayout(poolsOf(mk(40, (i) => (i < 25 ? "@big@x" : `@a${i % 4}@x`))), 7, 20);
    expect(pages[0].length).toBe(20);
    // 20 slots, 15 non-big posts available: big can always be separated.
    expect(adjacent(pages[0])).toBe(false);
  });

  test("remote cap stays strict even when the cap relaxes", () => {
    const remote = Array.from({ length: 40 }, (_, i) => ({ id: `r${i}`, actorId: "@far@y", media: false, remote: true }));
    const pages = buildLayout({ local: mk(10, () => "@solo@x"), remote, groups: [], circles: [], people: [], picks: [] }, 3, 20);
    for (const page of pages) {
      expect(page.filter((it) => it.id.startsWith("r")).length).toBeLessThanOrEqual(remoteQuota(40));
    }
  });

  test("empty pools -> no pages", () => {
    expect(buildLayout({ local: [], remote: [], groups: [], circles: [], people: [], picks: [] }, 1, 20)).toEqual([]);
  });

  test("remote quota scales 5..10 and is 0 with none", () => {
    expect(remoteQuota(0)).toBe(0);
    expect(remoteQuota(3)).toBe(5);
    expect(remoteQuota(150)).toBe(10);
  });
});
