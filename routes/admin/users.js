// routes/admin/users.js
import { isEmailBanned, isUsernameBanned } from "#methods/moderation/blocklist.js";
import crypto from "crypto";
import express from "express";
import route from "../utils/route.js";
import makeCollection from "../utils/makeCollection.js";
import { User } from "#schema";
import { isStaff } from "#methods/auth/staffPolicy.js";
import isServerAdmin from "#methods/auth/isServerAdmin.js";
import deleteAccountCascade from "#methods/users/deleteAccountCascade.js";
import { getSetting } from "#methods/settings/cache.js";
import getSettings from "#methods/settings/get.js";

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const router = express.Router({ mergeParams: true });

function sanitize(doc) {
  const { _id, __v, password, privateKey, publicKeyJwk, signature, ...rest } = doc;
  return rest;
}

router.get(
  "/",
  makeCollection({
    model: User,
    buildQuery: (req, { query }) => {
      const filter = {};
      // Local users only by default -- remote actors cached here through
      // federation (e.g. a local user adding @jzellis@kwln.city to a circle)
      // get their own User doc with originDomain set to the REMOTE domain
      // (see methods/core/getObjectById.js), not this server's. This admin
      // page is for managing accounts that live on THIS server (deactivate,
      // restore, roles -- none of which make sense for a remote account)
      // -- pass ?origin=all to include cached remote actors too.
      if (query.origin !== "all") {
        filter.originDomain = getSetting("domain");
      }
      if (query.active !== undefined) filter.active = query.active !== "false";
      if (query.deleted === "true") {
        filter.deletedAt = { $ne: null };
      } else if (query.deleted !== "include") {
        filter.deletedAt = null;
      }
      // Regex substring match, not $text -- $text is word-tokenised and won't
      // match partial words like "jzell" against "jzellis" (same reasoning as
      // routes/search/index.js's own User search). Matches display name,
      // username, email, and the full "@username@domain" id. `q` is the
      // canonical param; `search` is kept for older clients.
      const raw = typeof query.q === "string" ? query.q : query.search;
      const term = typeof raw === "string" ? raw.trim() : "";
      if (term) {
        const re = new RegExp(escapeRegex(term), "i");
        filter.$or = [
          { "profile.name": re },
          { username: re },
          { email: re },
          { id: re },
        ];
      }
      return filter;
    },
    select: "-password -privateKey -publicKeyJwk -signature",
    sort: { createdAt: -1 },
    sanitize,
    routeOpts: { allowUnauth: false },
  })
);

// GET /admin/users/:id
router.get(
  "/:id",
  route(
    async ({ params, set, setStatus }) => {
      const user = await User.findOne({
        id: decodeURIComponent(params.id),
      })
        .select("-password -privateKey -publicKeyJwk -signature")
        .lean();

      if (!user) {
        setStatus(404);
        set("error", "User not found");
        return;
      }
      set("user", sanitize(user));
    },
    { allowUnauth: false }
  )
);

// POST /admin/users — create an account directly, bypassing registration.
//
// Deliberately skips the gates in routes/register/index.js that exist to
// control *self*-signup: the mandatory invite code, and the username
// petty-limits. An admin creating an account on someone's behalf is the
// explicit override for those.
//
// It does NOT skip the username slug rule — usernames become part of the
// account id (@user@domain) and actor URL, so a non-slug here produces
// malformed ids that break profile edits and federation.
//
// Password: pass one, or omit it and the server generates a strong one and
// returns it exactly once in the response. Generating matters on a server
// with no SMTP configured, where there is otherwise no way to hand someone
// their credentials.
router.post(
  "/",
  route(
    async ({ body, set, setStatus }) => {
      if (!body || typeof body !== "object") {
        setStatus(400);
        set("error", "Invalid JSON body");
        return;
      }

      const settings = await getSettings();
      const domain = settings?.domain;
      if (!domain) {
        setStatus(500);
        set("error", "Missing settings.domain");
        return;
      }

      const username =
        typeof body.username === "string" ? body.username.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim() : "";
      const name = typeof body.name === "string" ? body.name.trim() : "";

      if (!username) {
        setStatus(400);
        set("error", "username is required");
        return;
      }

      // Same rule as registration — see routes/register/index.js.
      if (!/^[a-z0-9_]{2,32}$/.test(username)) {
        setStatus(400);
        set(
          "error",
          "Username must be 2–32 characters using only lowercase letters, numbers, or underscores (no spaces or capitals). Put their full name in the display name instead."
        );
        return;
      }

      let password =
        typeof body.password === "string" && body.password ? body.password : null;
      const generated = !password;
      if (password && password.length < 8) {
        setStatus(400);
        set("error", "Password must be at least 8 characters");
        return;
      }
      if (generated) {
        // 24 chars of base58-ish alphabet: no look-alike glyphs, so it
        // survives being read aloud or copied by hand.
        const alphabet =
          "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        const bytes = crypto.randomBytes(24);
        password = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
      }

      if ((await isUsernameBanned(username)) || (email && (await isEmailBanned(email)))) {
        setStatus(409);
        set("error", "That username or email is on the server's ban list");
        return;
      }

      const expectedId = `@${username}@${domain}`;
      const existing = await User.findOne({
        $or: [{ username }, { id: expectedId }],
      }).lean();
      if (existing) {
        setStatus(409);
        set("error", "User already exists");
        return;
      }

      // User.create (not a raw insert) so the pre-save hook runs: it sets id,
      // actorId, url, server/domain/jwksUrl, generates the RSA keypair, hashes
      // the password, and creates the following/allFollowing/blocked/muted
      // system circles. Skipping it leaves an account that can't federate.
      //
      // emailVerified is forced true: an admin creating the account IS the
      // vouching step, and on a server without SMTP an unverified account
      // could never be verified and so could never log in.
      //
      // acknowledgedRules is intentionally left empty — the person hasn't
      // agreed to anything yet, and recording consent they never gave would
      // be a lie in their own account history.
      const created = await User.create({
        username,
        password,
        ...(email ? { email } : {}),
        ...(name ? { profile: { name } } : {}),
        emailVerified: true,
      });

      setStatus(201);
      set("ok", true);
      set("user", sanitize(created.toObject()));
      // Returned once, never stored in readable form — the pre-save hook has
      // already hashed what's in the database.
      if (generated) set("generatedPassword", password);
    },
    { allowUnauth: false }
  )
);

// DELETE /admin/users/:id — soft-delete (default) or hard-delete (?fullDelete=true)
router.delete(
  "/:id",
  route(
    async ({ req, params, query, user: adminUser, set, setStatus }) => {
      const target = await User.findOne({ id: decodeURIComponent(params.id) });

      if (!target) {
        setStatus(404);
        set("error", "User not found");
        return;
      }

      // Moderators may close (soft-delete) accounts, not erase them, and
      // not an admin's or another moderator's (methods/auth/staffPolicy.js).
      if (req.staffRole === "mod") {
        if (query.fullDelete === "true") {
          setStatus(403);
          set("error", "Only an admin can permanently delete an account");
          return;
        }
        if (await isStaff(target.id)) {
          setStatus(403);
          set("error", "Only an admin can close an admin's or moderator's account");
          return;
        }
      }

      // Permanent delete removes the account AND everything they posted --
      // the same full deletion as a ban, minus the reserved username and
      // banned email. (It used to delete only the User row, leaving their
      // posts, replies, files and circles behind with no owner.)
      if (query.fullDelete === "true") {
        if (target.id === adminUser.id) {
          setStatus(400);
          set("error", "You can't permanently delete your own account from here");
          return;
        }
        if (await isServerAdmin(target.id)) {
          setStatus(403);
          set("error", "Remove their admin rights before deleting their account");
          return;
        }
        const result = await deleteAccountCascade(target.id, { purgeContent: true });
        if (!result?.ok) {
          setStatus(409);
          set("error", result?.error || "Couldn't delete the account");
          return;
        }
        set("ok", true);
        set("hardDeleted", true);
        return;
      }

      if (target.deletedAt) {
        setStatus(409);
        set("error", "User already deleted");
        return;
      }

      target.deletedAt = new Date();
      target.deletedBy = adminUser.id;
      target.active = false;
      await target.save();

      set("ok", true);
      set("user", sanitize(target.toObject()));
    },
    { allowUnauth: false }
  )
);

// POST /admin/users/:id/restore — un-delete
router.post(
  "/:id/restore",
  route(
    async ({ req, params, set, setStatus }) => {
      const target = await User.findOne({ id: decodeURIComponent(params.id) });

      if (!target) {
        setStatus(404);
        set("error", "User not found");
        return;
      }

      // Same rule as closing: moderators can't act on staff accounts
      // (2026-11-29 audit -- a moderator could reopen an admin-closed admin).
      if (req.staffRole === "mod" && (await isStaff(target.id))) {
        setStatus(403);
        set("error", "Only an admin can reopen an admin's or moderator's account");
        return;
      }

      target.deletedAt = null;
      target.active = true;
      // Sessions from before it was closed stay dead.
      target.tokensValidAfter = new Date(Math.floor(Date.now() / 1000) * 1000);
      await target.save();

      set("ok", true);
      set("user", sanitize(target.toObject()));
    },
    { allowUnauth: false }
  )
);

export default router;
