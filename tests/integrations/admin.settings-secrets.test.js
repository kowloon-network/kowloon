// 2026-11-29 audit: admin settings never return secrets, and the media
// processor secret can be set.

import { TestClient } from "../helpers/client.js";

let Settings, Circle, admin;

beforeAll(async () => {
  ({ Settings, Circle } = await import("#schema"));
  const setting = await Settings.findOne({ name: "adminCircle" }).lean();
  await Circle.updateOne({ id: setting.value }, { $addToSet: { members: { id: "@admin@kwln.org", name: "Admin" } } });
  admin = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  await admin.login("admin", "adminpass");
  await Settings.updateOne({ name: "emailServer" }, { $set: { value: { host: "smtp.example.com", user: "u", password: "s3cret-smtp" } } }, { upsert: true });
});

test("the email password is never returned", async () => {
  const { json } = await admin.request("/admin/settings");
  const email = json.settings.find((s) => s.name === "emailServer");
  expect(JSON.stringify(email)).not.toContain("s3cret-smtp");
});

test("saving the email settings without retyping the password keeps it", async () => {
  await admin.request("/admin/settings/emailServer", { method: "PATCH", body: { value: { host: "smtp2.example.com", user: "u", password: "[redacted]" } } });
  const doc = await Settings.findOne({ name: "emailServer" }).lean();
  expect(doc.value.password).toBe("s3cret-smtp");
  expect(doc.value.host).toBe("smtp2.example.com");
});

test("the media processor secret can be set but isn't returned", async () => {
  const res = await admin.request("/admin/settings/mediaProcessorSecret", { method: "PATCH", body: { value: "proc-secret-123" } });
  expect(res.status).toBe(200);
  expect(JSON.stringify(res.json)).not.toContain("proc-secret-123");
  const { json } = await admin.request("/admin/settings");
  expect(JSON.stringify(json)).not.toContain("proc-secret-123");
});
