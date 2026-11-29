// Visibility redesign (2026-11-29 audit): who may see a local post is
// decided LIVE -- current audience, current circle/group membership, blocks
// -- not by a delivery record written once at posting time.

let User, Circle, Group, FeedItems, FeedFanOut, Create, Update, canView, getTimeline;

const A = "@vauthor@kwln.org";
const B = "@vreader@kwln.org";

beforeAll(async () => {
  ({ User, Circle, Group, FeedItems, FeedFanOut } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: Update } = await import("#ActivityParser/handlers/Update/index.js"));
  ({ canView } = await import("#methods/feed/visibility.js"));
  ({ default: getTimeline } = await import("#methods/feed/getTimeline.js"));
  await User.create({ username: "vauthor", password: "vauthorpass", email: "va@example.com", emailVerified: true });
  await User.create({ username: "vreader", password: "vreaderpass", email: "vr@example.com", emailVerified: true });
});

async function post(to, text = "hi") {
  const res = await Create({
    type: "Create", actorId: A, objectType: "Post", to, canReply: to, canReact: to,
    object: { type: "Note", source: { content: text }, to, canReply: to, canReact: to },
  });
  expect(res.error).toBeUndefined();
  const id = res.created?.id || res.result?.id;
  return FeedItems.findOne({ id }).lean();
}

async function circleWith(members) {
  const c = await Circle.create({ name: "Friends", actorId: A, to: A, members: members.map((id) => ({ id })) });
  return c.id;
}

test("removed from a circle: can no longer see the circle's old posts", async () => {
  const circleId = await circleWith([B]);
  const item = await post(circleId, "circle secret");
  expect(await canView(item, B)).toBe(true);

  await Circle.updateOne({ id: circleId }, { $pull: { members: { id: B } } });
  expect(await canView(item, B)).toBe(false);
  expect(await canView(item, A)).toBe(true); // the author always can
});

test("narrowing a post to 'only me' hides it from everyone else", async () => {
  const item = await post("@public", "was public");
  expect(await canView(item, B)).toBe(true);
  const res = await Update({ type: "Update", actorId: A, objectType: "Post", target: item.id, object: { to: A } });
  expect(res.error).toBeUndefined();
  const fresh = await FeedItems.findOne({ id: item.id }).lean();
  expect(await canView(fresh, B)).toBe(false);
  expect(await canView(fresh, null)).toBe(false);
});

test("blocking someone hides your restricted posts from them even if they're still in the circle", async () => {
  const circleId = await circleWith([B]);
  const item = await post(circleId, "not for blocked people");
  expect(await canView(item, B)).toBe(true);
  const author = await User.findOne({ id: A }).lean();
  await Circle.updateOne({ id: author.circles.blocked }, { $push: { members: { id: B } } });
  expect(await canView(item, B)).toBe(false);
  await Circle.updateOne({ id: author.circles.blocked }, { $pull: { members: { id: B } } });
});

test("kicked from a members-only group: can't see its old posts", async () => {
  const g = await Group.create({ name: "Private club", actorId: A, to: "circle:none@kwln.org", rsvpPolicy: "approvalOnly" });
  const group = await Group.findOne({ id: g.id }).lean();
  await Circle.updateOne({ id: group.circles.members }, { $push: { members: { id: B } } });
  const item = await post(group.id, "club only");
  expect(await canView(item, B)).toBe(true);

  await Circle.updateOne({ id: group.circles.members }, { $pull: { members: { id: B } } });
  expect(await canView(item, B)).toBe(false);
});

test("widening a circle post to public re-delivers it", async () => {
  const circleId = await circleWith([]);
  const item = await post(circleId, "going public");
  expect(await canView(item, B)).toBe(false);
  await Update({ type: "Update", actorId: A, objectType: "Post", target: item.id, object: { to: "@public" } });
  const fresh = await FeedItems.findOne({ id: item.id }).lean();
  expect(await canView(fresh, B)).toBe(true);
  expect(await FeedFanOut.exists({ feedItemId: item.id, to: "@public" })).toBeTruthy();
});
