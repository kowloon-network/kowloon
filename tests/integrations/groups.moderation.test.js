// Group moderation (2026-11-30): owners, admins and moderators manage their
// own group through ordinary Add/Remove activities, gated by ONE rules table
// (methods/groups/moderation.js). This suite checks the table from the
// outside with its own expectations, written out independently:
//
//   remove / block   owner -> admin, moderator, member
//                    admin -> moderator, member
//                    moderator -> member
//   makeAdmin        owner, admin -> moderator, member
//   makeModerator    owner, admin -> admin, member
//   makeMember       owner, admin -> admin, moderator
//   nobody acts on the owner; plain members can do none of it.
//
// Plus: a blocked person can't rejoin; a freshly promoted moderator can
// remove a member at once; a demoted admin loses their powers at once;
// stepping down yourself; remote targets; the member list's roles/actions;
// the pending and blocked lists' gates.
import { TestClient } from "../helpers/client.js";
import { User, Group, Circle, Notification } from "#schema";
import createActivity from "#methods/activities/create.js";
import { getServerSettings } from "#methods/settings/schemaHelpers.js";
import { groupRole } from "#methods/groups/moderation.js";

let domain;
const U = {};

async function mkUser(username) {
  const u = await User.create({
    id: `@${username}@${domain}`,
    username,
    email: `${username}@${domain}`,
    password: "pw",
    profile: { name: username },
  });
  return u.id;
}

async function act(activity) {
  return createActivity(activity);
}

async function mkGroup(owner, rsvpPolicy = "open") {
  const r = await act({
    type: "Create",
    objectType: "Group",
    actorId: owner,
    to: "@public",
    canReply: "@public",
    canReact: "@public",
    object: { type: "Group", name: "Mod test", summary: "x", rsvpPolicy, to: "@public" },
  });
  if (r.error) throw new Error("group create: " + r.error);
  return r.result?.created?.id || r.activity?.objectId;
}

async function join(actorId, groupId) {
  return act({ type: "Join", objectType: "Group", actorId, target: groupId });
}

// Put someone straight into a role (test setup, bypassing the rules).
async function giveRole(groupId, userId, role) {
  const g = await Group.findOne({ id: groupId }).lean();
  if (role === "none") return;
  const r = await join(userId, groupId);
  if (r.error) throw new Error("join: " + r.error);
  const key = role === "admin" ? "admins" : role === "moderator" ? "moderators" : null;
  if (key) {
    await Circle.updateOne(
      { id: g.circles[key], "members.id": { $ne: userId } },
      { $push: { members: { id: userId } } }
    );
  }
}

// Each action as the activity a client sends.
const ACTIVITY = {
  remove: (groupId, target) => ({ type: "Remove", to: groupId, object: target }),
  block: (groupId, target) => ({ type: "Add", to: groupId, target: "blocked", object: target }),
  makeAdmin: (groupId, target) => ({ type: "Add", to: groupId, target: "admins", object: target }),
  makeModerator: (groupId, target) => ({ type: "Add", to: groupId, target: "moderators", object: target }),
  makeMember: (groupId, target) => ({ type: "Remove", to: groupId, target: "admins", object: target }),
};

const EXPECT = {
  remove: { owner: ["admin", "moderator", "member"], admin: ["moderator", "member"], moderator: ["member"] },
  block: { owner: ["admin", "moderator", "member"], admin: ["moderator", "member"], moderator: ["member"] },
  makeAdmin: { owner: ["moderator", "member"], admin: ["moderator", "member"] },
  makeModerator: { owner: ["admin", "member"], admin: ["admin", "member"] },
  makeMember: { owner: ["admin", "moderator"], admin: ["admin", "moderator"] },
};
const RESULT_ROLE = { remove: "none", block: "blocked", makeAdmin: "admin", makeModerator: "moderator", makeMember: "member" };
const ROLES = ["owner", "admin", "moderator", "member"];

beforeAll(async () => {
  domain = getServerSettings().domain;
  for (const n of ["gmowner", "gmactor", "gmtarget", "gmother", "gmlate"]) U[n] = await mkUser(n);
});

describe("the permission table", () => {
  const cases = [];
  for (const action of Object.keys(ACTIVITY)) {
    for (const actorRole of ROLES) {
      for (const targetRole of ROLES) {
        if (actorRole === "owner" && targetRole === "owner") continue; // self
        // Giving someone the role they already have is a no-op, not a rule.
        if (RESULT_ROLE[action] === targetRole) continue;
        cases.push([action, actorRole, targetRole]);
      }
    }
  }

  test.each(cases)("%s: %s acting on %s", async (action, actorRole, targetRole) => {
    const owner = U.gmowner;
    const groupId = await mkGroup(owner);
    const actor = actorRole === "owner" ? owner : U.gmactor;
    const target = targetRole === "owner" ? owner : U.gmtarget;
    if (actorRole !== "owner") await giveRole(groupId, actor, actorRole);
    if (targetRole !== "owner") await giveRole(groupId, target, targetRole);
    expect(await groupRole(groupId, actor)).toBe(actorRole);
    expect(await groupRole(groupId, target)).toBe(targetRole);

    const allowed = (EXPECT[action][actorRole] || []).includes(targetRole);
    const r = await act({ ...ACTIVITY[action](groupId, target), actorId: actor });
    if (allowed) {
      expect(r.error).toBeUndefined();
      expect(await groupRole(groupId, target)).toBe(RESULT_ROLE[action]);
    } else {
      expect(r.error).toBeTruthy();
      expect(await groupRole(groupId, target)).toBe(targetRole);
    }
  });
});

describe("rules in practice", () => {
  test("a blocked person is out, and can't rejoin until unblocked", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmtarget, "moderator");
    const r = await act({ ...ACTIVITY.block(groupId, U.gmtarget), actorId: U.gmowner });
    expect(r.error).toBeUndefined();
    const g = await Group.findOne({ id: groupId }).lean();
    for (const k of ["members", "moderators", "admins", "pending"]) {
      expect(await Circle.exists({ id: g.circles[k], "members.id": U.gmtarget })).toBeFalsy();
    }
    expect(await Circle.exists({ id: g.circles.blocked, "members.id": U.gmtarget })).toBeTruthy();
    // ...and the group is gone from their own My Groups circle
    const tu = await User.findOne({ id: U.gmtarget }).lean();
    expect(await Circle.exists({ id: tu.circles.groups, "members.id": groupId })).toBeFalsy();

    const again = await join(U.gmtarget, groupId);
    expect(again.error).toMatch(/blocked/);

    // Can't be added back while blocked, either.
    const add = await act({ type: "Add", to: groupId, object: U.gmtarget, actorId: U.gmowner });
    expect(add.error).toBeTruthy();

    // A moderator may unblock; then they can join again.
    await giveRole(groupId, U.gmother, "moderator");
    const un = await act({ type: "Remove", to: groupId, target: "blocked", object: U.gmtarget, actorId: U.gmother });
    expect(un.error).toBeUndefined();
    expect(await groupRole(groupId, U.gmtarget)).toBe("none");
    expect((await join(U.gmtarget, groupId)).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmtarget)).toBe("member");
  });

  test("outsiders and pending requesters can be blocked too", async () => {
    const groupId = await mkGroup(U.gmowner, "approvalOnly");
    await join(U.gmtarget, groupId);
    expect(await groupRole(groupId, U.gmtarget)).toBe("pending");
    await giveRole(groupId, U.gmactor, "none");
    // a plain member (gmother) can't
    await act({ type: "Add", to: groupId, object: U.gmother, actorId: U.gmowner });
    expect((await act({ ...ACTIVITY.block(groupId, U.gmtarget), actorId: U.gmother })).error).toBeTruthy();
    expect((await act({ ...ACTIVITY.block(groupId, U.gmtarget), actorId: U.gmowner })).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmtarget)).toBe("blocked");
    expect((await act({ ...ACTIVITY.block(groupId, U.gmlate), actorId: U.gmowner })).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmlate)).toBe("blocked");
  });

  test("a newly promoted moderator can remove a member straight away", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmactor, "member");
    await giveRole(groupId, U.gmtarget, "member");
    expect((await act({ ...ACTIVITY.remove(groupId, U.gmtarget), actorId: U.gmactor })).error).toBeTruthy();
    expect((await act({ ...ACTIVITY.makeModerator(groupId, U.gmactor), actorId: U.gmowner })).error).toBeUndefined();
    expect((await act({ ...ACTIVITY.remove(groupId, U.gmtarget), actorId: U.gmactor })).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmtarget)).toBe("none");
    const g = await Group.findOne({ id: groupId }).lean();
    expect(g.memberCount).toBe(2); // owner + the new moderator
  });

  test("a demoted admin loses their powers at once", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmactor, "admin");
    await giveRole(groupId, U.gmtarget, "member");
    expect((await act({ ...ACTIVITY.makeMember(groupId, U.gmactor), actorId: U.gmowner })).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmactor)).toBe("member");
    expect((await act({ ...ACTIVITY.remove(groupId, U.gmtarget), actorId: U.gmactor })).error).toBeTruthy();
    expect((await act({ ...ACTIVITY.makeAdmin(groupId, U.gmactor), actorId: U.gmactor })).error).toBeTruthy();
    expect(await groupRole(groupId, U.gmtarget)).toBe("member");
  });

  test("admin -> moderator moves between circles (roles are exclusive)", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmtarget, "admin");
    expect((await act({ ...ACTIVITY.makeModerator(groupId, U.gmtarget), actorId: U.gmowner })).error).toBeUndefined();
    const g = await Group.findOne({ id: groupId }).lean();
    expect(await Circle.exists({ id: g.circles.admins, "members.id": U.gmtarget })).toBeFalsy();
    expect(await Circle.exists({ id: g.circles.moderators, "members.id": U.gmtarget })).toBeTruthy();
    expect(await Circle.exists({ id: g.circles.members, "members.id": U.gmtarget })).toBeTruthy();
  });

  test("stepping down yourself, but never up", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmactor, "admin");
    await giveRole(groupId, U.gmother, "member");
    expect((await act({ ...ACTIVITY.makeModerator(groupId, U.gmactor), actorId: U.gmactor })).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmactor)).toBe("moderator");
    expect((await act({ ...ACTIVITY.makeAdmin(groupId, U.gmactor), actorId: U.gmactor })).error).toBeTruthy();
    expect((await act({ ...ACTIVITY.makeMember(groupId, U.gmactor), actorId: U.gmactor })).error).toBeUndefined();
    expect(await groupRole(groupId, U.gmactor)).toBe("member");
    expect((await act({ ...ACTIVITY.makeModerator(groupId, U.gmother), actorId: U.gmother })).error).toBeTruthy();
    // The owner can't step down.
    expect((await act({ ...ACTIVITY.makeMember(groupId, U.gmowner), actorId: U.gmowner })).error).toBeTruthy();
    expect(await groupRole(groupId, U.gmowner)).toBe("owner");
  });

  test("leaving gives up a role", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmactor, "admin");
    const r = await act({ type: "Leave", objectType: "Group", actorId: U.gmactor, target: groupId });
    expect(r.error).toBeUndefined();
    expect(await groupRole(groupId, U.gmactor)).toBe("none");
  });

  test("people from other servers: refused, except block/unblock", async () => {
    const groupId = await mkGroup(U.gmowner);
    const remote = "@someone@remote.example";
    const inv = await act({ type: "Add", to: groupId, object: remote, actorId: U.gmowner });
    expect(inv.error).toMatch(/own members only/);
    const bl = await act({ ...ACTIVITY.block(groupId, remote), actorId: U.gmowner });
    expect(bl.error).toBeUndefined();
    expect(bl.federate).toBeFalsy(); // a block is never sent to their server
    expect(await groupRole(groupId, remote)).toBe("blocked");
  });

  test("a promotion is notified; a removal is not", async () => {
    const groupId = await mkGroup(U.gmowner);
    await giveRole(groupId, U.gmlate, "member");
    await Notification.deleteMany({ recipientId: U.gmlate });
    await act({ ...ACTIVITY.makeModerator(groupId, U.gmlate), actorId: U.gmowner });
    const n = await Notification.find({ recipientId: U.gmlate }).lean();
    expect(n).toHaveLength(1);
    expect(n[0].key).toBe("notif.text.groupMadeModerator");
    await act({ ...ACTIVITY.remove(groupId, U.gmlate), actorId: U.gmowner });
    expect(await Notification.countDocuments({ recipientId: U.gmlate })).toBe(1);
  });
});

describe("routes", () => {
  let groupId, ownerC, modC, memberC;
  beforeAll(async () => {
    groupId = await mkGroup(U.gmowner, "approvalOnly");
    // approvalOnly: put people in directly
    for (const id of [U.gmactor, U.gmtarget]) {
      await act({ type: "Add", to: groupId, object: id, actorId: U.gmowner });
    }
    await act({ ...ACTIVITY.makeModerator(groupId, U.gmactor), actorId: U.gmowner });
    await join(U.gmlate, groupId); // pending
    await act({ ...ACTIVITY.block(groupId, U.gmother), actorId: U.gmowner });
    const base = global.__TEST_BASE_URL__;
    ownerC = new TestClient({ baseURL: base });
    modC = new TestClient({ baseURL: base });
    memberC = new TestClient({ baseURL: base });
    await ownerC.login("gmowner", "pw");
    await modC.login("gmactor", "pw");
    await memberC.login("gmtarget", "pw");
  });

  const path = (p) => `/groups/${encodeURIComponent(groupId)}/${p}`;

  test("members carry roles, and each viewer gets only their own actions", async () => {
    const own = await ownerC.request(path("members"));
    expect(own.status).toBe(200);
    expect(own.json.viewerRole).toBe("owner");
    expect(own.json.viewerCanReview).toBe(true);
    const byId = Object.fromEntries(own.json.members.map((m) => [m.id, m]));
    expect(own.json.members[0].id).toBe(U.gmowner);
    expect(byId[U.gmowner].role).toBe("owner");
    expect(byId[U.gmowner].actions).toEqual([]);
    expect(byId[U.gmactor].role).toBe("moderator");
    expect(byId[U.gmactor].actions).toEqual(["makeAdmin", "makeMember", "remove", "block"]);
    expect(byId[U.gmtarget].actions).toEqual(["makeAdmin", "makeModerator", "remove", "block"]);

    const mod = await modC.request(path("members"));
    const m2 = Object.fromEntries(mod.json.members.map((m) => [m.id, m]));
    expect(mod.json.viewerRole).toBe("moderator");
    expect(m2[U.gmtarget].actions).toEqual(["remove", "block"]);
    expect(m2[U.gmactor].actions).toEqual(["makeMember"]); // step down
    expect(m2[U.gmowner].actions).toEqual([]);

    const mem = await memberC.request(path("members"));
    expect(mem.json.viewerCanReview).toBe(false);
    expect(mem.json.members.every((m) => m.actions.length === 0)).toBe(true);

    const anon = await new TestClient({ baseURL: global.__TEST_BASE_URL__ }).request(path("members"));
    expect(anon.status).toBe(200);
    expect(anon.json.members[0].actions).toBeUndefined();
  });

  test("pending and blocked lists: owner and moderators yes, members no", async () => {
    for (const c of [ownerC, modC]) {
      const p = await c.request(path("pending"));
      expect(p.status).toBe(200);
      expect(p.json.pending.map((x) => x.id)).toContain(U.gmlate);
      const b = await c.request(path("blocked"));
      expect(b.status).toBe(200);
      expect(b.json.blocked.map((x) => x.id)).toContain(U.gmother);
    }
    expect((await memberC.request(path("pending"))).status).toBe(403);
    expect((await memberC.request(path("blocked"))).status).toBe(403);
  });

  test("a moderator approves a request over HTTP; a member gets 403 trying", async () => {
    const denied = await memberC.postOutbox({ type: "Remove", to: groupId, object: U.gmactor });
    expect(denied.status).toBe(403);
    const ok = await modC.postOutbox({ type: "Add", to: groupId, object: U.gmlate });
    expect(ok.status).toBe(200);
    expect(await groupRole(groupId, U.gmlate)).toBe("member");
  });
});
