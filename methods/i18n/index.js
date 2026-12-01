// Server-side phrasebook: push text, emails and staff notices in the
// recipient's language.
//
// The catalog is the SAME one the web and mobile apps use
// (@kowloon/client, src/locales/<lang>/<area>.json). The server doesn't
// depend on the client package; it reads the JSON files from the first of:
//   1. $KOWLOON_LOCALES_DIR
//   2. <server>/locales           -- production image (Dockerfile.prod copies
//                                    kowloon-client/src/locales here)
//   3. <server>/../client/src/locales -- a dev checkout with the repos side by side
//
// Only languages listed in locales/languages.json "enabled" are used; a
// recipient whose language isn't enabled gets English.
//
// t(lang, "notif.text.reply", { name }) mirrors i18next for what the catalog
// uses: {{var}} and {{count, number}}, plural suffixes picked by
// Intl.PluralRules, and $t(key) nesting (after interpolation).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_LANGUAGE = "en";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function findLocalesDir() {
  const candidates = [
    process.env.KOWLOON_LOCALES_DIR,
    join(serverRoot, "locales"),
    join(serverRoot, "..", "client", "src", "locales"),
  ].filter(Boolean);
  return candidates.find((d) => existsSync(join(d, "en"))) || null;
}

let _state = null;

function readCatalog(dir) {
  const catalog = {};
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    catalog[f.replace(/\.json$/, "")] = JSON.parse(readFileSync(join(dir, f), "utf8"));
  }
  return catalog;
}

function load() {
  if (_state) return _state;
  const dir = findLocalesDir();
  const catalogs = {};
  let enabled = [DEFAULT_LANGUAGE];
  if (!dir) {
    console.error(
      "[i18n] Phrasebook not found (set KOWLOON_LOCALES_DIR, or copy @kowloon/client src/locales to server/locales). Server-sent text will show phrase keys."
    );
  } else {
    try {
      const meta = JSON.parse(readFileSync(join(dir, "languages.json"), "utf8"));
      if (Array.isArray(meta?.enabled) && meta.enabled.length) enabled = meta.enabled;
    } catch {
      // no languages.json: English only
    }
    for (const lang of new Set([DEFAULT_LANGUAGE, ...enabled])) {
      const d = join(dir, lang);
      if (existsSync(d)) catalogs[lang] = readCatalog(d);
    }
  }
  enabled = enabled.filter((l) => catalogs[l]);
  if (!enabled.includes(DEFAULT_LANGUAGE)) enabled.unshift(DEFAULT_LANGUAGE);
  _state = { dir, catalogs, enabled };
  return _state;
}

// For tests.
export function _reset() {
  _state = null;
}

export function enabledLanguages() {
  return [...load().enabled];
}

// The first candidate that names an enabled language ("es-MX" -> "es"),
// else English. Candidates: prefs.lang values, Accept-Language headers.
export function resolveLanguage(...candidates) {
  const { enabled } = load();
  for (const c of candidates) {
    if (!c) continue;
    for (const part of String(c).split(",")) {
      const code = part.split(";")[0].trim().toLowerCase();
      if (!code || code === "*") continue;
      if (enabled.includes(code)) return code;
      const base = code.split("-")[0];
      if (enabled.includes(base)) return base;
    }
  }
  return DEFAULT_LANGUAGE;
}

// The language to write to a user in: their prefs.lang, then (for requests
// they make themselves) the browser's Accept-Language.
export function languageFor(user, req) {
  return resolveLanguage(user?.prefs?.lang, req?.headers?.["accept-language"]);
}

function lookup(catalog, key) {
  let v = catalog;
  for (const part of key.split(".")) {
    if (v == null || typeof v !== "object") return undefined;
    v = v[part];
  }
  return typeof v === "string" ? v : undefined;
}

function find(lang, key, count) {
  const catalog = load().catalogs[lang];
  if (!catalog) return undefined;
  if (typeof count === "number") {
    let cat;
    try {
      cat = new Intl.PluralRules(lang).select(count);
    } catch {
      cat = "other";
    }
    const plural = lookup(catalog, `${key}_${cat}`);
    if (plural !== undefined) return plural;
  }
  return lookup(catalog, key);
}

function interpolate(lang, str, vars) {
  return str.replace(/\{\{\s*([^,}]+?)\s*(?:,\s*([^}]+?)\s*)?\}\}/g, (m, name, format) => {
    const v = vars?.[name];
    if (v === undefined || v === null) return "";
    if (format === "number" && typeof v === "number") {
      try {
        return new Intl.NumberFormat(lang).format(v);
      } catch {
        return String(v);
      }
    }
    return String(v);
  });
}

/**
 * Translate a phrasebook key.
 * @param {string} lang - "en", "es", ... (anything not enabled falls back to English)
 * @param {string} key - "area.path.key"
 * @param {Object} [vars] - interpolation values; `count` picks the plural form
 * @returns {string} the phrase; the key itself if it isn't in the catalog
 */
export function t(lang, key, vars = {}) {
  const { enabled } = load();
  const l = enabled.includes(lang) ? lang : DEFAULT_LANGUAGE;
  let used = l;
  let raw = find(l, key, vars?.count);
  if (raw === undefined && l !== DEFAULT_LANGUAGE) {
    used = DEFAULT_LANGUAGE;
    raw = find(DEFAULT_LANGUAGE, key, vars?.count);
  }
  if (raw === undefined) return key;
  const out = interpolate(used, raw, vars);
  // $t(other.key) nesting, resolved after interpolation like i18next. A
  // missing nested key falls back to its last segment (so an unknown
  // object type still reads as the type name rather than a key path).
  return out.replace(/\$t\(([^)]*)\)/g, (m, inner) => {
    const k = inner.trim();
    const v = t(used, k, vars);
    return v === k ? k.split(".").pop() : v;
  });
}

// Phrase text without inline markup tags (<actor>Name</actor> -> Name), for
// push notifications and the stored plain-text summary.
export function plain(text) {
  return String(text).replace(/<\/?[A-Za-z0-9]+\s*\/?>/g, "");
}

export function isRtl(lang) {
  return ["ar", "he", "fa", "ur", "ps", "sd", "ug", "yi", "dv", "ckb"].includes(
    String(lang || "").toLowerCase().split("-")[0]
  );
}
