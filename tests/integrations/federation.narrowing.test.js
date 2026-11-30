// 2026-11-29 audit: narrowed or deleted posts must stop being served to
// other servers, and private circle feeds stay private.

import { TestClient } from "../helpers/client.js";

let User, Circle, Activity, Create, Update, Delete, generateToken;
const A = "@narrowa@kwln.org";
const B = "@narrowb@kwln.org";

beforeAll(async () => {
  ({ User, Circle, Activity } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: Update } = await import("#ActivityParser/handlers/Update/index.js"));
  ({ default: Delete } = await import("#ActivityParser/handlers/Delete/index.js"));
  ({ default: generateToken } = await import("#methods/generate/token.js"));
  await User.create({ username: "narrowa", password: "narrowapass", email: "na@example.com", emailVerified: true });
  await User.create({ username: "narrowb", password: "narrowbpass", email: "nb@example.com", emailVerified: true });
});

const anon = () => new TestClient({ baseURL: global.__TEST_BASE_URL__ });
async function publicPost(text) {
  const res = await Create({
    type: "Create", actorId: A, objectType: "Post", to: "@public", canReply: "@public", canReact: "@public",
    object: { type: "Note", source: { content: text }, to: "@public" },
  });
  const id = res.created?.id || res.result?.id;
  // The outbox route logs an Activity for every write; calling the handler
  // directly doesn't, so log it here the way the route would.
  await Activity.create({ type: "Create", actorId: A, to: "@public", objectType: "Post", objectId: id, object: { id, to: "@public", source: { content: text } } });
  return id;
}
const firehoseIds = async () => {
  const { json } = await anon().request("/outbox?limit=100");
  return (json.orderedItems || []).map((a) => a.objectId).filter(Boolean);
};

test("the public firehose stops serving a post once it's narrowed or deleted", async () => {
  const keep = await publicPost("stays public");
  const narrow = await publicPost("will be narrowed");
  const gone = await publicPost("will be deleted");
  let ids = await firehoseIds();
  expect(ids).toEqual(expect.arrayContaining([keep, narrow, gone]));

  await Update({ type: "Update", actorId: A, objectType: "Post", target: narrow, object: { to: A } });
  await Delete({ type: "Delete", actorId: A, objectType: "Post", target: gone });
  ids = await firehoseIds();
  expect(ids).toContain(keep);
  expect(ids).not.toContain(narrow);
  expect(ids).not.toContain(gone);
});

test("a member can't read someone's private circle feed", async () => {
  const c = await Circle.create({ name: "Private", actorId: A, to: A, members: [{ id: B }] });
  const asB = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  asB.setToken(await generateToken(B));
  expect((await asB.request(`/circles/${encodeURIComponent(c.id)}/posts`)).status).toBe(403);
  const asA = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  asA.setToken(await generateToken(A));
  expect((await asA.request(`/circles/${encodeURIComponent(c.id)}/posts`)).status).toBe(200);
});
