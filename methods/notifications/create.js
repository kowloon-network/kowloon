// Helper function to create notifications
// Notifications alert users about actions that involve them

import { Notification, User, Reply } from "#schema";
import mongoose from "mongoose";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";
import sendPush from "#methods/push/send.js";
import { t, plain, DEFAULT_LANGUAGE } from "#methods/i18n/index.js";

/**
 * Create a notification
 * @param {Object} params
 * @param {string} params.type - Notification type (reply, react, follow, new_post, join_request, join_approved)
 * @param {string} params.recipientId - User ID who receives the notification
 * @param {string} params.actorId - User ID who triggered the notification
 * @param {string} [params.objectId] - ID of the object involved (post, group, etc.)
 * @param {string} [params.objectType] - Type of the object (Post, Group, etc.)
 * @param {string} [params.activityId] - ID of the triggering activity
 * @param {string} [params.activityType] - Type of the triggering activity
 * @param {string} [params.key] - Phrasebook key for the message
 *   (notif.text.*). The stored English `summary` and the push text (in the
 *   recipient's prefs.lang) are both rendered from it. Default: from `type`.
 * @param {Object} [params.vars] - Variables for `key`. `name` (the actor's
 *   name) is always filled in.
 * @param {string} [params.summary] - Fixed text with no phrasebook key (shown
 *   as-is to everyone). Only for text that has no translation.
 * @param {string} [params.href] - Custom href (auto-generated if not provided)
 * @param {string} [params.groupKey] - Key for aggregating notifications
 * @param {Object|null} [params.actor] - Pre-fetched actor ({ id, profile }); skips the lookup
 * @param {number} [params.cooldownMs] - When set with groupKey, makes this a
 *   "schedulable" notification: it fires only if the most recent one with this
 *   (recipient, groupKey) has been READ *and* is older than cooldownMs. Lets a
 *   type (e.g. new_post) nudge at most once per window, and never pile up while
 *   an earlier one sits unread. Without it, groupKey keeps its legacy dedup.
 * @returns {Promise<Object>} Created notification or null if preferences prevent creation
 */
export default async function createNotification(params) {
  try {
    const {
      type,
      recipientId,
      actorId,
      objectId,
      objectType,
      activityId,
      activityType,
      summary: customSummary,
      key: customKey,
      vars: customVars,
      href: customHref,
      groupKey,
      cooldownMs,
    } = params;

    // Don't create notification if actor is the recipient (no self-notifications)
    if (actorId === recipientId) {
      return null;
    }

    // Never notify someone about a person they've blocked or muted
    // (2026-11-29 audit: mentions, replies-to-replies and reactions all
    // reached blockers). One check here covers every caller.
    let recipient = null;
    if (actorId && recipientId) {
      recipient = await User.findOne({ id: recipientId })
        .select("circles.blocked circles.muted prefs.lang")
        .lean();
      const lists = [recipient?.circles?.blocked, recipient?.circles?.muted].filter(Boolean);
      if (lists.length) {
        const { Circle } = await import("#schema");
        if (await Circle.exists({ id: { $in: lists }, "members.id": actorId })) return null;
      }
    }

    // Fetch actor info for display. Callers fanning one actor out to many
    // recipients pass `actor` (an { id, profile } lean doc) to skip a
    // re-fetch per recipient.
    const actor =
      params.actor !== undefined
        ? params.actor
        : await User.findOne({ id: actorId }).select("id profile").lean();
    const actorName = actor?.profile?.name || actorId;
    const actorIcon = actor?.profile?.icon;

    // The message: a phrasebook key + vars (apps render it in the reader's
    // language), and `summary`, the same message in English (older apps,
    // search, logs). A summary given without a key has no translation and is
    // shown as-is.
    const key = customSummary && !customKey ? undefined : customKey || defaultKey(type);
    const vars = key ? { ...(customVars || {}), name: actorName } : undefined;
    const summary = key ? plain(t(DEFAULT_LANGUAGE, key, vars)) : customSummary;

    // The app opens notifications at /post/:id, but replies have no standalone
    // page — reacting to / replying to a reply produced a notification pointing
    // at a reply: id, which resolved to "Post Not Found" (#51). Resolve reply
    // targets up to their ancestor post so the tap lands on the thread.
    let navObjectId = objectId;
    if (typeof objectId === "string" && objectId.startsWith("reply:")) {
      let cur = objectId;
      for (let hops = 0; cur && String(cur).startsWith("reply:") && hops < 10; hops++) {
        const r = await Reply.findOne({ id: cur }).select("target threadRoot").lean();
        cur = r?.threadRoot && !String(r.threadRoot).startsWith("reply:")
          ? r.threadRoot
          : r?.target || null;
      }
      if (cur && !String(cur).startsWith("reply:")) navObjectId = cur;
    }

    // Generate href if not provided
    const href = customHref || generateHref(type, navObjectId, objectType);

    // Schedulable notifications (cooldownMs set): fire only if the most recent
    // one with this key has been READ *and* is older than the cooldown. So an
    // unread nudge never multiplies, and someone away for days comes back to a
    // single waiting notification, not a stack.
    if (groupKey && cooldownMs != null) {
      const latest = await Notification.findOne({ recipientId, groupKey })
        .sort({ createdAt: -1 })
        .select("read createdAt");
      if (latest) {
        const withinCooldown = latest.createdAt > new Date(Date.now() - cooldownMs);
        if (!latest.read || withinCooldown) return latest; // suppressed
      }
    }
    // Legacy dedup (groupKey without cooldownMs): skip if an unread one exists
    // within the last 24h. Unchanged for existing callers (reply/react/etc.).
    else if (groupKey) {
      const existing = await Notification.findOne({
        recipientId,
        groupKey,
        read: false,
        createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      });
      if (existing) return existing;
    }

    // Create notification ID using MongoDB ObjectId (same pattern as everything else)
    const { domain } = getServerSettings();
    const mongoId = new mongoose.Types.ObjectId();
    const notifId = `notification:${mongoId.toString()}@${domain}`;

    // Create notification
    const notification = await Notification.create({
      id: notifId,
      type,
      recipientId,
      actorId,
      actorName,
      actorIcon,
      objectId: navObjectId,
      objectType,
      activityId,
      activityType,
      summary,
      key,
      vars,
      href,
      groupKey,
      read: false,
      dismissed: false,
      createdAt: new Date(),
    });

    console.log(`Notification created: ${notifId} (${type}) for ${recipientId}`);

    // Fire-and-forget push to the recipient's registered devices. Only runs for
    // genuinely new notifications (the dedup path returns before this), so
    // coalesced events don't re-buzz. Never blocks or breaks the write.
    // Written per device in the recipient's language: prefs.lang, or for
    // Automatic the device's own language (sendPush picks it per token and
    // calls localize once per language). The actor's name is the title, so a
    // body that starts with it drops it.
    const localize = (lang) => {
      const text = pushText({ key, vars, summary, lang });
      return {
        title: actorName || "Kowloon",
        body:
          actorName && text.startsWith(`${actorName} `)
            ? text.slice(actorName.length + 1)
            : text,
      };
    };
    sendPush(recipientId, {
      ...localize(DEFAULT_LANGUAGE),
      localize,
      // prefs.lang when the recipient was loaded above (sendPush looks it up
      // otherwise).
      lang: recipient ? recipient.prefs?.lang || "" : undefined,
      // objectType + objectId are what the app's notificationRoute() uses to
      // deep-link on tap; type/notificationId are for context.
      data: {
        notificationId: notifId,
        type,
        objectType: objectType || null,
        objectId: navObjectId || null,
        href,
        // Which signed-in account this is for, so a multi-account app can
        // switch to it before opening the notification.
        recipientId,
      },
    }).catch(() => {});

    return notification;
  } catch (err) {
    console.error("Failed to create notification:", err.message);
    // Non-fatal: don't block activity if notification creation fails
    return null;
  }
}

// Phrasebook key for a notification type's standard message
// (client/src/locales/en/notif.json, notif.text.*).
const TYPE_KEYS = new Set(["reply", "react", "follow", "new_post", "join_request", "join_approved"]);
function defaultKey(type) {
  return TYPE_KEYS.has(type) ? `notif.text.${type}` : "notif.text.other";
}

// The notification's text in `lang`, plain (no <actor> markup). English is
// the stored summary itself.
export function pushText({ key, vars, summary, lang }) {
  if (!key || lang === DEFAULT_LANGUAGE) return summary;
  let v = vars;
  // Content-warning notices carry the warning as English text plus its
  // category keys; name the categories in the reader's language (same as
  // the apps' notificationMessage in @kowloon/client).
  if (Array.isArray(vars?.categories) && vars.categories.length) {
    const cats = vars.categories
      .map((c) => {
        const label = t(lang, `cw.categories.${c}`);
        return label === `cw.categories.${c}` ? c : label;
      })
      .join(", ");
    v = { ...vars, warning: vars.note ? `${cats}: ${vars.note}` : cats };
  }
  return plain(t(lang, key, v));
}

/**
 * Generate href for notification
 */
function generateHref(type, objectId, objectType) {
  const { domain } = getServerSettings();
  const protocol = domain === "localhost" ? "http" : "https";
  const baseUrl = `${protocol}://${domain}`;

  if (!objectId) {
    return baseUrl;
  }

  // Parse object ID to get URL path
  // Format: "type:id@domain"
  const match = objectId.match(/^([a-z]+):([^@]+)@/);
  if (match) {
    const [, objType, localId] = match;
    switch (objType) {
      case "post":
        return `${baseUrl}/posts/${localId}`;
      case "reply":
        return `${baseUrl}/posts/${localId}`;
      case "group":
        return `${baseUrl}/groups/${localId}`;
      case "page":
        return `${baseUrl}/pages/${localId}`;
      default:
        return `${baseUrl}/${objType}s/${localId}`;
    }
  }

  return baseUrl;
}
