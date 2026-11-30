// 2026-11-30: notifications carry a phrasebook key + variables so the apps
// can show them in the reader's language; `summary` stays as the English
// fallback (older apps, push text).

let User, Notification, createNotification, notifyAuthorOfWarning;
const A = "@phrasea@kwln.org";
const B = "@phraseb@kwln.org";

beforeAll(async () => {
  ({ User, Notification } = await import("#schema"));
  ({ default: createNotification } = await import("#methods/notifications/create.js"));
  ({ notifyAuthorOfWarning } = await import("#methods/moderation/contentWarning.js"));
  await User.create({ username: "phrasea", password: "phraseapass", email: "pa@example.com", emailVerified: true });
  await User.create({ username: "phraseb", password: "phrasebpass", email: "pb@example.com", emailVerified: true });
  await User.updateOne({ id: A }, { $set: { "profile.name": "Miles Ahead" } });
});

test("a generated notification has a key, the actor's name, and the English summary", async () => {
  const n = await createNotification({ type: "reply", recipientId: B, actorId: A, objectId: "post:abc@kwln.org", objectType: "Post" });
  expect(n.key).toBe("notif.text.reply");
  expect(n.vars).toEqual({ name: "Miles Ahead" });
  expect(n.summary).toBe("Miles Ahead replied to your post");
});

test("a custom summary passes its key and variables through", async () => {
  const n = await createNotification({
    type: "new_post", recipientId: B, actorId: A, objectId: "group:g1@kwln.org", objectType: "Group",
    summary: 'There are new posts in "Jazz"', key: "notif.text.groupNew", vars: { group: "Jazz" },
  });
  expect(n.key).toBe("notif.text.groupNew");
  expect(n.vars).toEqual({ group: "Jazz", name: "Miles Ahead" });
});

test("a custom summary without a key stays English-only", async () => {
  const n = await createNotification({ type: "moderation", recipientId: B, actorId: A, summary: "Something specific" });
  expect(n.key).toBeUndefined();
  expect(n.summary).toBe("Something specific");
});

test("content-warning notices carry the category keys", async () => {
  await notifyAuthorOfWarning({
    result: { actorId: B, objectType: "Post", contentWarning: { categories: ["spoilers"], note: "S2" } },
    staffId: A, targetId: "post:cw1@kwln.org", href: "https://kwln.org/posts/cw1",
  });
  const n = await Notification.findOne({ recipientId: B, objectId: "post:cw1@kwln.org" }).lean();
  expect(n.key).toBe("notif.text.cwAdded");
  expect(n.vars).toMatchObject({ what: "post", categories: ["spoilers"], note: "S2" });
});
