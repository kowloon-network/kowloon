// routes/groups/members.js
// GET /groups/:id/members — Group members list
//
// Visibility gated by the group's `to` field via canSeeObject: public is
// always visible, @<domain> requires local-authed, circle:<id> requires the
// viewer be a member of that circle.

import route from "../utils/route.js";
import { Circle, Group } from "#schema";
import { getViewerContext } from "#methods/visibility/context.js";
import { canSeeObject } from "#methods/visibility/helpers.js";
import { groupRoster, actionsFor, canReviewGroup } from "#methods/groups/moderation.js";

export default route(async ({ params, user, set, setStatus }) => {
  const groupId = decodeURIComponent(params.id);
  const group = await Group.findOne({ id: groupId, deletedAt: null }).lean();

  if (!group) {
    setStatus(404);
    set("error", "Group not found");
    return;
  }

  // Single visibility check covering all three tiers.
  const ctx = await getViewerContext(user?.id || null);
  if (!(await canSeeObject(group, ctx))) {
    setStatus(user?.id ? 403 : 401);
    set("error", user?.id ? "Access denied" : "Authentication required");
    return;
  }

  // Each member carries their role (owner/admin/moderator/member) and, for
  // the signed-in viewer, the moderation actions they may take on them
  // (methods/groups/moderation.js decides; clients just show the list).
  const roster = await groupRoster(group);
  const viewerId = user?.id || null;
  const viewerRole = roster.roleOf(viewerId);
  const members = roster.lists.members.map((m) => {
    const out = { id: m.id, name: m.name, icon: m.icon, url: m.url, role: roster.roleOf(m.id) };
    if (viewerId) out.actions = actionsFor(roster, viewerId, m.id);
    return out;
  });
  // Owner first, then admins, moderators, members; stable within a role.
  const order = { owner: 0, admin: 1, moderator: 2, member: 3 };
  members.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9));

  set("members", members);
  set("totalItems", members.length);
  set("viewerRole", viewerRole);
  set("viewerCanReview", canReviewGroup(viewerRole));
  // Has the viewer asked to join and is waiting for approval? Lets the
  // apps show "Requested" instead of offering the Request button again.
  const pendingId = group.circles?.pending;
  set(
    "viewerPending",
    !!(viewerId && pendingId && (await Circle.exists({ id: pendingId, "members.id": viewerId })))
  );
});
