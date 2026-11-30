// 2026-11-29 audit: an email verification link verifies; it doesn't log in.
import { TestClient } from "../helpers/client.js";
let User;
beforeAll(async () => {
  ({ User } = await import("#schema"));
  await User.create({ username: "verifyme", password: "verifymepass", email: "vm@example.com", emailVerified: false });
  await User.updateOne({ id: "@verifyme@kwln.org" }, { $set: { emailVerificationToken: "tok-123", emailVerificationExpires: new Date(Date.now() + 864e5) } });
});
test("the link verifies the address but hands out no session", async () => {
  const c = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  const { status, json } = await c.request("/auth/verify-email?token=tok-123");
  expect(status).toBe(200);
  expect(json.token).toBeUndefined();
  expect((await User.findOne({ id: "@verifyme@kwln.org" }).lean()).emailVerified).toBe(true);
});
