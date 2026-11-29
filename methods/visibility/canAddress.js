// methods/visibility/canAddress.js
//
// May this actor send something to this audience? One rule for Create and
// for Update-of-`to` (2026-11-29 audit: anyone could post into any group --
// including private groups and groups that had blocked them -- or into
// other people's circles, which delivered the post to those members; and
// remote servers could address our members-only feed or our groups).
//
// Returns null when allowed, or a short reason string when refused.

import { Circle, Group } from "#schema";
import kowloonId from "#methods/parse/kowloonId.js";
import isLocalDomain from "#methods/parse/isLocalDomain.js";
import isServerAdmin from "#methods/auth/isServerAdmin.js";

const domainOf = (id) => kowloonId(id)?.domain?.toLowerCase() || null;

export default async function canAddress(actorId, to, { inbound = false } = {}) {
  const t = typeof to === "string" ? to.trim() : "";
  if (!t || t === "@public" || t === "public") return null;
  if (!actorId) return "No author";

  const actorDomain = domainOf(actorId);
  const actorIsLocal = Boolean(actorDomain && isLocalDomain(actorDomain));

  // "@domain" -- a server's members. Only your own server.
  if (t.startsWith("@") && t.indexOf("@", 1) === -1) {
    const d = t.slice(1).toLowerCase();
    if (d === "server") return actorIsLocal ? null : "Can't address this server's members";
    return d === actorDomain ? null : "You can only address your own server's members";
  }

  // "@user@domain" -- only yourself ("only me").
  if (t.startsWith("@")) {
    return t === actorId ? null : "You can only address yourself directly";
  }

  if (t.startsWith("circle:")) {
    const circleDomain = domainOf(t);
    if (inbound || !actorIsLocal) {
      // A remote author may address their own server's circles, never ours.
      return circleDomain && circleDomain === actorDomain ? null : "Can't address another server's circle";
    }
    const circle = await Circle.findOne({ id: t }).select("actorId").lean();
    if (!circle) return "Circle not found";
    if (circle.actorId === actorId) return null;
    // Server-owned circles (actorId "@<domain>") may be used by admins.
    if (circle.actorId === `@${actorDomain}` && (await isServerAdmin(actorId))) return null;
    return "You can only post to your own circles";
  }

  if (t.startsWith("group:")) {
    const groupDomain = domainOf(t);
    if (inbound || !actorIsLocal || !groupDomain || !isLocalDomain(groupDomain)) {
      // Groups are server-only for beta (see the Join handler).
      return "Groups are open to their own server's members only";
    }
    const group = await Group.findOne({ id: t, deletedAt: null })
      .select("actorId circles.members circles.admins circles.blocked")
      .lean();
    if (!group) return "Group not found";
    if (group.circles?.blocked &&
        (await Circle.exists({ id: group.circles.blocked, "members.id": actorId }))) {
      return "You've been blocked from this group";
    }
    if (group.actorId === actorId) return null;
    const ids = [group.circles?.members, group.circles?.admins].filter(Boolean);
    if (ids.length && (await Circle.exists({ id: { $in: ids }, "members.id": actorId }))) return null;
    return "Only members can post to this group";
  }

  return "Unrecognised audience";
}
