// 2026-11-29 audit, low-severity fixes.

let User, Circle, Unblock, getFederationTargets;

beforeAll(async () => {
  ({ User, Circle } = await import("#schema"));
  ({ default: Unblock } = await import("#ActivityParser/handlers/Unblock/index.js"));
  ({ default: getFederationTargets } = await import("#ActivityParser/handlers/utils/getFederationTargets.js"));
  await User.create({ username: "lowuser", password: "lowuserpass", email: "lu@example.com", emailVerified: true });
});

test("unblocking someone who wasn't blocked doesn't push the count negative", async () => {
  const me = await User.findOne({ id: "@lowuser@kwln.org" }).lean();
  await Unblock({ type: "Unblock", actorId: me.id, target: "@nobody@far.example" });
  await Unblock({ type: "Unblock", actorId: me.id, target: "@nobody@far.example" });
  const c = await Circle.findOne({ id: me.circles.blocked }).lean();
  expect(c.memberCount).toBeGreaterThanOrEqual(0);
});

test("'only me' posts and IP addresses are never federation targets", async () => {
  expect((await getFederationTargets({ to: "@lowuser@kwln.org" })).shouldFederate).toBe(false);
  expect((await getFederationTargets({ to: "@10.0.0.5" })).shouldFederate).toBe(false);
  expect((await getFederationTargets({ to: "@localhost" })).shouldFederate).toBe(false);
  expect((await getFederationTargets({ to: "@kwln.city" })).domains).toEqual(["kwln.city"]);
});
