// Unmute handler - removes a user from the actor's muted circle

import { Circle, User } from "#schema";
import getObjectById from "#methods/core/getObjectById.js";
import toMember from "#methods/parse/toMember.js";

export default async function Unmute(activity) {
  try {
    if (!activity?.actorId || typeof activity.actorId !== "string") {
      return { activity, error: "Unmute: missing activity.actorId" };
    }
    if (!activity?.target || typeof activity.target !== "string") {
      return { activity, error: "Unmute: missing or malformed activity.target" };
    }
    if (activity.target === activity.actorId) {
      return { activity, error: "Unmute: cannot unmute yourself" };
    }

    const actor = await User.findOne({ id: activity.actorId })
      .select("circles.muted")
      .lean();
    if (!actor) return { activity, error: "Unmute: actor not found" };
    if (!actor.circles?.muted) {
      return { activity, error: "Unmute: muted circle not configured" };
    }

    // --- normalize target to a member (accepts @user@domain, bare @domain
    // server entries, or DB id) ---
    async function resolveTargetToMember(ref) {
      const isActorId = (s) => /^@[^@]+@[^@]+$/.test(s);
      const isServerId = (s) => /^@[^@]+$/.test(s);
      if (typeof ref === "string") {
        const s = ref.trim();
        // Bare server entry ("@domain") — the member id IS the literal
        // string, same as Add's resolveActorToMember. No lookup needed for
        // removal (Circle.$pull below only matches on member.id); routing
        // this through getObjectById would incorrectly resolve to OUR OWN
        // server actor for any single-@ id, not the domain being unmuted.
        if (isServerId(s)) return { id: s };
        if (isActorId(s)) {
          const u = await User.findOne({ id: s }).lean();
          // if the user isn't local, still build a minimal member from actorId
          return toMember(u || { id: s }); // ({ actorId } gave an empty id -- 2026-11-29 audit)
        }
        // not an actorId → try DB id lookup
        const obj = await getObjectById(s);
        return toMember(obj);
      }
      return null;
    }

    const member = await resolveTargetToMember(activity.target);
    if (!member || !member.id) {
      return { activity, error: "Unmute: invalid target" };
    }

    // remove from the actor's "muted" circle
    const res = await Circle.updateOne(
      // Only when they're actually there, or the count goes negative
      // (2026-11-29 audit).
      { id: actor.circles.muted, "members.id": member.id },
      { $pull: { members: { id: member.id } }, $inc: { memberCount: -1 } }
    );
    const didRemove = (res.modifiedCount || 0) > 0;

    return {
      activity,
      circleId: actor.circles.muted,
      unmuted: didRemove,
      federate: false,
    };
  } catch (err) {
    return { activity, error: err?.message || String(err) };
  }
}
