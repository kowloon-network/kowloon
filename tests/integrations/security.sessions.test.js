// SECURITY regressions (2026-11-29 audit): sessions and grants end when
// they should, and a server can't lose its last admin.

import { TestClient } from "../helpers/client.js";

let User, Settings, Circle, OAuthRefreshToken;
let generateToken, issueRefreshToken, consumeRefreshToken, deleteAccountCascade;

const client = (token) => {
  const c = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  if (token) c.setToken(token);
  return c;
};

beforeAll(async () => {
  ({ User, Settings, Circle, OAuthRefreshToken } = await import("#schema"));
  ({ default: generateToken } = await import("#methods/generate/token.js"));
  ({ issueRefreshToken, consumeRefreshToken } = await import("#methods/oauth/tokens.js"));
  ({ default: deleteAccountCascade } = await import("#methods/users/deleteAccountCascade.js"));
});

test("an old account's token does not work on a new account with the same username", async () => {
  await User.create({ username: "recycled", password: "password-one", email: "r1@example.com", emailVerified: true });
  const oldToken = await generateToken("@recycled@kwln.org");
  expect((await client(oldToken).request("/auth/me")).status).not.toBe(401);

  await User.deleteOne({ id: "@recycled@kwln.org" });
  // Tokens carry second-resolution iat; make sure the new account is newer.
  await new Promise((r) => setTimeout(r, 1100));
  await User.create({ username: "recycled", password: "password-two", email: "r2@example.com", emailVerified: true });

  const { status } = await client(oldToken).request("/auth/me");
  expect(status).toBe(401);
  const freshToken = await generateToken("@recycled@kwln.org");
  expect((await client(freshToken).request("/auth/me")).status).not.toBe(401);
});

test("sign out everywhere also ends cross-server grants", async () => {
  await User.create({ username: "granter", password: "password-one", email: "g@example.com", emailVerified: true });
  const raw = await issueRefreshToken({ userId: "@granter@kwln.org", clientDomain: "other.example" });
  const token = await generateToken("@granter@kwln.org");
  const res = await client(token).request("/auth/sign-out-everywhere", { method: "POST" });
  expect(res.status).toBe(200);
  expect(await consumeRefreshToken({ rawToken: raw, clientDomain: "other.example" })).toBeNull();
});

test("the server's only admin can't delete their account", async () => {
  const setting = await Settings.findOne({ name: "adminCircle" }).lean();
  await User.create({ username: "soleadmin", password: "password-one", email: "sa@example.com", emailVerified: true });
  // Make soleadmin the ONLY admin for this test.
  const before = await Circle.findOne({ id: setting.value }).lean();
  await Circle.updateOne({ id: setting.value }, { $set: { members: [{ id: "@soleadmin@kwln.org", name: "Sole" }] } });
  try {
    const result = await deleteAccountCascade("@soleadmin@kwln.org");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/only admin/);
    expect(await User.countDocuments({ id: "@soleadmin@kwln.org" })).toBe(1);
  } finally {
    await Circle.updateOne({ id: setting.value }, { $set: { members: before.members || [] } });
  }
});
