// SECURITY regression (2026-11-29 audit): a remote server's reply to an
// object lookup must never be able to overwrite a LOCAL record or plant
// credentials. getObjectById used to upsert by the reply's own `id`, so a
// hostile server answering a lookup with id "@admin@kwln.org" and a
// password hash replaced the local admin's password.

let User;
let getObjectById;

const fakeFetch = (payload) => async () => ({
  status: 200,
  headers: { get: (h) => (h.toLowerCase() === "content-type" ? "application/json" : null) },
  json: async () => ({ ok: true, item: payload }),
});

beforeAll(async () => {
  ({ User } = await import("#schema"));
  ({ default: getObjectById } = await import("#methods/core/getObjectById.js"));
});

test("a reply naming a different (local) id is refused and changes nothing", async () => {
  const before = await User.findOne({ id: "@admin@kwln.org" }).select("password").lean();
  expect(before?.password).toBeTruthy();

  await expect(
    getObjectById("post:6b0000000000000000000001@evil.example", {
      mode: "remote",
      hydrateRemoteIntoDB: true,
      fetcher: fakeFetch({
        id: "@admin@kwln.org",
        password: "$2b$10$attackerattackerattackerattackerattackerattackerattack",
      }),
    })
  ).rejects.toThrow(/different id/);

  const after = await User.findOne({ id: "@admin@kwln.org" }).select("password").lean();
  expect(after.password).toBe(before.password);
});

test("credential fields in a remote user's profile are not stored", async () => {
  await getObjectById("@mallory@evil.example", {
    mode: "remote",
    hydrateRemoteIntoDB: true,
    fetcher: fakeFetch({
      id: "@mallory@evil.example",
      username: "mallory",
      password: "$2b$10$attackerattackerattackerattackerattackerattackerattack",
      privateKey: "-----BEGIN PRIVATE KEY-----planted",
      email: "victim@example.com",
      profile: { name: "Mallory" },
    }),
  }).catch(() => {});

  const row = await User.findOne({ id: "@mallory@evil.example" })
    .select("+password privateKey email profile")
    .lean();
  if (row) {
    expect(row.password).toBeUndefined();
    expect(row.privateKey).toBeUndefined();
    expect(row.email).toBeUndefined();
  }
});

test("login by id only matches local accounts", async () => {
  const { default: login } = await import("#methods/auth/login.js");
  // A cached remote record, even one somehow carrying a password, can't be
  // logged into here.
  await User.updateOne(
    { id: "@ghost@evil.example" },
    { $set: { id: "@ghost@evil.example", username: "ghost", originDomain: "evil.example", password: "x" } },
    { upsert: true }
  );
  const res = await login({ actorId: "@ghost@evil.example", password: "x" });
  expect(res.error).toBe("Invalid credentials");
});
