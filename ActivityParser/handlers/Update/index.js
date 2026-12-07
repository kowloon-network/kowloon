// /ActivityParser/handlers/Update/index.js

import { isEmailBanned } from "#methods/moderation/blocklist.js";
import normalizeLocation from "#methods/parse/normalizeLocation.js";
import { applyContentWarningFields, CW_CATEGORY_KEYS } from "#methods/contentWarnings.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import {
  Bookmark,
  Circle,
  Group,
  Page,
  Post,
  React as ReactModel,
  Reply,
  User,
  FeedItems,
} from "#schema";
import kowloonId from "#methods/parse/kowloonId.js";
import { canonicalTo } from "#methods/parse/canonicalTo.js";
import isServerAdmin from "#methods/auth/isServerAdmin.js";
import { isServerModerator } from "#methods/auth/staffPolicy.js";
import getFederationTargetsHelper from "../utils/getFederationTargets.js";
import refreshActorCache from "#methods/users/refreshActorCache.js";
import sanitizeHtml from "#methods/utils/sanitize.js";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";
import resolveAttachments from "#methods/files/resolveAttachment.js";
import { getSetting } from "#methods/settings/cache.js";
import { sendEmail } from "#methods/email/index.js";
import { languageFor } from "#methods/i18n/index.js";
import { verificationEmail } from "#methods/email/templates.js";

// Reply (and React) records have empty `to` by design — visibility inherits
// from the parent — so the generic federation helper returns no targets. For
// these we route based on the parent's domain (held in `target`).
function getChildFederationTargets(childObj) {
  const parentId = childObj?.target;
  if (!parentId) return { shouldFederate: false };
  const parsedParent = kowloonId(parentId);
  const { domain: serverDomain } = getServerSettings();
  if (!parsedParent.domain || parsedParent.domain.toLowerCase() === serverDomain?.toLowerCase()) {
    return { shouldFederate: false };
  }
  return { shouldFederate: true, scope: "domain", domains: [parsedParent.domain] };
}

function stripHtmlFromMarkdown(text) {
  if (typeof text !== "string") return text;
  // Match the Create handler: keep <u>/<s> (underline/strikethrough have no
  // Markdown equivalent); everything else is stripped. Full XSS sanitization
  // still runs in safeMarkdown() at render time via ALLOWED_TAGS.
  const stripped = sanitizeHtml(text, {
    allowedTags: ["u", "s"],
    allowedAttributes: {},
  });
  return stripped
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

const MODELS = {
  Bookmark,
  Circle,
  Group,
  Page,
  Post,
  React: ReactModel,
  Reply,
  User,
};

// SECURITY (2026-11-09): `body` (and `summary` for Post/Page) are rendered
// HTML that the schema pre-save hooks generate from `source` through the
// sanitizing markdown pipeline. They used to be patchable directly, and a
// patch without `source` skipped that pipeline entirely -- stored XSS for
// every viewer. They are now server-generated only; edit `source` instead.
// (Bookmark.summary stays: it's the user's own plain-text description.)
// Fields each objectType allows to be patched.
// Anything not in the set is silently stripped before the $set.
const ALLOWED_FIELDS = {
  User:     new Set(["profile", "prefs", "to", "canReply", "canReact", "email", "username"]),
  Post:     new Set(["title", "source", "type", "tags", "to", "canReply", "canReact", "image", "attachments", "href", "target", "location", "event", "contentWarning", "sensitive"]),
  Reply:    new Set(["source", "tags", "attachments", "contentWarning", "sensitive"]),
  Page:     new Set(["title", "source", "slug", "tags", "to", "canReply", "canReact", "image", "attachments", "href", "parentId", "order"]),
  Bookmark: new Set(["title", "summary", "source", "type", "tags", "to", "canReply", "canReact", "href", "target", "parentFolder", "image"]),
  Circle:   new Set(["name", "summary", "icon", "to", "canReply", "canReact"]),
  Group:    new Set(["name", "summary", "icon", "image", "to", "canReply", "canReact", "rsvpPolicy", "location"]),
  React:    new Set(["emoji", "name"]),
};

// Object types that should be synced to FeedItems.
// Bookmarks are excluded — they're personal utility, not feed content.
const FEED_CACHEABLE_TYPES = ["Post", "Reply", "Page", "Group", "Circle"];

/**
 * Strip disallowed fields from patch; return only the allowed subset.
 */
function filterPatch(objectType, patch) {
  const allowed = ALLOWED_FIELDS[objectType];
  if (!allowed) return { ...patch }; // unknown type: pass through (handled by validate)
  return Object.fromEntries(
    Object.entries(patch).filter(([k]) => allowed.has(k))
  );
}

/**
 * Update FeedItems when source object is updated
 */
async function updateFeedItems(updated, objectType, patchFields) {
  try {
    if (!FEED_CACHEABLE_TYPES.includes(objectType)) return;

    const sanitizedObject = { ...updated };
    delete sanitizedObject.to;
    delete sanitizedObject.canReply;
    delete sanitizedObject.canReact;
    delete sanitizedObject.deletedAt;
    delete sanitizedObject.deletedBy;
    delete sanitizedObject.source;
    delete sanitizedObject._id;
    delete sanitizedObject.__v;

    const cacheUpdate = {
      updatedAt: new Date(),
      object: sanitizedObject,
    };

    // Shared by the to/canReply/canReact coarsening below — all three use
    // the same to-shaped vocabulary and the same tier mapping.
    const { domain } = getServerSettings();
    const dom = String(domain || "").toLowerCase();

    if (patchFields.type !== undefined) cacheUpdate.type = updated.type;

    if (patchFields.to !== undefined) {
      // Map the raw `to` to the coarse FeedItems tier, matching the create-time
      // mapping in enqueueFanOut.js#parseAudience. The domain form (@<domain>) is
      // the server tier — missing it here mislabeled edited-to-community posts as
      // "audience", which the community feed excludes, so they vanished (#46).
      const val = String(updated.to || "").toLowerCase().trim();
      cacheUpdate.to =
        val === "@public" || val === "public" ? "public"
        : val === "@server" || val === "server" || (dom && val === `@${dom}`) ? "server"
        : "audience";
    }
    // canReply/canReact use the same to-shaped vocabulary as `to` — coarsen
    // them the identical way (mirrors the `to` block above). Previously
    // defaulted any unrecognized value (i.e. any real circle:/group:-scoped
    // restriction) to "public" instead of "audience" — silently granting
    // public reply/react access to anything meant to be restricted. This
    // coarse cache is a display hint only; actual enforcement reads the raw
    // value (methods/feed/visibility.js authorizeInteraction).
    if (patchFields.canReply !== undefined) {
      const val = String(updated.canReply || "").toLowerCase().trim();
      cacheUpdate.canReply =
        val === "@public" || val === "public" ? "public"
        : val === "@server" || val === "server" || (dom && val === `@${dom}`) ? "server"
        : "audience";
    }
    if (patchFields.canReact !== undefined) {
      const val = String(updated.canReact || "").toLowerCase().trim();
      cacheUpdate.canReact =
        val === "@public" || val === "public" ? "public"
        : val === "@server" || val === "server" || (dom && val === `@${dom}`) ? "server"
        : "audience";
    }

    // Moving a post into or out of a group keeps the group listing in step
    // (the audit found posts moved out of a group stayed listed in it).
    if (patchFields.to !== undefined) {
      const raw = String(updated.to || "").trim();
      cacheUpdate.group = raw.startsWith("group:") ? raw : null;
    }

    await FeedItems.findOneAndUpdate({ id: updated.id }, { $set: cacheUpdate });

    // Audience changed: re-deliver to the NEW audience. Old FanOut rows go
    // (they only drive timelines -- visibility itself is checked live in
    // canView, so a narrowed post is already hidden from the old audience),
    // and fan-out runs again so a widened audience actually receives it.
    if (patchFields.to !== undefined) {
      const { FeedFanOut } = await import("#schema");
      await FeedFanOut.deleteMany({ feedItemId: updated.id });
      const { default: enqueueFeedFanOut } = await import("#methods/feed/enqueueFanOut.js");
      await enqueueFeedFanOut({
        feedItemId: updated.id,
        objectType,
        actorId: updated.actorId,
        audience: {
          to: updated.to,
          canReply: updated.canReply || "public",
          canReact: updated.canReact || "public",
        },
      });
    }
  } catch (err) {
    console.error(`FeedItems update failed for ${updated.id}:`, err.message);
  }
}

/**
 * Type-specific validation for Update activities
 */
export function validate(activity) {
  const errors = [];

  if (!activity?.object || typeof activity.object !== "object") {
    errors.push("Update: missing required field 'object' (patch data)");
  }

  if (!activity?.target || typeof activity.target !== "string") {
    errors.push("Update: missing required field 'target' (object ID)");
  }

  if (activity?.objectType) {
    const Model = MODELS[activity.objectType];
    if (!Model) {
      errors.push(`Update: unsupported objectType "${activity.objectType}"`);
    }
  }

  return {
    valid: errors.length === 0,
    errors: errors.length > 0 ? errors : undefined,
  };
}

export async function getFederationTargets(activity, updated) {
  return getFederationTargetsHelper(activity, updated);
}

export default async function Update(activity) {
  try {
    // 1. Validate shape
    const validation = validate(activity);
    if (!validation.valid) {
      return { activity, error: validation.errors.join("; ") };
    }

    // 2. Resolve model from target ID
    const parsed = kowloonId(activity.target);
    const Model = MODELS[parsed?.type];
    if (!Model) {
      return { activity, error: `Update: unsupported target type "${parsed?.type}"` };
    }

    const query =
      parsed.type === "URL" ? { url: activity.target } : { id: activity.target };

    const current =
      (await Model.findOne(query).lean?.()) ?? (await Model.findOne(query));
    // A deleted object can't be edited back to life (2026-11-29 audit).
    if (current?.deletedAt && parsed.type !== "User") {
      return { activity, error: `Update: target not found: ${activity.target}` };
    }
    if (!current) {
      return { activity, error: `Update: target not found: ${activity.target}` };
    }

    // 3. Authorization
    // For User objects, the "owner" is the user themselves (current.id).
    // For everything else, the "owner" is the actorId field.
    const ownerActorId =
      parsed.type === "User" ? current.id : current.actorId;

    const isOwner = activity.actorId === ownerActorId;
    const isAdmin = await isServerAdmin(activity.actorId);
    // Moderators may edit the server's own (non-System) circles too
    // (methods/auth/staffPolicy.js).
    const serverDomain = String(getServerSettings().domain || "").toLowerCase();
    const isModOnServerCircle =
      parsed.type === "Circle" &&
      current.type !== "System" &&
      String(current.actorId || "").toLowerCase() === `@${serverDomain}` &&
      (await isServerModerator(activity.actorId));

    if (!isOwner && !isAdmin && !isModOnServerCircle) {
      return { activity, error: "Update: not authorized to modify this object" };
    }
    // Posts and replies are edited by their author and nobody else -- not an
    // admin, not a moderator, not another server (Josh, 2026-12-07). Staff
    // moderate through delete and POST /admin/content-warning, which don't
    // come through here. Enforced by tests/integrations/posts.contract.test.js.
    if ((parsed.type === "Post" || parsed.type === "Reply") && !isOwner) {
      return { activity, error: "Update: only the author can edit this" };
    }

    // Normalize the patch to mirror Create, so edits accept the same payload
    // the composer sends: featuredImage → image (schema field), and attachment
    // objects → bare file-ID strings ([String] schema). featuredImage/attachments
    // aren't in most allowlists, so this must run before filterPatch.
    if (activity.object && typeof activity.object === "object") {
      if (
        activity.object.featuredImage !== undefined &&
        activity.object.image === undefined
      ) {
        activity.object.image = activity.object.featuredImage;
      }
      delete activity.object.featuredImage;
      if (Array.isArray(activity.object.attachments)) {
        if (parsed.type === "Post" || parsed.type === "Page" || parsed.type === "Reply") {
          // Post/Page/Reply all store the fully-resolved Attachment subdocument shape (#52).
          activity.object.attachments = await resolveAttachments(activity.object.attachments);
        } else {
          activity.object.attachments = activity.object.attachments
            .map((a) => (typeof a === "string" ? a : a?.fileId))
            .filter(Boolean);
        }
      }
      // Event times: clients send startTime/endTime (as on create); the
      // schema keeps them in event.startDate/endDate. Without this mapping
      // filterPatch dropped them and rescheduling never saved (2026-11-29).
      if (parsed.type === "Post" && (activity.object.startTime !== undefined || activity.object.endTime !== undefined)) {
        const event = { ...(current.event || {}), ...(activity.object.event || {}) };
        if (activity.object.startTime !== undefined) event.startDate = activity.object.startTime || null;
        if (activity.object.endTime !== undefined) event.endDate = activity.object.endTime || null;
        activity.object.event = event;
      }
      delete activity.object.startTime;
      delete activity.object.endTime;

      // Location -> GeoPoint, the same helper Create uses. An explicit
      // null/"" clears it; anything unusable is dropped from the patch.
      if (activity.object.location !== undefined) {
        const raw = activity.object.location;
        const loc = normalizeLocation(raw);
        if (loc) activity.object.location = loc;
        else if (raw === null || raw === "") activity.object.location = null;
        else delete activity.object.location;
      }

      // Normalize addressing in the patch to the canonical scheme (only fields
      // actually being changed are present). canReply/canReact inherit the
      // patched (or unchanged) `to` when blank isn't meaningful — but in a patch
      // we only touch what's provided, so pass each through canonicalTo directly.
      if (activity.object.to !== undefined) {
        activity.object.to = canonicalTo(activity.object.to);
        // Groups are public or community only (same rule as Create).
        if (parsed.type === "Group") {
          const to = String(activity.object.to || "").toLowerCase();
          if (to !== "@public" && !(serverDomain && to === `@${serverDomain}`)) {
            return { activity, error: "Update: a Group must be addressed to '@public' or '@<this server>'" };
          }
        }
        // Same rule as Create: you may only move it somewhere you could have
        // posted it. Judged for the object's owner (an admin editing someone
        // else's post can't re-address it into a group that owner isn't in).
        if (parsed.type !== "User") {
          const { default: canAddress } = await import("#methods/visibility/canAddress.js");
          const refusal = await canAddress(current.actorId, activity.object.to);
          if (refusal) return { activity, error: `Update: ${refusal}` };
        }
      }
      // true/false here is the VIEWER'S capability from GET /posts/:id, echoed
      // back by an edit form -- never an addressing choice. canonicalTo would
      // turn it into the post's audience, silently widening who can reply or
      // react on every edit (2026-11-29 audit). Treat it as "unchanged".
      for (const k of ["canReply", "canReact"]) {
        if (typeof activity.object[k] === "boolean") delete activity.object[k];
      }
      if (activity.object.canReply !== undefined) {
        activity.object.canReply = canonicalTo(activity.object.canReply, {
          default: activity.object.to ?? "@public",
        });
      }
      if (activity.object.canReact !== undefined) {
        activity.object.canReact = canonicalTo(activity.object.canReact, {
          default: activity.object.to ?? "@public",
        });
      }
    }

    // Content warning: normalize; an author edit replaces a moderator's
    // warning only by setting their own (addedBy is cleared, never client-set).
    if (activity.object && typeof activity.object === "object" && (parsed.type === "Post" || parsed.type === "Reply")) {
      applyContentWarningFields(activity.object);
      if (activity.object.contentWarning) delete activity.object.contentWarning.addedBy;
      // A warning a moderator added stays until staff change it: the author
      // can't edit it away (the composer sends it back unchanged anyway).
      if (current.contentWarning?.addedBy && !isAdmin && !(await isServerModerator(activity.actorId))) {
        delete activity.object.contentWarning;
        if (current.sensitive) delete activity.object.sensitive;
      }
    }

    if ((parsed.type === "Post" || parsed.type === "Page" || parsed.type === "Reply") && !(await import("../utils/buildActorEmbed.js")).isInboundFederated(activity) && activity.object) {
      const { missingLocalFiles } = await import("#methods/files/resolveAttachment.js");
      const missing = await missingLocalFiles({
        attachments: activity.object.attachments,
        image: activity.object.image,
        domain: serverDomain,
      });
      if (missing.length) {
        return { activity, error: "Update: a photo or file didn't finish uploading. Remove it and add it again." };
      }
    }

    // 4. Strip disallowed fields from the patch
    const patch = filterPatch(parsed.type, activity.object);

    // User identity fields.
    // - username is part of the account id (@username@domain) and every
    //   actorId/actor URL derived from it; there is no rename flow that
    //   rewrites those, so changing it here would orphan the account's
    //   identity. Refuse (a same-value no-op is allowed).
    // - email changes must be re-verified: mark unverified and mail a fresh
    //   token through the same verify-email flow registration uses. Login is
    //   only gated on verification when requireEmailVerification is on
    //   (methods/auth/login.js) -- unchanged behaviour.
    let emailVerificationToken = null;
    if (parsed.type === "User") {
      if ("username" in patch) {
        if (patch.username !== current.username) {
          return { activity, error: "Update: username cannot be changed" };
        }
        delete patch.username;
      }
      // Your own email changes go through POST /auth/change-email, which
      // asks for your password: the email address is how an account is
      // recovered, so a stolen session mustn't be able to repoint it.
      // (Admins editing someone else's account still use this path.)
      if ("email" in patch && isOwner) {
        const unchanged =
          typeof patch.email === "string" &&
          patch.email.trim().toLowerCase() === String(current.email || "").toLowerCase();
        if (!unchanged) {
          return { activity, error: "Update: change your email in Settings (it needs your password)" };
        }
      }
      if ("email" in patch) {
        const newEmail =
          typeof patch.email === "string" ? patch.email.trim().toLowerCase() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
          return { activity, error: "Update: invalid email address" };
        }
        if (newEmail === String(current.email || "").toLowerCase()) {
          delete patch.email; // unchanged -- keep current verification state
        } else if (await isEmailBanned(newEmail)) {
          return { activity, error: "Update: that email address can't be used on this server" };
        } else {
          patch.email = newEmail;
          patch.emailVerified = false;
          emailVerificationToken = crypto.randomBytes(32).toString("hex");
        }
      }
    }

    if (parsed.type === "Circle") {
      // System circles (Following, All Following, Groups, Blocked, Muted) are
      // load-bearing pointers on the User doc — name/summary/icon are fixed
      // identity, not user-editable. Membership (via Add/Remove) and
      // visibility stay fully editable.
      if (current.type === "System") {
        delete patch.name;
        delete patch.summary;
        delete patch.icon;
      }
      // canReply/canReact aren't independently meaningful for a Circle today
      // (kept on the schema for a possible future circle-comments feature) —
      // they always mirror `to`. If this patch isn't touching `to`, drop any
      // canReply/canReact the client sent rather than let them diverge.
      if ("to" in patch) {
        patch.canReply = patch.to;
        patch.canReact = patch.to;
      } else {
        delete patch.canReply;
        delete patch.canReact;
      }
    }

    if (parsed.type === "Post" && "target" in patch) {
      // Keep targetActor in sync whenever target changes — same server-side-
      // only resolution as Create (issue #44). targetActor itself is already
      // stripped by filterPatch (not in ALLOWED_FIELDS.Post), so there's
      // nothing to trust/distrust from the client here, just recompute.
      // null (not undefined) so a cleared target actually unsets it via
      // $set — undefined keys get silently dropped before reaching Mongo.
      if (patch.target) {
        try {
          const targetItem = await FeedItems.findOne({ id: patch.target }).select("object").lean();
          patch.targetActor = targetItem?.object?.actor ?? null;
        } catch {
          patch.targetActor = null;
        }
      } else {
        patch.targetActor = null;
      }
    }

    // For nested object patches like User.profile, expand to dot-notation so
    // a partial patch (e.g. `{ profile: { name: 'New' } }`) doesn't replace
    // the entire embedded document and wipe sibling fields like icon/urls.
    if (parsed.type === 'User' && patch.profile && typeof patch.profile === 'object') {
      for (const [k, v] of Object.entries(patch.profile)) {
        patch[`profile.${k}`] = v;
      }
      delete patch.profile;
    }
    if (patch.prefs && typeof patch.prefs === 'object') {
      for (const [k, v] of Object.entries(patch.prefs)) {
        // Per-category content-warning choices: set each one, so changing
        // one category never resets the others.
        if (k === 'contentWarnings' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [cat, choice] of Object.entries(v)) {
            if (CW_CATEGORY_KEYS.includes(cat) && ['show', 'warn', 'hide'].includes(choice)) {
              patch[`prefs.contentWarnings.${cat}`] = choice;
            }
          }
          continue;
        }
        patch[`prefs.${k}`] = v;
      }
      delete patch.prefs;
    }

    // User profile audience: cap to @public or the user's own server domain.
    // Accept a couple of friendly shorthands ("public", "server") from clients.
    if (parsed.type === "User" && "to" in patch) {
      const ownDomain = current.domain || (typeof current.id === "string" ? current.id.split("@").pop() : null);
      const raw = String(patch.to ?? "").trim().toLowerCase();
      if (raw === "" || raw === "@public" || raw === "public") {
        patch.to = "@public";
      } else if (raw === "server" || (raw.startsWith("@") && ownDomain && raw === `@${ownDomain.toLowerCase()}`)) {
        patch.to = ownDomain ? `@${ownDomain}` : "@public";
      } else {
        return { activity, error: "Update: User.to must be '@public' or '@<own-domain>'" };
      }
    }

    // Folder moves (Bookmark or Folder rec with new parentFolder) need the
    // depth/cycle check that pre-save would enforce on .save(). Update goes
    // through findOneAndUpdate, which skips that hook.
    if (parsed.type === "Bookmark" && "parentFolder" in patch) {
      const targetType = patch.type || current.type;
      if (targetType === "Folder") {
        const { assertFolderDepthOk } = await import("#methods/bookmarks/visibility.js");
        try {
          await assertFolderDepthOk(patch.parentFolder || undefined, current.id);
        } catch (err) {
          return { activity, error: `Update: ${err.message}` };
        }
      }
    }

    // Enforce markdown-only for content fields: strip raw HTML from source.content
    // regardless of what the client sent, so edits can't inject HTML either.
    if (patch.source?.content) {
      patch.source = {
        ...patch.source,
        mediaType: "text/markdown",
        content: stripHtmlFromMarkdown(patch.source.content),
      };
    }

    // 5. Password change — handled separately; cannot be done by admins on behalf of users
    if (parsed.type === "User" && "password" in activity.object) {
      const pwChange = activity.object.password;

      if (!isOwner) {
        return { activity, error: "Update: only the account owner can change their password" };
      }
      if (!pwChange?.current || !pwChange?.new) {
        return { activity, error: "Update: password change requires { current, new }" };
      }
      if (typeof pwChange.new !== "string" || pwChange.new.length < 8) {
        return { activity, error: "Update: new password must be at least 8 characters" };
      }

      const valid = await bcrypt.compare(pwChange.current, current.password);
      if (!valid) {
        return { activity, error: "Update: current password is incorrect" };
      }

      const hashed = await bcrypt.hash(pwChange.new, 12);
      // Same promise as routes/auth/change-password.js: other sessions and
      // cross-server grants end, and any outstanding reset link dies.
      await User.updateOne(
        { id: current.id },
        {
          $set: { password: hashed, tokensValidAfter: new Date(Math.floor(Date.now() / 1000) * 1000) },
          $unset: { passwordResetToken: "", passwordResetExpires: "" },
        }
      );
      const { revokeAllGrants } = await import("#methods/oauth/tokens.js");
      await revokeAllGrants(current.id);
    }

    // Remove password from the regular $set patch regardless
    delete patch.password;

    // A creator-supplied Circle icon must never be overwritten by the auto
    // mosaic generator — clear the generated flag so regeneration skips it.
    if (parsed.type === "Circle" && Object.prototype.hasOwnProperty.call(patch, "icon")) {
      patch.iconGenerated = false;
    }

    // If nothing left to patch (e.g. only password was sent), return early
    if (Object.keys(patch).length === 0 && !("password" in activity.object)) {
      return { activity, error: "Update: no updatable fields provided" };
    }

    // 6. Apply patch (skip if nothing left after password-only update)
    let updated = current;
    if (Object.keys(patch).length > 0) {
      // Content-bearing types whose editable source changed must go through
      // .save() so the model's pre-save hook re-renders `body` (and summary /
      // textPreview / signature) from the new source. findOneAndUpdate — used
      // for every other case — skips that hook, which left the rendered body
      // stale after a content edit (the feed/detail render `body`, not source).
      const CONTENT_TYPES = new Set(["Post", "Reply", "Page"]);
      const sourceChanged =
        CONTENT_TYPES.has(parsed.type) &&
        patch.source &&
        typeof patch.source === "object" &&
        patch.source.content !== undefined;

      if (sourceChanged) {
        // Load the WHOLE document. This used to .select("-attachments"), and
        // saving a document loaded without its attachments wiped them: a
        // text-only edit of a photo post lost every photo (2026-12-07, caught
        // by tests/integrations/posts.contract.test.js).
        const doc = await Model.findOne(query);
        if (!doc) {
          return { activity, error: `Update: failed to update ${activity.target}` };
        }
        for (const [k, v] of Object.entries(patch)) doc.set(k, v);
        // Clear derived counts so the hook recomputes them (it keeps existing
        // truthy values otherwise).
        doc.wordCount = undefined;
        doc.charCount = undefined;
        await doc.save();
        updated = doc.toObject();
      } else {
        updated =
          (await Model.findOneAndUpdate(query, { $set: patch }, { new: true, runValidators: true }).lean?.()) ??
          (await Model.findOneAndUpdate(query, { $set: patch }, { new: true, runValidators: true }));
      }

      if (!updated) {
        return { activity, error: `Update: failed to update ${activity.target}` };
      }
    }

    // Email re-verification: token is stored with a separate write so it never
    // rides along in the Activity record / federated patch.
    if (emailVerificationToken) {
      await User.updateOne(
        { id: current.id },
        {
          $set: {
            emailVerificationToken,
            emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        }
      );
      try {
        const verifyUrl = `https://${getSetting("domain")}/verify-email?token=${emailVerificationToken}`;
        const { subject, html } = verificationEmail({ verifyUrl, lang: languageFor(current) });
        await sendEmail({ to: patch.email, subject, html });
      } catch (err) {
        console.error("Update: failed to send email verification:", err.message);
      }
    }

    activity.objectId = updated.id ?? activity.target;
    activity.object = patch; // normalise to the filtered patch for downstream
    if (parsed.type === "User") {
      // Private account fields never go into the stored/federated activity.
      activity.object = { ...patch };
      delete activity.object.email;
      delete activity.object.emailVerified;
    }

    // 7. Sync FeedItems cache
    // Files added by this edit get linked to the object, as on Create, so
    // their visibility follows it (2026-11-29 audit). Author's own uploads
    // only, and never re-parenting a file already attached elsewhere.
    if (patch.image !== undefined || Array.isArray(patch.attachments)) {
      const fileIds = new Set();
      if (typeof patch.image === "string" && patch.image.startsWith("file:")) fileIds.add(patch.image);
      for (const a of patch.attachments || []) {
        const fid = typeof a === "string" ? a : a?.fileId || a?.id;
        if (typeof fid === "string" && fid.startsWith("file:")) fileIds.add(fid);
      }
      if (fileIds.size && updated?.id) {
        const { File } = await import("#schema");
        await File.updateMany(
          { id: { $in: [...fileIds] }, actorId: current.actorId, $or: [{ parentObject: { $exists: false } }, { parentObject: null }] },
          { $set: { parentObject: updated.id } }
        );
      }
    }

    await updateFeedItems(updated, parsed.type, patch);

    // 8. For local User profile updates, propagate name/icon to all denormalized actor copies
    if (parsed.type === 'User' && ('profile.name' in patch || 'profile.icon' in patch)) {
      refreshActorCache(updated.id, {
        ...('profile.name' in patch ? { name: updated.profile?.name } : {}),
        ...('profile.icon' in patch ? { icon: updated.profile?.icon } : {}),
      }).catch(() => {}); // fire and forget
    }

    // 9. Federation — bookmarks are personal-only, never federated. Replies
    // and Reacts have empty `to` (visibility inherits from parent), so the
    // generic helper would return no targets — route via the parent's domain.
    // Circles are private lists too -- never pushed (see Create handler).
    const federation = parsed.type === "Bookmark" || parsed.type === "Circle"
      ? { shouldFederate: false }
      : parsed.type === "Reply" || parsed.type === "React"
      ? getChildFederationTargets(updated)
      : await getFederationTargets(activity, updated);

    // 10. Sanitize result — strip sensitive fields from User objects
    let resultObj = updated.toObject ? updated.toObject() : { ...updated };
    if (parsed.type === "User") {
      delete resultObj.password;
      delete resultObj.privateKey;
      delete resultObj.publicKeyJwk;
      delete resultObj.signature;
    }

    return { activity, created: resultObj, result: resultObj, federation };
  } catch (err) {
    return { activity, error: err?.message || String(err) };
  }
}
