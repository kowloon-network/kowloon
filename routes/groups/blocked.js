// routes/groups/blocked.js
// GET /groups/:id/blocked -- people blocked from a group. Owner, admins and
// moderators only (they're the ones who can unblock). Like /pending, this is
// its own route because the generic circle route gates on the circle's
// owner, which for a group circle is the group itself.

import route from "../utils/route.js";
import { Group } from "#schema";
import { groupRoster, canReviewGroup } from "#methods/groups/moderation.js";

export default route(
  async ({ params, user, set, setStatus }) => {
    const groupId = decodeURIComponent(params.id);
    const group = await Group.findOne({ id: groupId, deletedAt: null }).lean();
    if (!group) {
      setStatus(404);
      set("error", "Group not found");
      return;
    }
    const roster = await groupRoster(group);
    if (!canReviewGroup(roster.roleOf(user.id))) {
      setStatus(403);
      set("error", "Access denied");
      return;
    }
    const items = roster.lists.blocked.map((m) => ({ id: m.id, name: m.name, icon: m.icon, url: m.url }));
    set("blocked", items);
    set("totalItems", items.length);
  },
  { allowUnauth: false }
);
