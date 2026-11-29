// Posting permissions (2026-11-29 audit): who may send what where, and who
// can reach whom.

let User, Circle, Group, File, Bookmark, Notification, Post, Create, Update, React, createNotification;

const A = "@paowner@kwln.org";
const M = "@pamallory@kwln.org";

beforeAll(async () => {
  ({ User, Circle, Group, File, Bookmark, Notification, Post } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: Update } = await import("#ActivityParser/handlers/Update/index.js"));
  ({ default: React } = await import("#ActivityParser/handlers/React/index.js"));
  ({ default: createNotification } = await import("#methods/notifications/create.js"));
  await User.create({ username: "paowner", password: "paownerpass", email: "pa@example.com", emailVerified: true });
  await User.create({ username: "pamallory", password: "pamallorypass", email: "pm@example.com", emailVerified: true });
});

const createPost = (actorId, to, extra = {}) =>
  Create({
    type: "Create", actorId, objectType: "Post", to, canReply: to, canReact: to,
    object: { type: "Note", source: { content: "x" }, to, canReply: to, canReact: to, ...extra },
  });

test("can't post into a group you're not a member of", async () => {
  const g = await Group.create({ name: "Club", actorId: A, to: "@public", rsvpPolicy: "approvalOnly" });
  const res = await createPost(M, g.id);
  expect(res.error).toMatch(/only members/i);
  const ok = await createPost(A, g.id);
  expect(ok.error).toBeUndefined();
});

test("can't post into a group that blocked you, even as a member", async () => {
  const g = await Group.create({ name: "Strict club", actorId: A, to: "@public", rsvpPolicy: "open" });
  const group = await Group.findOne({ id: g.id }).lean();
  await Circle.updateOne({ id: group.circles.members }, { $push: { members: { id: M } } });
  await Circle.updateOne({ id: group.circles.blocked }, { $push: { members: { id: M } } });
  expect((await createPost(M, g.id)).error).toMatch(/blocked/i);
});

test("can't address someone else's circle", async () => {
  const c = await Circle.create({ name: "A's friends", actorId: A, to: A, members: [] });
  expect((await createPost(M, c.id)).error).toMatch(/your own circles/i);
  expect((await createPost(A, c.id)).error).toBeUndefined();
});

test("can't move your post into someone else's circle by editing", async () => {
  const c = await Circle.create({ name: "A's other friends", actorId: A, to: A, members: [] });
  const res = await createPost(M, "@public");
  const id = res.created?.id || res.result?.id;
  const upd = await Update({ type: "Update", actorId: M, objectType: "Post", target: id, object: { to: c.id } });
  expect(upd.error).toMatch(/your own circles/i);
  expect((await Post.findOne({ id }).lean()).to).toBe("@public");
});

test("someone you've blocked can't notify you", async () => {
  const owner = await User.findOne({ id: A }).lean();
  await Circle.updateOne({ id: owner.circles.blocked }, { $push: { members: { id: M } } });
  const n = await createNotification({ type: "mention", recipientId: A, actorId: M, objectId: "post:x@kwln.org" });
  expect(n).toBeNull();
  expect(await Notification.countDocuments({ recipientId: A, actorId: M })).toBe(0);
  await Circle.updateOne({ id: owner.circles.blocked }, { $pull: { members: { id: M } } });
});

test("can't claim someone else's unposted upload", async () => {
  const f = await File.create({ actorId: A, to: A, originalFileName: "private.jpg", mimeType: "image/jpeg", size: 1, storageKey: "k1", url: "https://kwln.org/files/x" });
  const res = await createPost(M, "@public", { image: f.id });
  expect(res.error).toBeUndefined();
  expect((await File.findOne({ id: f.id }).lean()).parentObject ?? null).toBeNull();
});

test("can't react to a private bookmark", async () => {
  const b = await Bookmark.create({ actorId: A, ownerId: A, type: "Bookmark", href: "https://example.com", name: "secret", to: A });
  const res = await React({ type: "React", actorId: M, objectType: "React", to: b.id, object: { emoji: "*", name: "star" } });
  expect(res.error).toMatch(/not found/i);
});
