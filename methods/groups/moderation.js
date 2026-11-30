// methods/groups/moderation.js -- who may do what inside a Group.
//
// One rules table, default deny (methods/auth/staffPolicy.js is the
// server-wide precedent). Agreed with Josh 2026-11-30:
//
//                                Owner        Admin            Moderator
//   Remove from group            adm/mod/mem  mod/mem          mem
//   Block from group             adm/mod/mem  mod/mem          mem
//     (also outsiders + pending) yes          yes              yes
//   Unblock                      yes          yes              yes
//   Approve / reject join        yes          yes              yes
//   Add someone (invite)         yes          yes              no
//   Make admin                   mod/mem      mod/mem          no
//   Make moderator               adm/mem      adm/mem          no
//   Remove role (back to member) adm/mod      adm/mod          no
//
//   - Nobody can act on the owner (group.actorId); the owner isn't a target
//     in any row. Plain members can do none of this.
//   - Acting on yourself: only stepping DOWN (an admin to moderator or
//     member, a moderator to member). Leaving is the Leave activity.
//   - Roles are read live from the circles on every request, so a demoted
//     admin loses their powers on their very next action.
//   - Server admins/moderators use the admin panel (routes/admin/groups.js),
//     which doesn't go through here.
//
// Roles: "owner" > "admin" > "moderator" > "member"; people outside the
// member list are "blocked", "pending" or "none".

import { Group, Circle, User } from "#schema";
import createNotification from "#methods/notifications/create.js";
import getSettings from "#methods/settings/get.js";

const RANK = { owner: 4, admin: 3, moderator: 2, member: 1 };

export const GROUP_RULES = {
  remove: {
    owner: ["admin", "moderator", "member"],
    admin: ["moderator", "member"],
    moderator: ["member"],
  },
  block: {
    owner: ["admin", "moderator", "member", "pending", "none"],
    admin: ["moderator", "member", "pending", "none"],
    moderator: ["member", "pending", "none"],
  },
  unblock: { owner: ["blocked"], admin: ["blocked"], moderator: ["blocked"] },
  approve: { owner: ["pending"], admin: ["pending"], moderator: ["pending"] },
  reject: { owner: ["pending"], admin: ["pending"], moderator: ["pending"] },
  invite: { owner: ["none"], admin: ["none"] },
  makeAdmin: { owner: ["moderator", "member"], admin: ["moderator", "member"] },
  makeModerator: { owner: ["admin", "member"], admin: ["admin", "member"] },
  makeMember: { owner: ["admin", "moderator"], admin: ["admin", "moderator"] },
};

// The per-member actions clients show in their menus, in display order.
export const MEMBER_ACTIONS = ["makeAdmin", "makeModerator", "makeMember", "remove", "block"];

const ROLE_AFTER = { makeAdmin: "admin", makeModerator: "moderator", makeMember: "member" };

async function loadGroup(groupOrId) {
  if (groupOrId && typeof groupOrId === "object") return groupOrId;
  return Group.findOne({ id: groupOrId, deletedAt: null }).select("id actorId circles name").lean();
}

// Every person's role in one group, from a single read of its circles.
// Returns { roleOf(id), circles: { admins, moderators, members, blocked, pending } (member arrays) }.
export async function groupRoster(groupOrId) {
  const group = await loadGroup(groupOrId);
  if (!group) return null;
  const c = group.circles || {};
  const ids = [c.admins, c.moderators, c.members, c.blocked, c.pending].filter(Boolean);
  const docs = await Circle.find({ id: { $in: ids } }).select("id members").lean();
  const byId = new Map(docs.map((d) => [d.id, d.members || []]));
  const list = (k) => byId.get(c[k]) || [];
  const sets = {};
  for (const k of ["admins", "moderators", "members", "blocked", "pending"]) {
    sets[k] = new Set(list(k).map((m) => m.id));
  }
  const roleOf = (id) => {
    if (!id) return "none";
    if (id === group.actorId) return "owner";
    if (sets.admins.has(id)) return "admin";
    if (sets.moderators.has(id)) return "moderator";
    if (sets.members.has(id)) return "member";
    if (sets.blocked.has(id)) return "blocked";
    if (sets.pending.has(id)) return "pending";
    return "none";
  };
  return {
    group,
    roleOf,
    lists: {
      admins: list("admins"),
      moderators: list("moderators"),
      members: list("members"),
      blocked: list("blocked"),
      pending: list("pending"),
    },
  };
}

export async function groupRole(groupOrId, actorId) {
  const r = await groupRoster(groupOrId);
  return r ? r.roleOf(actorId) : "none";
}

// Pure decision: may someone with actorRole do `action` to someone with
// targetRole? `self` = acting on yourself.
export function mayModerate({ action, actorRole, targetRole, self = false }) {
  if (self) {
    // Only stepping down, never the owner.
    const to = ROLE_AFTER[action];
    if (!to || actorRole === "owner") return false;
    return (RANK[actorRole] || 0) > (RANK[to] || 0) && actorRole === targetRole;
  }
  const allowed = GROUP_RULES[action]?.[actorRole];
  return !!allowed && allowed.includes(targetRole);
}

// Which per-member menu actions this viewer may take on each person.
export function actionsFor(roster, viewerId, targetId) {
  if (!viewerId) return [];
  const actorRole = roster.roleOf(viewerId);
  const targetRole = roster.roleOf(targetId);
  const self = viewerId === targetId;
  return MEMBER_ACTIONS.filter((action) => {
    // makeX to the role they already have is a no-op, not an action.
    if (ROLE_AFTER[action] && ROLE_AFTER[action] === targetRole) return false;
    return mayModerate({ action, actorRole, targetRole, self });
  });
}

// Moderators and up see the queue and the blocked list.
export function canReviewGroup(role) {
  return role === "owner" || role === "admin" || role === "moderator";
}

// Map an Add/Remove on a group circle to an action name.
// op: "Add" | "Remove"; circleKey: which group circle (admins, moderators,
// members, blocked, pending); targetRole: the person's current role.
export function actionForActivity(op, circleKey, targetRole) {
  if (op === "Add") {
    if (circleKey === "members") return targetRole === "pending" ? "approve" : "invite";
    if (circleKey === "admins") return "makeAdmin";
    if (circleKey === "moderators") return "makeModerator";
    if (circleKey === "blocked") return "block";
    return null; // nobody is put in Pending by hand
  }
  if (op === "Remove") {
    if (circleKey === "members") return targetRole === "pending" ? "reject" : "remove";
    if (circleKey === "pending") return "reject";
    if (circleKey === "admins" || circleKey === "moderators") return "makeMember";
    if (circleKey === "blocked") return "unblock";
  }
  return null;
}

// Which key of group.circles a circle id is.
export function circleKeyOf(group, circleId) {
  for (const [k, v] of Object.entries(group?.circles || {})) if (v === circleId) return k;
  return null;
}

// Group circles may be named by role in an activity's `target`.
export const CIRCLE_KEYS = ["admins", "moderators", "members", "blocked", "pending"];

const pull = (circleId, id) =>
  circleId
    ? Circle.updateOne(
        { id: circleId, "members.id": id },
        { $pull: { members: { id } }, $inc: { memberCount: -1 } }
      )
    : { modifiedCount: 0 };

async function memberDoc(id) {
  const u = await User.findOne({ id }).lean();
  return u
    ? { id: u.id, name: u.profile?.name, icon: u.profile?.icon, url: u.url, inbox: u.inbox, outbox: u.outbox, server: u.server }
    : { id };
}

const push = async (circleId, member) =>
  circleId
    ? Circle.updateOne(
        { id: circleId, "members.id": { $ne: member.id } },
        { $push: { members: member }, $inc: { memberCount: 1 } }
      )
    : { modifiedCount: 0 };

// Take someone out of a group entirely (kick or block): members, roles,
// pending, the group's memberCount, and the group in their own Groups circle.
export async function removeFromGroup(group, id) {
  const c = group.circles || {};
  const [m] = await Promise.all([pull(c.members, id), pull(c.admins, id), pull(c.moderators, id), pull(c.pending, id)]);
  const wasMember = (m.modifiedCount || 0) > 0;
  if (wasMember) {
    await Group.updateOne({ id: group.id, memberCount: { $gt: 0 } }, { $inc: { memberCount: -1 } });
    const u = await User.findOne({ id }).select("circles.groups").lean();
    if (u?.circles?.groups) await pull(u.circles.groups, group.id);
  }
  return wasMember;
}

export async function blockFromGroup(group, id) {
  await removeFromGroup(group, id);
  const r = await push(group.circles?.blocked, await memberDoc(id));
  return (r.modifiedCount || 0) > 0;
}

// Roles are exclusive below the owner: an admin isn't also in Moderators.
export async function setGroupRole(group, id, role) {
  const c = group.circles || {};
  const member = await memberDoc(id);
  if (role === "admin") {
    await pull(c.moderators, id);
    await push(c.admins, member);
  } else if (role === "moderator") {
    await pull(c.admins, id);
    await push(c.moderators, member);
  } else {
    await Promise.all([pull(c.admins, id), pull(c.moderators, id)]);
  }
}

// A short note to someone who was just made admin/moderator. Kowloon stays
// quiet about removals and blocks; promotions are good news. Uses the
// existing "moderation" type with a phrasebook key (notif.text.groupRole).
export async function notifyPromotion({ group, recipientId, actorId, role, activityId }) {
  try {
    const recipient = await User.findOne({ id: recipientId }).select("prefs").lean();
    if (!recipient) return;
    const summary =
      role === "admin" ? `You're now an admin of ${group.name || "a group"}` : `You're now a moderator of ${group.name || "a group"}`;
    await createNotification({
      type: "moderation",
      recipientId,
      actorId,
      objectId: group.id,
      objectType: "Group",
      activityId,
      activityType: "Add",
      summary,
      key: role === "admin" ? "notif.text.groupMadeAdmin" : "notif.text.groupMadeModerator",
      vars: { group: group.name || "" },
      href: `/groups/${encodeURIComponent(group.id)}`,
      groupKey: `group_role:${group.id}:${recipientId}:${role}`,
    });
  } catch (err) {
    console.error("Failed to create group role notification:", err.message);
  }
}

// ---------------------------------------------------------------------------
// The Add/Remove handlers hand every group-circle change to this, so the
// table above is the only gate. op: "Add" | "Remove"; circleKey: which group
// circle (null = the default: Members).
// ---------------------------------------------------------------------------

const MEMBERISH = new Set(["owner", "admin", "moderator", "member"]);

function personId(ref) {
  if (typeof ref === "string") return ref.trim();
  if (ref && typeof ref === "object") return String(ref.id || ref.actorId || "").trim();
  return "";
}

export async function applyGroupActivity({ op, activity, groupId, circleKey }) {
  const fail = (error, status = 403) => ({ activity, error, status });

  const group = await Group.findOne({ id: groupId, deletedAt: null }).lean();
  if (!group) return fail("Group not found", 404);

  if (Array.isArray(activity.object)) return fail("One person at a time, please", 400);
  const targetId = personId(activity.object);
  if (!/^@[^@]+@[^@]+$/.test(targetId)) return fail(`${op}: who? (expected @user@domain)`, 400);

  const key = circleKey || "members";
  const roster = await groupRoster(group);
  const actorRole = roster.roleOf(activity.actorId);
  const targetRole = roster.roleOf(targetId);
  const action = actionForActivity(op, key, targetRole);
  if (!action) return fail("That isn't something you can do in a group", 400);

  // GROUPS ARE SERVER-ONLY FOR NOW (beta, 2026-11-24; see the Join
  // handler). Blocking or unblocking someone from another server is fine --
  // the list stays here and nothing is sent anywhere.
  const s = await getSettings();
  const localDomain = s?.domain || process.env.DOMAIN || "";
  const targetDomain = targetId.split("@").pop();
  if (targetDomain !== localDomain && action !== "block" && action !== "unblock") {
    return fail("Groups are open to this server's own members only for now.", 400);
  }

  activity.object = { id: targetId };
  activity.target = group.circles?.[key] || activity.target;
  const done = (extra = {}) => ({
    activity,
    circleId: activity.target,
    action,
    role: roster.roleOf(targetId),
    federate: false,
    ...extra,
  });

  // No-ops are answered, not refused (adding a member again, giving
  // someone the role they already have) -- but only to group staff.
  const nowRole = ROLE_AFTER[action];
  if ((action === "invite" && MEMBERISH.has(targetRole)) || (nowRole && nowRole === targetRole)) {
    if (canReviewGroup(actorRole)) return done({ added: false, removed: false, unchanged: true });
    return fail("You don't have permission to do that in this group");
  }

  const self = activity.actorId === targetId;
  if (!mayModerate({ action, actorRole, targetRole, self })) {
    if (targetRole === "owner") return fail("Nobody can do that to the group's owner");
    if (targetRole === "blocked" && action === "invite") return fail("They're blocked from this group; unblock them first", 400);
    return fail("You don't have permission to do that in this group");
  }

  switch (action) {
    case "remove":
    case "reject": {
      const removed = await removeFromGroup(group, targetId);
      return done({ removed: removed || action === "reject", role: "none" });
    }
    case "block": {
      const added = await blockFromGroup(group, targetId);
      return done({ added, role: "blocked" });
    }
    case "unblock": {
      const r = await pull(group.circles?.blocked, targetId);
      return done({ removed: (r.modifiedCount || 0) > 0, role: "none" });
    }
    case "makeAdmin":
    case "makeModerator":
    case "makeMember": {
      await setGroupRole(group, targetId, nowRole);
      if (!self && (RANK[nowRole] || 0) > (RANK[targetRole] || 0) && nowRole !== "member") {
        await notifyPromotion({ group, recipientId: targetId, actorId: activity.actorId, role: nowRole, activityId: activity.id });
      }
      return done({ added: true, role: nowRole });
    }
    case "approve":
    case "invite": {
      const member = await memberDoc(targetId);
      const r = await push(group.circles?.members, member);
      const added = (r.modifiedCount || 0) > 0;
      if (added) {
        await Group.updateOne({ id: group.id }, { $inc: { memberCount: 1 } });
        const u = await User.findOne({ id: targetId }).select("circles.groups").lean();
        if (u?.circles?.groups) {
          await push(u.circles.groups, {
            id: group.id,
            name: group.name || "",
            icon: group.icon || "",
            url: group.url || "",
            inbox: group.inbox || "",
            outbox: group.outbox || "",
            server: group.server || "",
          });
        }
      }
      const wasPending = (await pull(group.circles?.pending, targetId)).modifiedCount > 0;
      if (wasPending) {
        try {
          const recipient = await User.findOne({ id: targetId }).select("prefs").lean();
          if (recipient?.prefs?.notifications?.join_approved !== false) {
            await createNotification({
              type: "join_approved",
              recipientId: targetId,
              actorId: activity.actorId,
              objectId: group.id,
              objectType: "Group",
              activityId: activity.id,
              activityType: "Add",
              groupKey: `join_approved:${group.id}:${targetId}`,
            });
          }
        } catch (err) {
          console.error("Failed to create join_approved notification:", err.message);
        }
      }
      return done({ added, role: "member" });
    }
  }
  return fail("Unsupported group action", 400);
}
