// sendPush — deliver a push notification to all of a user's registered devices.
//
// Callers (createNotification) don't care HOW it's delivered. Tokens are routed
// to a backend by their `provider`:
//   - "expo"   → Expo's push service (POST to exp.host).  ← used now
//   - "native" → our push.kowloon.network gateway (raw APNs/FCM).  ← stubbed
//
// Both can run at once during the eventual Expo→gateway migration; nothing here
// changes for callers when we flip a device from one to the other.
//
// Language: each device gets the text in ITS language. The user's prefs.lang
// wins when it names an enabled language; when it is "" (Automatic) the
// device's own language (PushToken.lang, reported by the app) is used if
// enabled; otherwise English. That matches what the app itself shows
// (@kowloon/client chosenLanguage(pref) || device language). A user with an
// English phone and a Spanish one on Automatic gets each in its own language,
// so tokens are grouped by language and the text rendered once per group.

import { PushToken, User } from "#schema";
import { resolveLanguage } from "#methods/i18n/index.js";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_BATCH = 100; // Expo accepts up to 100 messages per request

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// A BCP 47 language tag as the app sent it ("es-MX" -> "es-mx"), or null
// when it isn't one (missing, not a string, junk). Stored as-is and resolved
// against the enabled languages at send time.
export function cleanLanguageTag(value) {
  if (typeof value !== "string") return null;
  const tag = value.trim().replace(/_/g, "-").toLowerCase();
  if (!tag || tag.length > 35) return null;
  return /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/.test(tag) ? tag : null;
}

// The language a device's push is written in: prefs.lang if it's enabled,
// else the device's language if it's enabled, else English.
export function pushLanguage(prefsLang, tokenLang) {
  return resolveLanguage(prefsLang, tokenLang);
}

// Group token rows by provider + language and render the text once per
// language. `payload.localize(lang)` returns { title, body } in that
// language; without it every device gets payload.title/body as given.
// Returns { expo: [msg], native: [msg] }, msg = { to, lang, title, body }.
export function planPushMessages(rows, payload, prefsLang = "") {
  const byLang = new Map();
  for (const r of rows) {
    const lang = pushLanguage(prefsLang, r.lang);
    if (!byLang.has(lang)) byLang.set(lang, []);
    byLang.get(lang).push(r);
  }
  const out = { expo: [], native: [] };
  for (const [lang, group] of byLang) {
    let text = { title: payload.title, body: payload.body };
    if (typeof payload.localize === "function") {
      try {
        text = { ...text, ...payload.localize(lang) };
      } catch (err) {
        console.error(`[push] localize(${lang}) failed:`, err.message);
      }
    }
    for (const r of group) {
      const list = r.provider === "native" ? out.native : out.expo;
      list.push({ to: r.token, lang, title: text.title, body: text.body });
    }
  }
  return out;
}

// Expo backend. Returns the list of tokens Expo reported as permanently dead
// (DeviceNotRegistered) so we can prune them.
async function sendViaExpo(items, data) {
  const dead = [];
  for (const batch of chunk(items, EXPO_BATCH)) {
    const messages = batch.map((m) => ({
      to: m.to,
      title: m.title,
      body: m.body,
      data: data || {},
      sound: "default",
      channelId: "default", // Android notification channel (created client-side)
    }));
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(messages),
      });
      const json = await res.json().catch(() => null);
      const receipts = json?.data || [];
      receipts.forEach((r, i) => {
        if (r?.status === "error" && r?.details?.error === "DeviceNotRegistered") {
          dead.push(batch[i].to);
        }
      });
    } catch (err) {
      console.error("[push] expo send failed:", err.message);
    }
  }
  return dead;
}

// Native backend — the future push.kowloon.network gateway. Stubbed until it
// exists; tokens tagged "native" simply aren't delivered yet.
async function sendViaNative(items /*, data */) {
  if (items.length) {
    console.log(`[push] native gateway not implemented yet — skipped ${items.length} token(s)`);
  }
  return [];
}

/**
 * @param {string} userId
 * @param {Object} payload
 * @param {string} [payload.title] - text used when there's no `localize`
 * @param {string} [payload.body]
 * @param {Function} [payload.localize] - (lang) => { title, body }
 * @param {string} [payload.lang] - the user's prefs.lang ("" = Automatic).
 *   Looked up when omitted and `localize` is given.
 * @param {Object} [payload.data]
 */
export default async function sendPush(userId, payload) {
  try {
    if (!userId || !payload) return;
    const rows = await PushToken.find({ userId }).select("token provider lang").lean();
    if (!rows.length) return;

    let prefsLang = payload.lang;
    if (prefsLang === undefined && typeof payload.localize === "function") {
      const u = await User.findOne({ id: userId }).select("prefs.lang").lean();
      prefsLang = u?.prefs?.lang || "";
    }

    const plan = planPushMessages(rows, payload, prefsLang || "");

    const dead = [];
    if (plan.expo.length) dead.push(...(await sendViaExpo(plan.expo, payload.data)));
    if (plan.native.length) dead.push(...(await sendViaNative(plan.native, payload.data)));

    if (dead.length) {
      await PushToken.deleteMany({ token: { $in: dead } });
    }
  } catch (err) {
    console.error("sendPush failed:", err.message);
  }
}
