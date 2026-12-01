// #ActivityParser/handlers/React/index.js
//
// A user has exactly ONE reaction per target. A React activity SETS that
// reaction (creating or replacing it); a React activity with an empty/omitted
// emoji CLEARS it (un-react). This single-activity model replaces the old
// per-(user,target,emoji) upsert + separate Undo path.
//
//   emoji present, none existing  -> add        (notify author, reactCount +1)
//   emoji present, different one  -> replace     (no notify, count unchanged)
//   emoji present, same as before -> no-op
//   emoji empty/omitted, existing -> remove      (reactCount -1)
//   emoji empty/omitted, none     -> no-op
//
// Peer Kowloon servers run this same handler, so an empty React federates cleanly
// as a "clear". (Incoming ActivityPub Undo{Like} is handled in the Undo handler.)

import {
  React as ReactModel,
  Post,
  Reply,
  Page,
  Bookmark,
  Group,
  Circle,
  User,
  FeedItems,
} from "#schema";
import mongoose from "mongoose";
import createNotification from "#methods/notifications/create.js";
import kowloonId from "#methods/parse/kowloonId.js";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";
import getMultiFederationTargets from "../utils/getMultiFederationTargets.js";
import { authorizeInteraction } from "#methods/feed/visibility.js";

const TARGET_MODELS = [Post, Reply, Page, Bookmark, Group, Circle];

/**
 * Aggregate reactions for a target: top emoji, distinct-emoji summary string,
 * and the total count (which, one-per-user, is the number of reactors).
 */
async function summarizeReacts(targetId) {
  const groups = await ReactModel.aggregate([
    // Tombstoned reacts don't count (2026-11-29 audit).
    { $match: { target: targetId, deletedAt: null } },
    { $group: { _id: "$emoji", count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]);
  const emojis = groups.map((g) => g._id).filter(Boolean);
  return {
    top: emojis[0] ?? null,
    summary: emojis.length ? emojis.join("") : null,
    count: groups.reduce((n, g) => n + g.count, 0),
  };
}

/**
 * Is `targetId` an object whose home is another server? Its reactions live
 * there (every React federates to the home server); we only hold our own
 * users' reacts, so the counts we cached from the home server are the
 * authoritative ones and must not be recomputed from our partial collection.
 */
function isRemoteTarget(targetId) {
  const targetDomain = kowloonId(targetId)?.domain?.toLowerCase();
  const { domain } = getServerSettings();
  return !!(targetDomain && domain && targetDomain !== String(domain).toLowerCase());
}

/**
 * Apply one local user's change to the cached counts of a REMOTE target
 * without throwing away the home server's numbers: reactCount moves by
 * `delta` (never below 0), a newly used emoji is added to the preview /
 * summary, and an emptied count clears them. The exact per-emoji breakdown
 * is refreshed from the home server whenever the post page is opened
 * (routes/posts/id.js), so this only has to keep the cache close until then.
 */
async function applyRemoteReactDelta(targetId, { delta = 0, emoji = null } = {}) {
  const pipelineFor = (prefix) => {
    const f = (name) => `${prefix}${name}`;
    const stage1 = {
      [f("reactCount")]: { $max: [0, { $add: [{ $ifNull: [`$${f("reactCount")}`, 0] }, delta] }] },
    };
    if (emoji) {
      stage1[f("reactPreview")] = { $ifNull: [`$${f("reactPreview")}`, emoji] };
      stage1[f("reactSummary")] = {
        $cond: [
          { $gte: [{ $indexOfCP: [{ $ifNull: [`$${f("reactSummary")}`, ""] }, emoji] }, 0] },
          `$${f("reactSummary")}`,
          { $concat: [{ $ifNull: [`$${f("reactSummary")}`, ""] }, emoji] },
        ],
      };
    }
    const empty = { $lte: [`$${f("reactCount")}`, 0] };
    const stage2 = {
      [f("reactPreview")]: { $cond: [empty, null, `$${f("reactPreview")}`] },
      [f("reactSummary")]: { $cond: [empty, null, `$${f("reactSummary")}`] },
    };
    return [{ $set: stage1 }, { $set: stage2 }];
  };

  for (const Model of TARGET_MODELS) {
    try {
      if (!Model) continue;
      const r = await Model.updateOne({ id: targetId }, pipelineFor(""));
      if (r?.matchedCount > 0) break;
    } catch {
      /* ignore model mismatches */
    }
  }
  try {
    await FeedItems.updateOne({ "object.id": targetId }, pipelineFor("object."));
  } catch {
    /* non-fatal — display-only fields */
  }
}

/**
 * Recompute the target's reactCount / reactPreview / reactSummary from the
 * React collection and write them to the source model + FeedItems cache. Using
 * a recomputed count (not +1/-1) keeps it correct across add/replace/clear.
 *
 * Only for LOCAL targets. A remote target's React collection here holds just
 * our own users' reactions, so a recount would overwrite the home server's
 * cached totals with a much smaller number. For those, pass `change`
 * ({ delta, emoji }) describing what one of our users just did and it is
 * applied to the cached numbers instead; without a `change` a remote target
 * is left untouched.
 */
export async function syncTargetReactState(targetId, change = null) {
  if (isRemoteTarget(targetId)) {
    if (change && (change.delta || change.emoji)) {
      await applyRemoteReactDelta(targetId, change);
    }
    return null;
  }
  const { top, summary, count } = await summarizeReacts(targetId);
  for (const Model of TARGET_MODELS) {
    try {
      if (!Model) continue;
      const r = await Model.updateOne(
        { id: targetId },
        { $set: { reactCount: count, reactPreview: top, reactSummary: summary } }
      );
      if (r?.matchedCount > 0) break;
    } catch {
      /* ignore model mismatches */
    }
  }
  try {
    await FeedItems.updateOne(
      { "object.id": targetId },
      {
        $set: {
          "object.reactCount": count,
          "object.reactPreview": top,
          "object.reactSummary": summary,
        },
      }
    );
  } catch {
    /* non-fatal — display-only fields */
  }
  return count;
}

/**
 * Atomically set this actor's reaction on a target. Returns the PREVIOUS
 * reaction doc (null if this inserted a new one). Upserts skip the pre-save
 * hook, so id/server are minted here with $setOnInsert. A concurrent insert
 * of the same (actorId, target) loses the unique-index race with E11000; the
 * retry then matches the winner's row and updates it.
 */
async function upsertReact({ actorId, targetId, emoji, name }) {
  const { domain, actorId: serverActorId } = getServerSettings();
  const run = () => {
    const _id = new mongoose.Types.ObjectId();
    return ReactModel.findOneAndUpdate(
      { actorId, target: targetId },
      {
        // name is required on the model; clients send name || emoji, so
        // mirror that for peers that omit it (validators don't run on upsert).
        $set: { emoji, name: name || emoji },
        $setOnInsert: {
          _id,
          id: `react:${_id}@${domain}`,
          type: "React",
          server: serverActorId,
        },
      },
      { upsert: true, new: false, timestamps: true }
    ).lean();
  };
  try {
    return await run();
  } catch (err) {
    if (err?.code !== 11000) throw err;
    return await run();
  }
}

/**
 * Type-specific validation for React activities.
 * objectType/object/to are required; the emoji is OPTIONAL (empty = un-react).
 */
export function validate(activity) {
  const errors = [];

  if (!activity?.actorId || typeof activity.actorId !== "string") {
    errors.push("React: missing activity.actorId");
  }
  if (!activity?.objectType || typeof activity.objectType !== "string") {
    errors.push("React: missing required field 'objectType'");
  }
  if (!activity?.object || typeof activity.object !== "object") {
    errors.push("React: missing required field 'object'");
  }
  if (!activity?.to || typeof activity.to !== "string") {
    errors.push("React: missing required field 'to' (object ID)");
  }

  return {
    valid: errors.length === 0,
    errors: errors.length > 0 ? errors : undefined,
  };
}

/**
 * Determine federation targets for React activity.
 */
export async function getFederationTargets(activity) {
  const targetId = activity.to;
  if (!targetId) return { shouldFederate: false };

  const parsed = kowloonId(targetId);
  const { domain: serverDomain } = getServerSettings();

  if (!parsed.domain || parsed.domain.toLowerCase() === serverDomain?.toLowerCase()) {
    return { shouldFederate: false };
  }
  return { shouldFederate: true, scope: "domain", domains: [parsed.domain] };
}

// Visibility + block check for react targets that aren't posts/replies.
async function checkOtherReactTarget(targetId, actorId) {
  const { Group, Circle, Bookmark, Page } = await import("#schema");
  const { canSeeAudience, isGroupVisibleTo } = await import("#methods/feed/visibility.js");
  const prefix = String(targetId || "").split(":")[0];
  const NOT_FOUND = "React: target not found";
  if (prefix === "group") {
    const g = await Group.findOne({ id: targetId, deletedAt: null }).select("circles.blocked").lean();
    if (!g) return NOT_FOUND;
    if (g.circles?.blocked && (await Circle.exists({ id: g.circles.blocked, "members.id": actorId }))) return NOT_FOUND;
    return (await isGroupVisibleTo(targetId, actorId)) ? null : NOT_FOUND;
  }
  const Model = { circle: Circle, bookmark: Bookmark, page: Page }[prefix];
  if (!Model) return null; // other types: unchanged behaviour
  const doc = await Model.findOne({ id: targetId, deletedAt: null }).select("actorId ownerId to").lean();
  if (!doc) return NOT_FOUND;
  const ownerId = doc.ownerId || doc.actorId;
  return (await canSeeAudience({ ownerId, to: doc.to }, actorId)) ? null : NOT_FOUND;
}

export default async function React(activity, ctx = {}) {
  try {
    const validation = validate(activity);
    if (!validation.valid) {
      return { activity, error: validation.errors.join("; ") };
    }

    const actorId = activity.actorId;
    const targetId = activity.to;
    const reactKind =
      activity.object?.react ||
      activity.object?.emoji ||
      activity.object?.type ||
      null;
    const reactName = activity.object?.name || undefined;
    // Empty / omitted emoji means "remove my reaction".
    const clearing = typeof reactKind !== "string" || reactKind.trim() === "";

    // Authorize new/changed reactions only — removing your own past reaction
    // is never gated (e.g. you reacted, then got blocked afterward; you can
    // still clean up your own data). Full FeedItems-backed check when the
    // target is a Post, or a Reply (authorized against ITS root post, same
    // rule Reply/index.js uses — a Reply's effective visibility is inherited
    // from the root). Page/Bookmark/Group/Circle react targets aren't
    // FeedItems-backed and don't yet go through this gate — unchanged from
    // prior behavior, tracked as follow-up in kowloon-network/kowloon#40.
    if (!clearing) {
      const isPostTarget = typeof targetId === "string" && targetId.startsWith("post:");
      const isReplyTarget = typeof targetId === "string" && targetId.startsWith("reply:");
      if (isPostTarget || isReplyTarget) {
        let authTargetId = targetId;
        if (isReplyTarget) {
          const parentReply = await Reply.findOne({ id: targetId }).select("target").lean();
          if (parentReply) authTargetId = parentReply.target;
        }
        const authz = await authorizeInteraction({
          actorId,
          targetId: authTargetId,
          capability: "canReact",
        });
        if (!authz.ok) {
          return { activity, error: authz.message, status: authz.status };
        }
      } else {
        // Group / Circle / Bookmark / Page targets (2026-11-29 audit: these
        // had no check at all, so anyone could react to a private bookmark
        // or a group that blocked them, and confirm it existed).
        const refusal = await checkOtherReactTarget(targetId, actorId);
        if (refusal) return { activity, error: refusal, status: 403 };
      }
    }

    // One reaction per (actorId, target), enforced by a unique index. Writes
    // are single atomic operations -- the old find -> deleteMany -> create
    // sequence raced (double-tap / retried request) into duplicate reacts.
    let status;
    let isNew = false;
    let changed = false;

    if (clearing) {
      // deleteMany (not findOneAndDelete) also sweeps any legacy duplicates.
      const { deletedCount } = await ReactModel.deleteMany({ actorId, target: targetId });
      if (deletedCount > 0) {
        status = "unreacted";
        changed = true;
      } else {
        status = "no_change";
      }
    } else {
      const previous = await upsertReact({ actorId, targetId, emoji: reactKind, name: reactName });
      if (previous && previous.emoji === reactKind) {
        status = "already_reacted";
      } else {
        isNew = !previous;
        status = isNew ? "reacted" : "replaced";
        changed = true;
      }
    }

    if (!changed) {
      return { activity, result: { status }, federation: { shouldFederate: false } };
    }

    // Recompute the target's react state from the collection (local
    // targets), or apply this one change to the home server's cached counts
    // (remote targets).
    await syncTargetReactState(targetId, {
      delta: isNew ? 1 : clearing ? -1 : 0,
      emoji: clearing ? null : reactKind,
    });

    // Track the actor's own reaction tally (targets they've reacted to).
    try {
      if (isNew) {
        await User.updateOne({ id: actorId }, { $inc: { reactCount: 1 } });
      } else if (clearing) {
        await User.updateOne({ id: actorId }, { $inc: { reactCount: -1 } });
      }
    } catch {
      /* non-fatal */
    }

    const result = { status, react: clearing ? null : reactKind };

    // Target author + parent (for notification + federation).
    let targetAuthorId;
    let parentId;
    for (const Model of [Post, Reply, Page, Bookmark, Group]) {
      try {
        if (!Model) continue;
        const target = await Model.findOne({ id: targetId })
          .select("actorId target")
          .lean();
        if (target?.actorId) {
          targetAuthorId = target.actorId;
          parentId = target.target;
          break;
        }
      } catch {
        /* continue */
      }
    }

    // Notify the author ONLY on a brand-new reaction (not replace/clear).
    if (isNew && targetAuthorId) {
      try {
        const recipient = await User.findOne({ id: targetAuthorId })
          .select("prefs")
          .lean();
        if (recipient?.prefs?.notifications?.react !== false) {
          await createNotification({
            type: "react",
            recipientId: targetAuthorId,
            actorId,
            objectId: targetId,
            objectType: "Post",
            activityId: activity.id,
            activityType: "React",
            groupKey: `react:${targetId}`,
          });
        }
      } catch (err) {
        console.error("Failed to create notification for React:", err.message);
      }
    }

    // Federation — deliver the React (add/replace/clear) to the target's host,
    // the author's home, and (for Replies) the parent's host. Peer Kowloon
    // servers apply the same set/replace/clear, an empty emoji clearing.
    const federation = getMultiFederationTargets(targetId, targetAuthorId, parentId);

    return { activity, created: result, result, federation };
  } catch (err) {
    return { activity, error: err?.message || String(err) };
  }
}
