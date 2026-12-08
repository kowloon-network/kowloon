// New servers require email confirmation by default (Josh, 2026-12), and
// the installer's own admin must not be locked out by it.

test("requireEmailVerification defaults on for a new server", async () => {
  const { default: defaultSettings } = await import("#config/defaultSettings.js");
  expect(defaultSettings({ domain: "kwln.org" }).requireEmailVerification.value).toBe(true);
});

test("REQUIRE_EMAIL_VERIFICATION=false starts a new server with it off", async () => {
  const { default: defaultSettings } = await import("#config/defaultSettings.js");
  expect(defaultSettings({ requireEmailVerification: "false" }).requireEmailVerification.value).toBe(false);
  expect(defaultSettings({ requireEmailVerification: false }).requireEmailVerification.value).toBe(false);
  expect(defaultSettings({ requireEmailVerification: "true" }).requireEmailVerification.value).toBe(true);
});

test("the installer-created admin is already verified", async () => {
  const { default: defaultUser } = await import("#config/defaultUser.js");
  expect(defaultUser({ adminUsername: "a", adminPassword: "b", domain: "kwln.org" }).emailVerified).toBe(true);
});
