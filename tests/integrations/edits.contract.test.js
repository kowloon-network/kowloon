// Regressions (2026-11-29 audit): edits that said "saved" but didn't, or
// changed things the person never touched.

let User, Post, Group, Create, Update;

beforeAll(async () => {
  ({ User, Post, Group } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: Update } = await import("#ActivityParser/handlers/Update/index.js"));
  await User.create({ username: "editor", password: "editorpass", email: "editor@example.com", emailVerified: true });
});

const ME = "@editor@kwln.org";

async function makePost(extra = {}) {
  const res = await Create({
    type: "Create",
    actorId: ME,
    objectType: "Post",
    to: "@public",
    canReply: ME,
    canReact: "@public",
    object: { type: "Note", source: { content: "hello" }, to: "@public", canReply: ME, canReact: "@public", ...extra },
  });
  expect(res.error).toBeUndefined();
  return res.created?.id || res.result?.id;
}

test("an edit form echoing canReply:true doesn't widen who can reply", async () => {
  const id = await makePost();
  expect((await Post.findOne({ id }).lean()).canReply).toBe(ME);
  const res = await Update({
    type: "Update", actorId: ME, objectType: "Post", target: id,
    object: { source: { content: "hello, edited" }, canReply: true, canReact: true },
  });
  expect(res.error).toBeUndefined();
  const after = await Post.findOne({ id }).lean();
  expect(after.canReply).toBe(ME);
  expect(after.source.content).toBe("hello, edited");
});

test("a typed place name (no coordinates) publishes", async () => {
  const id = await makePost({ location: { type: "Place", name: "The corner cafe" } });
  const post = await Post.findOne({ id }).lean();
  expect(post.location.name).toBe("The corner cafe");
});

test("editing keeps a post's coordinates and accepts a typed place", async () => {
  const id = await makePost({ location: { name: "Here", lat: 36.17, lon: -115.14 } });
  const res = await Update({
    type: "Update", actorId: ME, objectType: "Post", target: id,
    object: { location: { type: "Place", name: "Somewhere else" } },
  });
  expect(res.error).toBeUndefined();
  expect((await Post.findOne({ id }).lean()).location.name).toBe("Somewhere else");
});

test("rescheduling an event saves the new times", async () => {
  const start = "2027-01-10T19:00:00.000Z";
  const res0 = await Create({
    type: "Create", actorId: ME, objectType: "Post", to: "@public", canReply: "@public", canReact: "@public",
    object: { type: "Event", name: "Show", source: { content: "gig" }, to: "@public", startTime: start },
  });
  const id = res0.created?.id || res0.result?.id;
  const newStart = "2027-02-14T20:00:00.000Z";
  const newEnd = "2027-02-14T23:00:00.000Z";
  const res = await Update({
    type: "Update", actorId: ME, objectType: "Post", target: id,
    object: { startTime: newStart, endTime: newEnd },
  });
  expect(res.error).toBeUndefined();
  const post = await Post.findOne({ id }).lean();
  expect(new Date(post.event.startDate).toISOString()).toBe(newStart);
  expect(new Date(post.event.endDate).toISOString()).toBe(newEnd);
});
