// /ActivityParser/handlers/Remove/index.js
import { Group, Circle } from "#schema";
import getSettings from "#methods/settings/get.js";
import isServerAdmin from "#methods/auth/isServerAdmin.js";
import { isServerModerator } from "#methods/auth/staffPolicy.js";
import { applyGroupActivity, circleKeyOf, CIRCLE_KEYS } from "#methods/groups/moderation.js";
import regenerateCircleIcon from "#methods/circles/regenerateCircleIcon.js";

export default async function Remove(activity) {
  try {
    const settings = await getSettings();

    // A group's circles are all changed through methods/groups/moderation.js
    // (one rules table, default deny): kick, reject a request, demote,
    // unblock. Addressed as { to: groupId, target?: circle id or circle name }
    // or (legacy) { target: <a group circle id> }.
    if (activity.to && /^group:[^@]+@[^@]+$/.test(activity.to)) {
      const group = await Group.findOne({ id: activity.to }).select("circles").lean();
      if (!group) return { activity, error: "Group not found", status: 404 };
      let circleKey = null;
      if (activity.target) {
        circleKey = CIRCLE_KEYS.includes(activity.target)
          ? activity.target
          : circleKeyOf(group, activity.target);
        if (!circleKey) return { activity, error: "Target circle does not belong to this group" };
      }
      return applyGroupActivity({ op: "Remove", activity, groupId: activity.to, circleKey });
    }

    // Legacy pattern: target = circle ID
    if (!activity?.target) {
      return { activity, error: "No target Circle specified" };
    }
    if (!activity.target.startsWith("circle:")) {
      return { activity, error: "Invalid target Circle" };
    }

    const targetCircle = await Circle.findOne({ id: activity.target });
    if (!targetCircle) {
      return { activity, error: "Target circle not found" };
    }

    const ownerId = targetCircle?.actorId || "";
    const ownerType = /^group:[^@]+@[^@]+$/.test(ownerId)
      ? "Group"
      : /^@[^@]+@[^@]+$/.test(ownerId)
      ? "User"
      : /^@[^@]+$/.test(ownerId)
      ? "Server"
      : "Unknown";

    if (ownerType === "Group") {
      const group = await Group.findOne({ id: ownerId }).select("circles").lean();
      if (!group) return { activity, error: "Group not found", status: 404 };
      return applyGroupActivity({
        op: "Remove",
        activity,
        groupId: ownerId,
        circleKey: circleKeyOf(group, activity.target),
      });
    }

    // ---- Permissions ----
    switch (ownerType) {
      case "User": {
        if (activity.actorId !== targetCircle.actorId) {
          return { activity, error: "You are not the owner of this circle" };
        }
        break;
      }
      case "Server": {
        // Must be local server's circle
        if (targetCircle.actorId !== settings.actorId) {
          return { activity, error: "Cannot update remote server Circles" };
        }
        // Server-owned circles are admin-only; the block lists go through
        // Moderation (see the Add handler).
        if (
          !(await isServerAdmin(activity.actorId)) &&
          !(targetCircle.type !== "System" && (await isServerModerator(activity.actorId)))
        ) {
          return { activity, error: "You are not a server admin" };
        }
        if ([settings.blockedCircle, settings.defederatedCircle].includes(activity.target)) {
          return { activity, error: "Use Moderation to change the server's block lists" };
        }
        break;
      }
      default: {
        return { activity, error: "Unsupported circle owner type" };
      }
    }

    // ---- Resolve the subject to remove — only the id field matters for $pull ----
    function resolveMemberId(ref) {
      if (typeof ref === "string") {
        const s = ref.trim();
        // @user@domain or bare @domain server entry
        if (/^@/.test(s)) return s;
        return s;
      }
      if (ref && typeof ref === "object") {
        // Accept { id }, { actorId }, or a full member/user object
        return ref.id || ref.actorId || "";
      }
      return "";
    }

    const memberId = resolveMemberId(activity.object);
    if (!memberId) {
      return { activity, error: "Remove: could not resolve member to remove" };
    }
    const member = { id: memberId };

    activity.object = member;

    // ---- Atomic remove (only if present), decrement counter ----
    const res = await Circle.updateOne(
      { id: activity.target, "members.id": activity.object.id },
      {
        $pull: { members: { id: activity.object.id } },
        $inc: { memberCount: -1 },
      }
    );

    const removed = (res.modifiedCount || 0) > 0;

    // Refresh the auto-generated mosaic icon for user Circles (not Group circles)
    // when a member was actually removed. Fire-and-forget; self-guards.
    if (ownerType === "User" && removed) {
      regenerateCircleIcon(activity.target).catch(() => {});
    }

    return {
      activity,
      circleId: activity.target,
      removed,
      federate: false,
    };
  } catch (err) {
    return { activity, error: err?.message || String(err) };
  }
}
