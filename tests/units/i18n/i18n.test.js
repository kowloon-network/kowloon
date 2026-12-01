// Server-side phrasebook (methods/i18n): push text, notification summaries
// and emails come from @kowloon/client's locales in the recipient's language.
// English output must stay exactly what the server wrote before the move.
//
// Needs the client checkout next to the server (../client) or
// KOWLOON_LOCALES_DIR, like the server itself.

import { mkdtempSync, writeFileSync, symlinkSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { t, plain, resolveLanguage, languageFor, enabledLanguages, _reset } from "../../../methods/i18n/index.js";
import { pushText } from "../../../methods/notifications/create.js";
import {
  inviteEmail,
  verificationEmail,
  passwordResetEmail,
  exportReadyEmail,
  backupReadyEmail,
  backupFailedEmail,
} from "../../../methods/email/templates.js";

const en = (key, vars) => plain(t("en", key, vars));

describe("English (what the server always wrote)", () => {
  beforeAll(() => _reset());

  test("notification summaries match the old hard-coded English", () => {
    const cases = [
      ["notif.text.reply", { name: "Bob" }, "Bob replied to your post"],
      ["notif.text.react", { name: "Bob" }, "Bob reacted to your post"],
      ["notif.text.new_post", { name: "Bob" }, "Bob posted"],
      ["notif.text.join_request", { name: "Bob" }, "Bob requested to join your group"],
      ["notif.text.join_approved", { name: "Bob" }, "Your request to join the group was approved"],
      ["notif.text.other", { name: "Bob" }, "Bob performed an action"],
      ["notif.text.mention", { name: "Bob" }, "Bob mentioned you"],
      ["notif.text.feedsNew", { name: "Bob" }, "Your feeds have new posts"],
      ["notif.text.groupNew", { group: "Knitters" }, 'There are new posts in "Knitters"'],
      ["notif.text.reportNoAction", {}, "Thanks for the report — after review, no action was taken."],
      ["notif.text.reportRemoved", {}, "Thanks for the report — the item you flagged was removed."],
      ["notif.text.reportBlocked", {}, "Thanks for the report — the user was blocked."],
      ["notif.text.reportWarned", {}, "Thanks for the report -- a moderator added a content warning to it."],
      ["notif.text.contentRemoved", { what: "post" }, "Your post was removed by a moderator."],
      ["notif.text.contentRemovedReason", { what: "reply", reason: "Spam" }, "Your reply was removed by a moderator (reason: Spam)."],
      ["notif.text.newReport", { reason: "Spam", what: "user" }, "New report: Spam -- user"],
      ["notif.text.cwAdded", { what: "post", warning: "Spoilers" }, "A moderator added a content warning to your post (Spoilers)."],
      ["notif.text.cwSensitive", { what: "reply" }, "A moderator marked the photos in your reply as sensitive."],
      ["notif.text.cwRemoved", { what: "post" }, "A moderator removed the content warning from your post."],
      ["notif.text.staffDefederated", { who: "Ann", domain: "bad.example" }, "Ann (moderator) defederated bad.example."],
      ["notif.text.staffDefederatedReason", { who: "Ann", domain: "bad.example", reason: "spam" }, "Ann (moderator) defederated bad.example. Reason: spam"],
      ["notif.text.staffRefederated", { who: "Ann", domain: "x.example" }, "Ann (moderator) moved x.example from Defederated to Blocked, so it's federating again."],
      ["notif.text.staffLifted", { who: "Ann", domain: "x.example" }, "Ann (moderator) lifted the defederation of x.example."],
    ];
    for (const [key, vars, want] of cases) expect([key, en(key, vars)]).toEqual([key, want]);
  });

  test("an unknown nested object type reads as the type name", () => {
    expect(en("notif.text.contentRemoved", { what: "widget" })).toBe("Your widget was removed by a moderator.");
  });

  test("push text for English is the summary itself", () => {
    expect(pushText({ key: "notif.text.reply", vars: { name: "Bob" }, summary: "S", lang: "en" })).toBe("S");
  });

  test("emails", () => {
    const invite = inviteEmail({ inviteUrl: "https://k/i", email: "a@b.c" });
    expect(invite.subject).toBe("You're invited to Kowloon");
    expect(invite.html).toContain("<html>\n");
    expect(invite.html).toContain(
      "<p>You've been invited to join <strong>Kowloon</strong>, a federated social network.</p>"
    );
    expect(invite.html).toContain(
      "<p>Click the button below to create your account. This invite is for <code>a@b.c</code> only.</p>"
    );
    expect(invite.html).toContain(
      "This email was sent by Kowloon (localhost). If you didn't expect it, you can ignore it."
    );
    expect(verificationEmail({ verifyUrl: "v" }).subject).toBe("Verify your email address for Kowloon");
    expect(passwordResetEmail({ resetUrl: "r" }).html).toContain(
      '<p><a class="btn" href="r">Reset Password</a></p>'
    );
    expect(exportReadyEmail({ pageUrl: "p" }).html).toContain("It stays there for 7 days, then it's deleted.");
    expect(backupReadyEmail({ pageUrl: "p", kind: "database", size: "3 MB" }).html).toContain(
      "<p>Your <strong>Kowloon</strong> database backup is ready (3 MB).</p>"
    );
    expect(backupReadyEmail({ pageUrl: "p" }).html).toContain(
      "<p>Your <strong>Kowloon</strong> full backup (database and uploaded files) is ready.</p>"
    );
    const failed = backupFailedEmail({ pageUrl: "p", scheduled: true, kind: "database", error: "<x>" });
    expect(failed.subject).toBe("Kowloon backup failed");
    expect(failed.html).toContain("<p>A scheduled database backup of <strong>Kowloon</strong> failed.</p>");
    expect(failed.html).toContain("<code>&lt;x&gt;</code>");
  });

  test("languages that aren't enabled fall back to English", () => {
    expect(enabledLanguages()).toEqual(["en"]);
    expect(resolveLanguage("es-MX", "ar")).toBe("en");
    expect(languageFor({ prefs: { lang: "" } }, { headers: { "accept-language": "es" } })).toBe("en");
    expect(t("es", "notif.text.posted_missing")).toBe("notif.text.posted_missing");
    expect(t("xx", "email.invite.button")).toBe("Accept Invitation");
  });
});

describe("with Spanish and Arabic switched on", () => {
  const real = process.env.KOWLOON_LOCALES_DIR;
  let dir;

  beforeAll(() => {
    // The real catalog, with a languages.json that enables the drafts.
    const src =
      real ||
      join(new URL("../../../", import.meta.url).pathname, "..", "client", "src", "locales");
    dir = mkdtempSync(join(tmpdir(), "kowloon-i18n-"));
    for (const l of ["en", "es", "ar"]) symlinkSync(join(src, l), join(dir, l));
    const meta = JSON.parse(readFileSync(join(src, "languages.json"), "utf8"));
    writeFileSync(join(dir, "languages.json"), JSON.stringify({ ...meta, enabled: ["en", "es", "ar"] }));
    process.env.KOWLOON_LOCALES_DIR = dir;
    _reset();
  });

  afterAll(() => {
    if (real === undefined) delete process.env.KOWLOON_LOCALES_DIR;
    else process.env.KOWLOON_LOCALES_DIR = real;
    _reset();
  });

  test("picks the recipient's language", () => {
    expect(enabledLanguages()).toEqual(["en", "es", "ar"]);
    expect(resolveLanguage("es-MX")).toBe("es");
    expect(languageFor({ prefs: { lang: "" } }, { headers: { "accept-language": "ar-EG,ar;q=0.9,en;q=0.5" } })).toBe("ar");
    expect(languageFor({ prefs: { lang: "es" } }, { headers: { "accept-language": "ar" } })).toBe("es");
    expect(languageFor({ prefs: { lang: "fr" } })).toBe("en");
  });

  test("push text in Spanish and Arabic", () => {
    const es = pushText({ key: "notif.text.reply", vars: { name: "Bob" }, summary: "Bob replied to your post", lang: "es" });
    expect(es).toContain("Bob");
    expect(es).not.toMatch(/[<>]/);
    expect(es).not.toBe("Bob replied to your post");
    const ar = pushText({
      key: "notif.text.cwAdded",
      vars: { what: "post", warning: "Spoilers", categories: ["spoilers"], note: "" },
      summary: "x",
      lang: "ar",
    });
    expect(ar).toMatch(/[؀-ۿ]/);
    expect(ar).not.toContain("Spoilers");
    expect(ar).not.toContain("$t(");
  });

  test("Arabic email is right to left and uses Arabic plural forms", () => {
    const mail = exportReadyEmail({ pageUrl: "p", days: 7, lang: "ar" });
    expect(mail.html).toContain('<html lang="ar" dir="rtl">');
    expect(mail.html).not.toContain("{{");
    expect(t("ar", "email.exportReady.body", { count: 7 })).toBe(
      JSON.parse(readFileSync(join(dir, "ar", "email.json"), "utf8")).exportReady.body_few.replace("{{count}}", "7")
    );
    const es = passwordResetEmail({ resetUrl: "r", lang: "es" });
    expect(es.html).toContain('<html lang="es">');
    expect(es.subject).not.toBe("Reset your Kowloon password");
  });
});
