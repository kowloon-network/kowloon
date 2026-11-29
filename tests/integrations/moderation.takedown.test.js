// Admin/moderator back doors (2026-11-29 audit).

let User, Post, File, FeedItems, Create, takeDown, modMayUse, canonicalTo;

const A = "@tdauthor@kwln.org";

beforeAll(async () => {
  ({ User, Post, File, FeedItems } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: takeDown } = await import("#methods/moderation/takeDown.js"));
  ({ modMayUse } = await import("#methods/auth/staffPolicy.js"));
  ({ canonicalTo } = await import("#methods/parse/canonicalTo.js"));
  await User.create({ username: "tdauthor", password: "tdauthorpass", email: "td@example.com", emailVerified: true });
});

async function postWithPhoto(text) {
  const f = await File.create({ actorId: A, to: "@public", originalFileName: "p.jpg", mimeType: "image/jpeg", size: 1, storageKey: "td-key", url: "https://kwln.org/files/td" });
  const res = await Create({
    type: "Create", actorId: A, objectType: "Post", to: "@public", canReply: "@public", canReact: "@public",
    object: { type: "Note", source: { content: text }, to: "@public", image: f.id },
  });
  expect(res.error).toBeUndefined();
  return { id: res.created?.id || res.result?.id, fileId: f.id };
}

test("a moderator takedown removes the post from feeds and hides its photo", async () => {
  const { id, fileId } = await postWithPhoto("reported post");
  expect(await FeedItems.exists({ id })).toBeTruthy();

  const r = await takeDown("Post", id, { by: "@admin@kwln.org" });
  expect(r.ok).toBe(true);
  expect(await FeedItems.exists({ id })).toBeNull();
  expect((await Post.findOne({ id }).lean()).deletedAt).toBeTruthy();
  expect((await File.findOne({ id: fileId }).lean()).deletedAt).toBeTruthy();
});

test("a hard takedown strips the text but keeps a tombstone", async () => {
  const { id, fileId } = await postWithPhoto("illegal content");
  await takeDown("Post", id, { by: "@admin@kwln.org", hard: true });
  const doc = await Post.findOne({ id }).lean();
  expect(doc).toBeTruthy();
  expect(doc.type).toBe("Tombstone");
  expect(doc.source).toBeUndefined();
  expect(await File.findOne({ id: fileId }).lean()).toBeNull();
});

test("moderator route policy can't be dodged with capital letters", () => {
  expect(modMayUse("PATCH", "/blocklist/blocked/someone@x.org")).toBe(true);
  expect(modMayUse("PATCH", "/blocklist/blocked/visibility")).toBe(false);
  expect(modMayUse("PATCH", "/blocklist/blocked/Visibility")).toBe(false);
});

test("'server only' never turns into public", () => {
  expect(canonicalTo("@server", { domain: "kwln.org" })).toBe("@kwln.org");
  expect(canonicalTo("@server", { domain: "" })).not.toBe("@public");
});
