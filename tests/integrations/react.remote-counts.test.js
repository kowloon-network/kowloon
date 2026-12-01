// Reacting to ANOTHER server's post must not clobber the counts we cached
// from its home server. We only hold our own users' reacts for a remote post,
// so recomputing reactCount from our React collection turned "12 reactions"
// into "1" on every feed card the moment one of our users reacted.
// Remote targets now get a delta applied instead; local targets still
// recount from the collection.
import { User, React, FeedItems } from "#schema";
import ReactHandler, { syncTargetReactState } from "#ActivityParser/handlers/React/index.js";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";

const HOST = "home.example";
const REMOTE_POST = `post:0000000000000000000000c1@${HOST}`;
let domain, bob;

beforeAll(async () => {
  await React.createIndexes();
  domain = getServerSettings().domain;
  bob = (await User.create({ id: `@rcbob@${domain}`, username: "rcbob", email: `rcbob@${domain}`, password: "pw" })).id;
  await FeedItems.create({
    id: REMOTE_POST,
    actorId: `@author@${HOST}`,
    objectType: "Post",
    type: "Note",
    origin: "remote",
    originDomain: HOST,
    to: "public",
    canReply: "public",
    canReact: "public",
    publishedAt: new Date(),
    object: {
      id: REMOTE_POST,
      type: "Note",
      actorId: `@author@${HOST}`,
      textPreview: "popular elsewhere",
      // As cached from the home server: 12 reactions, none of them ours.
      reactCount: 12,
      reactPreview: "❤️",
      reactSummary: "❤️\u{1F602}",
    },
  });
}, 60000);

const cached = async () => (await FeedItems.findOne({ id: REMOTE_POST }).lean()).object;
const react = (emoji) =>
  ReactHandler({
    type: "React",
    objectType: "React",
    actorId: bob,
    to: REMOTE_POST,
    object: emoji ? { emoji, name: emoji } : { emoji: "" },
  });

test("a local user's new reaction adds one to the home server's count", async () => {
  const r = await react("\u{1F44D}");
  expect(r.error).toBeUndefined();
  expect(r.result.status).toBe("reacted");
  const obj = await cached();
  expect(obj.reactCount).toBe(13);
  expect(obj.reactPreview).toBe("❤️");
  expect(obj.reactSummary).toBe("❤️\u{1F602}\u{1F44D}");
  // myReact still comes from our own React row.
  expect((await React.findOne({ actorId: bob, target: REMOTE_POST }).lean()).emoji).toBe("\u{1F44D}");
});

test("replacing the emoji leaves the count alone", async () => {
  const r = await react("\u{1F602}");
  expect(r.result.status).toBe("replaced");
  const obj = await cached();
  expect(obj.reactCount).toBe(13);
  expect(obj.reactSummary).toBe("❤️\u{1F602}\u{1F44D}");
});

test("clearing takes one off, not down to our local count", async () => {
  const r = await react(null);
  expect(r.result.status).toBe("unreacted");
  expect((await cached()).reactCount).toBe(12);
});

test("a bare recount call (no change) leaves a remote target untouched", async () => {
  await syncTargetReactState(REMOTE_POST);
  const obj = await cached();
  expect(obj.reactCount).toBe(12);
  expect(obj.reactPreview).toBe("❤️");
});

test("a removal never goes below zero and empties preview/summary", async () => {
  await FeedItems.updateOne({ id: REMOTE_POST }, { $set: { "object.reactCount": 0 } });
  await syncTargetReactState(REMOTE_POST, { delta: -1 });
  const obj = await cached();
  expect(obj.reactCount).toBe(0);
  expect(obj.reactPreview).toBeNull();
  expect(obj.reactSummary).toBeNull();
});

test("local targets still recount from the collection", async () => {
  const localId = `post:0000000000000000000000c2@${domain}`;
  await FeedItems.create({
    id: localId, actorId: bob, objectType: "Post", type: "Note", origin: "local",
    originDomain: domain, to: "public", publishedAt: new Date(),
    object: { id: localId, type: "Note", actorId: bob, reactCount: 99 },
  });
  await React.create({ id: `react:0000000000000000000000c3@${domain}`, type: "React", actorId: bob, target: localId, emoji: "\u{1F44D}", name: "t" });
  await syncTargetReactState(localId, { delta: 1, emoji: "\u{1F44D}" });
  expect((await FeedItems.findOne({ id: localId }).lean()).object.reactCount).toBe(1);
});
