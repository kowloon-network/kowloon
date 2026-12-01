// Push text in each device's language (methods/push/send.js).
//
// prefs.lang wins when it names an enabled language; for "" (Automatic) the
// device's own language (PushToken.lang, sent by the app on register) is used
// when enabled; otherwise English. One user's devices can differ, so tokens
// are grouped by language and the text rendered once per language.
//
// Unit tests have no database: PushToken / User are stand-ins and fetch is
// stubbed. Spanish + Arabic are switched on through a temporary
// languages.json, like tests/units/i18n/i18n.test.js.

import { jest } from "@jest/globals";
import { mkdtempSync, writeFileSync, symlinkSync, readFileSync, existsSync } from "fs";
import { join, resolve, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";

let TOKENS = [];
let USERS = {};
const deleted = [];

const realSchema = await import("#schema/index.js");
jest.unstable_mockModule("#schema", () => ({
  ...realSchema,
  PushToken: {
    find: ({ userId }) => ({
      select: () => ({ lean: async () => TOKENS.filter((t) => t.userId === userId) }),
    }),
    deleteMany: async ({ token }) => {
      deleted.push(...token.$in);
    },
  },
  User: {
    findOne: ({ id }) => ({ select: () => ({ lean: async () => USERS[id] || null }) }),
  },
}));

const { default: sendPush, cleanLanguageTag, pushLanguage, planPushMessages } = await import(
  "#methods/push/send.js"
);
const { pushText } = await import("#methods/notifications/create.js");
const { t, plain, _reset } = await import("#methods/i18n/index.js");

const here = dirname(fileURLToPath(import.meta.url));
const realDir =
  process.env.KOWLOON_LOCALES_DIR || resolve(here, "..", "..", "..", "..", "client", "src", "locales");

const real = process.env.KOWLOON_LOCALES_DIR;
beforeAll(() => {
  if (!existsSync(join(realDir, "es"))) throw new Error(`no Spanish catalog under ${realDir}`);
  const dir = mkdtempSync(join(tmpdir(), "kowloon-push-i18n-"));
  for (const l of ["en", "es", "ar"]) symlinkSync(join(realDir, l), join(dir, l));
  const meta = JSON.parse(readFileSync(join(realDir, "languages.json"), "utf8"));
  writeFileSync(join(dir, "languages.json"), JSON.stringify({ ...meta, enabled: ["en", "es", "ar"] }));
  process.env.KOWLOON_LOCALES_DIR = dir;
  _reset();
});
afterAll(() => {
  if (real === undefined) delete process.env.KOWLOON_LOCALES_DIR;
  else process.env.KOWLOON_LOCALES_DIR = real;
  _reset();
});

const vars = { name: "Bob" };
const key = "notif.text.reply";
const localize = (lang) => ({ title: "Bob", body: pushText({ key, vars, summary: plain(t("en", key, vars)), lang }) });
const EN = plain(t("en", key, vars));
const ES = () => plain(t("es", key, vars));
const AR = () => plain(t("ar", key, vars));

describe("cleanLanguageTag (what /push/register stores)", () => {
  test("accepts BCP 47 tags, lower-cased", () => {
    expect(cleanLanguageTag("es-MX")).toBe("es-mx");
    expect(cleanLanguageTag("zh_Hant_TW")).toBe("zh-hant-tw");
    expect(cleanLanguageTag(" ar ")).toBe("ar");
  });
  test("rejects junk (and missing, so older apps leave the stored value alone)", () => {
    for (const v of [undefined, null, 42, "", "e", "english!", "<script>", "x".repeat(40)]) {
      expect(cleanLanguageTag(v)).toBeNull();
    }
  });
});

describe("pushLanguage", () => {
  test("prefs.lang wins when enabled", () => {
    expect(pushLanguage("ar", "es-MX")).toBe("ar");
  });
  test("Automatic uses the device language when enabled", () => {
    expect(pushLanguage("", "es-MX")).toBe("es");
    expect(pushLanguage(undefined, "ar")).toBe("ar");
  });
  test("a device language that isn't enabled falls back to English", () => {
    expect(pushLanguage("", "fr-FR")).toBe("en");
    expect(pushLanguage("", "")).toBe("en");
    expect(pushLanguage("", undefined)).toBe("en");
  });
  test("a prefs.lang that isn't enabled falls through to the device (as the app does)", () => {
    expect(pushLanguage("fr", "es")).toBe("es");
  });
});

describe("planPushMessages", () => {
  test("groups by language and renders once per language", () => {
    const calls = [];
    const rows = [
      { token: "a", provider: "expo", lang: "es-es" },
      { token: "b", provider: "expo", lang: "en-gb" },
      { token: "c", provider: "expo", lang: "es-mx" },
      { token: "d", provider: "native", lang: "" },
      { token: "e", provider: "expo", lang: "fr" },
    ];
    const plan = planPushMessages(rows, {
      title: "Bob",
      body: EN,
      localize: (lang) => {
        calls.push(lang);
        return localize(lang);
      },
    });
    expect(calls.sort()).toEqual(["en", "es"]);
    const byTo = Object.fromEntries(plan.expo.map((m) => [m.to, m]));
    expect(byTo.a.body).toBe(ES());
    expect(byTo.c.body).toBe(ES());
    expect(byTo.b.body).toBe(EN);
    expect(byTo.e.body).toBe(EN);
    expect(plan.native).toEqual([{ to: "d", lang: "en", title: "Bob", body: EN }]);
    expect(ES()).not.toBe(EN); // the Spanish draft really is Spanish
  });

  test("without localize every device gets the given text", () => {
    const plan = planPushMessages([{ token: "a", provider: "expo", lang: "es" }], { title: "T", body: "B" });
    expect(plan.expo).toEqual([{ to: "a", lang: "es", title: "T", body: "B" }]);
  });
});

describe("sendPush", () => {
  let sent;
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    sent = [];
    deleted.length = 0;
    globalThis.fetch = async (url, opts) => {
      const msgs = JSON.parse(opts.body);
      sent.push(...msgs);
      return {
        json: async () => ({
          data: msgs.map((m) =>
            m.to === "dead" ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok" }
          ),
        }),
      };
    };
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("Automatic: each device in its own language", async () => {
    TOKENS = [
      { userId: "@ana@kwln.org", token: "phone-es", provider: "expo", lang: "es-mx" },
      { userId: "@ana@kwln.org", token: "tablet-ar", provider: "expo", lang: "ar-eg" },
      { userId: "@ana@kwln.org", token: "old-app", provider: "expo", lang: "" },
      { userId: "@ana@kwln.org", token: "dead", provider: "expo", lang: "es" },
    ];
    await sendPush("@ana@kwln.org", { title: "Bob", body: EN, localize, lang: "", data: { x: 1 } });
    const byTo = Object.fromEntries(sent.map((m) => [m.to, m]));
    expect(byTo["phone-es"].body).toBe(ES());
    expect(byTo["tablet-ar"].body).toBe(AR());
    expect(byTo["old-app"].body).toBe(EN);
    expect(byTo["phone-es"].data).toEqual({ x: 1 });
    expect(deleted).toEqual(["dead"]);
  });

  test("prefs.lang overrides the device language", async () => {
    TOKENS = [{ userId: "@ana@kwln.org", token: "phone-es", provider: "expo", lang: "es-mx" }];
    await sendPush("@ana@kwln.org", { title: "Bob", body: EN, localize, lang: "ar" });
    expect(sent.map((m) => m.body)).toEqual([AR()]);
  });

  test("looks prefs.lang up when the caller didn't pass it", async () => {
    TOKENS = [{ userId: "@ana@kwln.org", token: "phone-en", provider: "expo", lang: "en-us" }];
    USERS = { "@ana@kwln.org": { prefs: { lang: "es" } } };
    await sendPush("@ana@kwln.org", { title: "Bob", body: EN, localize });
    expect(sent.map((m) => m.body)).toEqual([ES()]);
  });
});
