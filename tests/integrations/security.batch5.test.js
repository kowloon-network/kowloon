// 2026-11-29 audit, batch 5: smaller security fixes.

import { TestClient } from "../helpers/client.js";

let User, Group, Circle, Post, Block, Create, generateToken;

beforeAll(async () => {
  ({ User, Group, Circle, Post } = await import("#schema"));
  ({ default: Block } = await import("#ActivityParser/handlers/Block/index.js"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: generateToken } = await import("#methods/generate/token.js"));
  await User.create({ username: "b5user", password: "b5userpass", email: "b5@example.com", emailVerified: true });
});

const anon = () => new TestClient({ baseURL: global.__TEST_BASE_URL__ });

test("a private group isn't handed out by /resolve", async () => {
  const g = await Group.create({ name: "Hidden", actorId: "@b5user@kwln.org", to: "@b5user@kwln.org", rsvpPolicy: "approvalOnly" });
  const { status } = await anon().request(`/resolve?id=${encodeURIComponent(g.id)}`);
  expect(status).toBe(404);
});

test("a public group still resolves", async () => {
  const g = await Group.create({ name: "Open", actorId: "@b5user@kwln.org", to: "@public", rsvpPolicy: "open" });
  const { status } = await anon().request(`/resolve?id=${encodeURIComponent(g.id)}`);
  expect(status).toBe(200);
});

test("you can block someone on another server we've never fetched", async () => {
  const res = await Block({ type: "Block", actorId: "@b5user@kwln.org", target: "@stranger@far.example" });
  expect(res.error).toBeUndefined();
  const me = await User.findOne({ id: "@b5user@kwln.org" }).lean();
  expect(await Circle.exists({ id: me.circles.blocked, "members.id": "@stranger@far.example" })).toBeTruthy();
});

test("a closed account's posts go when GC removes the account", async () => {
  await User.create({ username: "b5closed", password: "b5closedpass", email: "b5c@example.com", emailVerified: true });
  const res = await Create({
    type: "Create", actorId: "@b5closed@kwln.org", objectType: "Post", to: "@public", canReply: "@public", canReact: "@public",
    object: { type: "Note", source: { content: "left behind" }, to: "@public" },
  });
  const postId = res.created?.id || res.result?.id;
  // Closed 60 days ago (past the default 30-day retention).
  await User.updateOne({ id: "@b5closed@kwln.org" }, { $set: { deletedAt: new Date(Date.now() - 60 * 864e5), active: false } });
  const gc = (await import("#methods/gc/index.js")).default;
  await gc.runGC();
  expect(await User.countDocuments({ id: "@b5closed@kwln.org" })).toBe(0);
  const post = await Post.findOne({ id: postId }).lean();
  expect(post?.deletedAt).toBeTruthy();
  expect(post?.source).toBeUndefined();
});
