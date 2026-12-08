// /methods/utils/init.js
import mongoose from "mongoose";

import defaultSettings from "#config/defaultSettings.js";
import defaultUser from "#config/defaultUser.js";
import { Settings, User, Circle } from "#schema";
import toMember from "#methods/parse/toMember.js";
import { loadSettings } from "#methods/settings/cache.js";

function pickDbUri() {
  return (
    process.env.MONGODB_URI ||
    process.env.MONGO_URL ||
    process.env.DATABASE_URL ||
    process.env.MONGO_URI ||
    null
  );
}

// IMPORTANT: this file no longer creates an Express app or mounts routes.
// It ONLY connects to Mongo and seeds settings/admin.
export default async function init(Kowloon, ctx = {}) {
  // 1) Database (idempotent)
  try {
    if (mongoose.connection.readyState !== 1) {
      const uri = pickDbUri();
      if (!uri)
        throw new Error(
          "Missing DB URI (MONGODB_URI/MONGO_URL/DATABASE_URL/MONGO_URI)."
        );
      console.log("Kowloon: connecting to Mongo…");
      await mongoose.connect(uri, { maxPoolSize: 10 });
      console.log("Kowloon: Mongo connected.");
    } else {
      console.log("Kowloon: Mongo already connected.");
    }
    Kowloon.mongoose = mongoose;
    Kowloon.connection = mongoose.connection;
  } catch (e) {
    console.error("Kowloon DB connect failed:", e);
    process.exit(1);
  }

  // 2) Seed defaults, then load settings into memory
  if (!Kowloon.settings) Kowloon.settings = {};

  const isBadValue = (v) => {
    if (v === null || v === undefined) return true;
    // Only the literal junk strings. "Contains null" also matched real values
    // (an email like nullsec@..., or a key whose base64 happened to spell
    // "null"), resetting them on every boot (2026-11-29 audit).
    // Still catches the junk a first boot without DOMAIN produced, like
    // "https://undefined/users/x" or "@undefined"; never touches PEM keys.
    if (typeof v === "string") {
      const t = v.trim();
      if (t.startsWith("-----BEGIN")) return false;
      if (/^(undefined|null|\[object Object\])$/.test(t)) return true;
      if (/(^|[/@:])(undefined|null)([/.:]|$)/.test(t)) return true;
    }
    return false;
  };

  // Callers pass either the installer's names (domain, siteTitle, ...) or
  // process.env itself (Kowloon.js) -- accept both, or a fresh server's
  // domain/site name/admin email came out empty (2026-12-01).
  const env = ctx || {};
  const settingsCtx = {
    ...env,
    domain: env.domain ?? env.DOMAIN,
    siteTitle: env.siteTitle ?? env.SITE_TITLE,
    adminEmail: env.adminEmail ?? env.ADMIN_EMAIL,
    smtpHost: env.smtpHost ?? env.SMTP_HOST,
    smtpPort: env.smtpPort ?? (env.SMTP_PORT ? Number(env.SMTP_PORT) : undefined),
    smtpUser: env.smtpUser ?? env.SMTP_USER,
    smtpPass: env.smtpPass ?? env.SMTP_PASS,
    // First-boot default only (existing servers keep their stored value).
    // REQUIRE_EMAIL_VERIFICATION=false for a server with no working SMTP.
    requireEmailVerification: env.requireEmailVerification ?? env.REQUIRE_EMAIL_VERIFICATION,
  };
  const defaults = defaultSettings(settingsCtx);
  for (const [name, def] of Object.entries(defaults)) {
    // Support both old flat format ({ name: value }) and new rich format ({ value, summary, ui, … })
    const isRich = def !== null && typeof def === "object" && "value" in def;
    const defValue = isRich ? def.value : def;
    const defMeta = isRich
      ? { summary: def.summary, to: def.to, canEdit: def.canEdit, ui: def.ui }
      : {};

    const exists = await Settings.findOne({ name }).lean();

    // For settings that must be plain strings (PEM keys), also overwrite if stored as non-string
    const mustBeString = ["publicKey", "privateKey"];
    const wrongType = mustBeString.includes(name) && typeof exists?.value !== "string";

    if (!exists) {
      // The app and every worker run this at startup, often at the same
      // moment on a fresh database. Insert-if-missing in one step (plus the
      // unique index on name) so only one of them creates each setting --
      // two "domain" rows, or two different server keys, broke first login.
      try {
        const r = await Settings.updateOne(
          { name },
          { $setOnInsert: { name, value: defValue, ...defMeta } },
          { upsert: true },
        );
        if (r.upsertedCount) console.log("Created setting:", name);
      } catch (e) {
        if (e?.code !== 11000) throw e; // another process created it first
      }
    } else {
      // Always update metadata (ui, summary, to, canEdit) from the latest defaults
      const metaUpdate = {};
      if (defMeta.ui !== undefined) metaUpdate.ui = defMeta.ui;
      if (defMeta.summary !== undefined) metaUpdate.summary = defMeta.summary;
      if (defMeta.to !== undefined) metaUpdate.to = defMeta.to;
      if (defMeta.canEdit !== undefined) metaUpdate.canEdit = defMeta.canEdit;

      // Only update value if it's bad/corrupted
      if ((isBadValue(exists.value) || wrongType) && defValue && !isBadValue(defValue)) {
        metaUpdate.value = defValue;
        console.log("Updated setting value:", name);
      }

      if (Object.keys(metaUpdate).length > 0) {
        await Settings.updateOne({ name }, { $set: metaUpdate });
      }
    }
  }

  const adminCircleSetting = await Settings.findOne({ name: "adminCircle" }).lean();
  const adminCircleExists = adminCircleSetting?.value
    ? await Circle.exists({ id: adminCircleSetting.value })
    : false;

  if (!adminCircleExists) {
    const adminCircle = await Circle.create({
      name: `${ctx.SITE_TITLE || "Kowloon"} Admins`,
      to: "",
      canReact: "",
      canReply: "",
      actorId: `@${process.env.DOMAIN}`,
    });

    const modCircle = await Circle.create({
      name: `${ctx.SITE_TITLE || "Kowloon"} Moderators`,
      to: "",
      canReact: "",
      canReply: "",
      actorId: `@${process.env.DOMAIN}`,
    });

    // Claim the slot only if it still holds what we saw; if another process
    // starting at the same time got there first, drop our pair.
    const claimed = await Settings.updateOne(
      { name: "adminCircle", value: adminCircleSetting?.value ?? null },
      { $set: { value: adminCircle.id } }
    );
    if (claimed.modifiedCount) {
      await Settings.updateOne({ name: "modCircle" }, { $set: { value: modCircle.id } });
    } else {
      await Circle.deleteMany({ id: { $in: [adminCircle.id, modCircle.id] } });
    }
  }

  // Fix profile fields that were seeded with missing/undefined values
  {
    const profileSetting = await Settings.findOne({ name: "profile" }).lean();
    const updates = {};
    if (settingsCtx.domain && profileSetting?.value?.urls?.some((u) => u.includes("undefined"))) {
      updates["value.urls"] = [`https://${settingsCtx.domain}`];
    }
    if (!profileSetting?.value?.name && settingsCtx.siteTitle) {
      updates["value.name"] = settingsCtx.siteTitle;
    }
    // Heal the old seeded default icon path, which pointed at an asset that
    // was never actually shipped in the repo (og:image/twitter:image 404'd
    // on any server that hadn't yet uploaded a custom icon). Only replaces
    // this exact known-bad value — never touches an admin's own choice,
    // even another bare relative path.
    if (profileSetting?.value?.icon === "/images/icons/server.png") {
      updates["value.icon"] = "/logo.png";
    }
    if (Object.keys(updates).length) {
      await Settings.updateOne({ name: "profile" }, { $set: updates });
      console.log("Fixed profile setting:", Object.keys(updates).join(", "));
    }
  }

  // Load all settings into cache for fast access
  await loadSettings(Settings);

  // Also populate Kowloon.settings for backwards compatibility
  const settingsDocs = await Settings.find().lean();
  for (const s of settingsDocs) {
    Kowloon.settings[s.name] = s.value;
  }
  console.log("Kowloon settings loaded and cached");

  // Server block lists (methods/moderation/blocklist.js): make sure the
  // Blocked and Defederated circles exist, carry over any servers blocked
  // through the old per-server records, and drop the retired "blocked"
  // setting (a domain map nothing ever read).
  try {
    const { getListCircle, migrateServerBlocks } = await import("#methods/moderation/blocklist.js");
    await getListCircle("blocked");
    await getListCircle("defederated");
    const moved = await migrateServerBlocks();
    if (moved) console.log(`Block lists: carried over ${moved} blocked/defederated server(s)`);
    await Settings.deleteOne({ name: "blocked" });
  } catch (e) {
    console.error("Block list setup failed:", e.message);
  }

  // Discover rows: a fresh server gets the five canonical sections (one per
  // content type) once, so "Add to Discovery" works out of the box
  // (methods/discovery/ensureDefaultSections.js).
  try {
    const { default: ensureDefaultSections } = await import("#methods/discovery/ensureDefaultSections.js");
    const made = await ensureDefaultSections();
    if (made.length) console.log(`Discover: created ${made.length} default section(s)`);
  } catch (e) {
    console.error("Discover section setup failed:", e.message);
  }

  // prefs.lang "" means Automatic (follow the device). It used to default to
  // "en", which would pin everyone to English once a second language is
  // switched on. While English is the only enabled language nobody can have
  // picked it (the picker is hidden), so every stored "en" is that old
  // default: clear it. Stops by itself once another language is enabled.
  try {
    const { enabledLanguages } = await import("#methods/i18n/index.js");
    if (enabledLanguages().length === 1) {
      const r = await User.updateMany({ "prefs.lang": "en" }, { $set: { "prefs.lang": "" } });
      if (r.modifiedCount) console.log(`prefs.lang: ${r.modifiedCount} account(s) set to Automatic`);
    }
  } catch (e) {
    console.error("prefs.lang reset failed:", e.message);
  }

  // 3) Create the first admin from the installer's credentials -- only on a
  // brand-new server with no accounts at all. Checking for the username
  // alone brought a deleted admin back on the next restart, with the
  // password from .env, and recreated it after restoring a backup.
  if (ctx.adminUsername && ctx.adminPassword) {
    const anyUser = await User.exists({});
    if (!anyUser) {
      const adminUser = defaultUser(ctx);
      const created = await User.create(adminUser);

      await Circle.findOneAndUpdate(
        { id: Kowloon.settings.adminCircle },
        { memberCount: 1, $addToSet: { members: toMember(created) } }
      );
      await Circle.findOneAndUpdate(
        { id: Kowloon.settings.modCircle },
        { memberCount: 1, $addToSet: { members: toMember(created) } }
      );

      console.log(`Created admin user: ${ctx.adminUsername}`);
    }
  }

  return { connection: Kowloon.connection, settings: Kowloon.settings };
}
