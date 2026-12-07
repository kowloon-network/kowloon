// A group's posts reach someone's FEEDS only if they are a member of the group
// (owner rule 2026-07-18, reconfirmed 2026-11-30) -- whatever the group's
// visibility. Before this, a public or server-only group post by someone you
// had in a circle showed up in that circle's feed (getTimeline matched the
// author's "@public"/"@server" FanOut row and canView let anyone see a public
// group's posts).
//
// Covered for each group visibility (public, server, private):
//   - circle feed (GET /circles/:id/posts -> getTimeline): non-member who
//     follows the author does NOT get it; a member does
//   - All Posts / Community (GET /posts, ?to=public, ?to=server, /posts/server,
//     RSS): nobody gets group posts
//   - a member who is kicked stops getting it in their feed
//   - the group page / single-post rules are unchanged (public group post is
//     still readable by id by a non-member)
import { TestClient } from "../helpers/client.js";
import { User, Group, Circle } from "#schema";
import createActivity from "#methods/activities/create.js";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";

let domain, author, member, outsider;
let authorC, memberC, outsiderC;

async function mkUser(username) {
  const u = await User.create({
    id: `@${username}@${domain}`,
    username,
    email: `${username}@${domain}`,
    password: "pw",
    profile: { name: username },
  });
  return u.id;
}

async function mkGroup(to) {
  const r = await createActivity({
    type: "Create",
    objectType: "Group",
    actorId: author,
    // Groups can only be CREATED public or community now (2026-12-07); a
    // private/circle `to` is set directly below so the read-side gating for
    // legacy groups stays covered.
    to: "@public",
    canReply: "@public",
    canReact: "@public",
    object: { type: "Group", name: `FG ${to}`, summary: "x", rsvpPolicy: "open", to: "@public" },
  });
  if (r.error) throw new Error("group create: " + r.error);
  const gid = r.result?.created?.id || r.activity?.objectId;
  const g = await Group.findOne({ id: gid }).lean();
  if (g.to !== to) await Group.updateOne({ id: gid }, { $set: { to } });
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

async function mkPost(to, content) {
  const r = await createActivity({
    type: "Create",
    objectType: "Post",
    actorId: author,
    to,
    canReply: to,
    canReact: to,
    object: { type: "Note", source: { content }, to },
  });
  if (r.error) throw new Error("post create: " + r.error);
  return r.result?.created?.id || r.activity?.objectId;
}

async function followingCircle(userId) {
  const u = await User.findOne({ id: userId }).select("circles").lean();
  return u.circles.following;
}

// Put the author in this user's Following circle (the "follow").
async function follow(userId, targetId) {
  const cid = await followingCircle(userId);
  await Circle.updateOne(
    { id: cid, "members.id": { $ne: targetId } },
    { $push: { members: { id: targetId, name: targetId } } }
  );
  return cid;
}

const ids = (res) => (res.json?.orderedItems || []).map((p) => p.id);

async function circleFeed(client, circleId) {
  const res = await client.request(`/circles/${encodeURIComponent(circleId)}/posts?limit=100`);
  expect(res.status).toBe(200);
  return ids(res);
}

async function firehoses(client) {
  const out = [];
  for (const path of ["/posts?limit=100", "/posts?to=public&limit=100", "/posts?to=server&limit=100", "/posts/server?limit=100"]) {
    const res = await client.request(path);
    if (res.status === 200) out.push(...ids(res));
  }
  return out;
}

let outsiderFollowing, memberFollowing;

beforeAll(async () => {
  domain = getServerSettings().domain;
  author = await mkUser("fgauthor");
  member = await mkUser("fgmember");
  outsider = await mkUser("fgoutsider");
  const base = global.__TEST_BASE_URL__;
  authorC = new TestClient({ baseURL: base });
  memberC = new TestClient({ baseURL: base });
  outsiderC = new TestClient({ baseURL: base });
  await authorC.login("fgauthor", "pw");
  await memberC.login("fgmember", "pw");
  await outsiderC.login("fgoutsider", "pw");
  // Both the member and the outsider follow the author.
  outsiderFollowing = await follow(outsider, author);
  memberFollowing = await follow(member, author);
}, 60000);

const VISIBILITIES = [
  ["public", () => "@public"],
  ["server-only", () => `@${domain}`],
  ["private", () => author], // members-only: addressed to the owner
];

describe.each(VISIBILITIES)("%s group", (label, toFn) => {
  let gid, pid, plainPid;

  beforeAll(async () => {
    gid = await mkGroup(toFn());
    await join(member, gid);
    pid = await mkPost(gid, `group post (${label})`);
    // A normal public post by the same author, as a control.
    plainPid = await mkPost("@public", `plain post (${label})`);
    expect(pid).toBeTruthy();
    expect(plainPid).toBeTruthy();
  });

  test("non-member who follows the author: not in their circle feed", async () => {
    const feed = await circleFeed(outsiderC, outsiderFollowing);
    expect(feed).toContain(plainPid); // the follow itself works
    expect(feed).not.toContain(pid);
  });

  test("member: in their circle feed", async () => {
    const feed = await circleFeed(memberC, memberFollowing);
    expect(feed).toContain(pid);
  });

  test("author: their own group post is in their own feed", async () => {
    const feed = await circleFeed(authorC, await followingCircle(author));
    expect(feed).toContain(pid);
  });

  test("All Posts / Community / server firehoses never carry group posts", async () => {
    for (const c of [outsiderC, memberC, authorC]) {
      const seen = await firehoses(c);
      expect(seen).not.toContain(pid);
    }
    const anon = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
    expect(await firehoses(anon)).not.toContain(pid);
  });

  test("kicked member: drops out of their feed", async () => {
    const g = await Group.findOne({ id: gid }).lean();
    await Circle.updateOne({ id: g.circles.members }, { $pull: { members: { id: member } } });
    try {
      const feed = await circleFeed(memberC, memberFollowing);
      expect(feed).not.toContain(pid);
    } finally {
      await Circle.updateOne(
        { id: g.circles.members, "members.id": { $ne: member } },
        { $push: { members: { id: member, name: member } } }
      );
    }
  });
});

test("group page rules unchanged: a public group's post is still readable by id by a non-member", async () => {
  const gid = await mkGroup("@public");
  const pid = await mkPost(gid, "public group, read by id");
  const res = await outsiderC.request(`/posts/${encodeURIComponent(pid)}`);
  expect(res.status).toBe(200);
  const list = await outsiderC.request(`/groups/${encodeURIComponent(gid)}/posts`);
  expect(list.status).toBe(200);
  expect(ids(list)).toContain(pid);
});

// Owner decision 2026-11-30: posts from your groups show in your Following
// (home) feed only. Any other circle ("Family") shows just its members' own
// posts, even when you and the author are both in the group.
test("a member's other circles don't show group posts; Following does", async () => {
  const gid = await mkGroup("@public");
  await join(member, gid);
  const pid = await mkPost(gid, "group post, other circle check");
  const plain = await mkPost("@public", "plain post, other circle check");
  const fam = await Circle.create({
    name: "Family", actorId: member, to: member, type: "Circle",
    members: [{ id: author, name: author }],
  });
  const famFeed = await circleFeed(memberC, fam.id);
  expect(famFeed).toContain(plain);
  expect(famFeed).not.toContain(pid);
  expect(await circleFeed(memberC, memberFollowing)).toContain(pid);
});
