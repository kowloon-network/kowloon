import { Group, Circle, User } from "#schema";
import getObjectById from "#methods/core/getObjectById.js";
import getSettings from "#methods/settings/get.js";
import isServerAdmin from "#methods/auth/isServerAdmin.js";
import { isServerModerator } from "#methods/auth/staffPolicy.js";
import { applyGroupActivity, circleKeyOf, CIRCLE_KEYS } from "#methods/groups/moderation.js";
import toMember from "#methods/parse/toMember.js";
import pullFromRemote from "#methods/federation/pullFromRemote.js";
import { isDefederated } from "#methods/moderation/federationPolicy.js";
import fetchRemoteServerProfile from "#methods/federation/fetchRemoteServerProfile.js";
import { getServerActor } from "#methods/settings/schemaHelpers.js";
import regenerateCircleIcon from "#methods/circles/regenerateCircleIcon.js";
import { revokeGrantsForDomain } from "#methods/oauth/tokens.js";

export default async function Add(activity) {
  try {
    let settings = await getSettings();

    // A group's circles (admins, moderators, members, blocked, pending) are
    // all changed through methods/groups/moderation.js, whose rules table is
    // the only gate. Addressed either as { to: groupId, target?: circle id or
    // circle name } or (legacy) { target: <a group circle id> }.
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
      return applyGroupActivity({ op: "Add", activity, groupId: activity.to, circleKey });
    }

    // Legacy pattern: target = circle ID
    if (!activity.target)
      return { activity, error: "No target Circle specified" };
    if (!activity.target.startsWith("circle:"))
      return { activity, error: "Invalid target Circle" };

    const targetCircle = await Circle.findOne({ id: activity.target });
    if (!targetCircle) return { activity, error: "Target circle not found" };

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
        op: "Add",
        activity,
        groupId: ownerId,
        circleKey: circleKeyOf(group, activity.target),
      });
    }

    switch (ownerType) {
      case "User":
        if (activity.actorId !== targetCircle.actorId)
          return { activity, error: "You are not the owner of this circle" };
        break;
      case "Server":
        if (targetCircle.actorId != settings.actorId)
          return { activity, error: "Cannot update remote server Circles" };
        // Server-owned circles are admin-only. The server's Blocked and
        // Defederated lists are refused here even for admins: they go
        // through Moderation (routes/admin/blocklist.js), which handles
        // bans, visitor sign-outs and server status.
        // Moderators manage the server's ordinary circles too, but not its
        // System ones (admins, moderators, block lists).
        if (
          !(await isServerAdmin(activity.actorId)) &&
          !(targetCircle.type !== "System" && (await isServerModerator(activity.actorId)))
        )
          return { activity, error: "You are not a server admin" };
        if ([settings.blockedCircle, settings.defederatedCircle].includes(activity.target))
          return { activity, error: "Use Moderation to change the server's block lists" };
        break;
      default:
        return { activity, error: "Unsupported circle owner type" };
    }

    // Normalize the "user to add" so we accept:
    //  1) "@user@domain" (actorId string)
    //  2) { actorId: "@user@domain" }
    //  3) DB id / full object (legacy paths)
    async function resolveActorToMember(ref) {
      // String case
      if (typeof ref === "string") {
        const s = ref.trim();

        // Bare server entry: "@domain" (one @ at start, no second @).
        // Lightweight member (no inbox/outbox), but pull the server's profile
        // icon + name so a circle can inherit it — local from settings, remote
        // via fetchRemoteServerProfile (GET /profile, cached in FederatedServer).
        if (/^@[^@]+$/.test(s)) {
          const domain = s.slice(1);
          let name = domain;
          let icon = "";
          let url = `https://${domain}`;
          try {
            const ourDomain = settings?.domain || process.env.DOMAIN || "";
            if (domain.toLowerCase() === String(ourDomain).toLowerCase()) {
              const actor = getServerActor();
              icon = actor?.icon || "";
              name = actor?.name || domain;
            } else {
              const { server } = await fetchRemoteServerProfile(domain);
              if (server) {
                icon = server.icon || "";
                name = server.name || domain;
                url = server.url || url;
              }
            }
          } catch {
            // best-effort — fall back to the lightweight member
          }
          return { id: s, name, icon, inbox: "", outbox: "", url, server: s };
        }

        if (/^@[^@]+@[^@]+$/.test(s)) {
          // Try local User first — skip stale records with no useful data
          const u = await User.findOne({ id: s }).lean();
          if (u && (u.inbox || u.name || u.profile?.name)) return toMember(u);

          // Remote actor: fetch via getObjectById (tries /resolve then /users/:username)
          try {
            const result = await getObjectById(s, { hydrateRemoteIntoDB: false });
            if (result?.object) {
              const a = result.object;
              const [, username, domain] = s.match(/^@([^@]+)@(.+)$/) || [];
              return {
                id: s,
                name: a.name || a.profile?.name || a.preferredUsername || username || "",
                icon: a.icon?.url || a.icon || a.profile?.icon || "",
                inbox: a.inbox || (domain && username ? `https://${domain}/users/${username}/inbox` : ""),
                outbox: a.outbox || (domain && username ? `https://${domain}/users/${username}/outbox` : ""),
                url: a.url || (domain && username ? `https://${domain}/users/${username}` : ""),
                server: `@${domain || ""}`,
              };
            }
          } catch {
            // Fall through to minimal fallback
          }

          // Minimal fallback: construct from known ID format
          const [, username, domain] = s.match(/^@([^@]+)@(.+)$/) || [];
          if (username && domain) {
            return {
              id: s,
              name: username,
              icon: "",
              inbox: `https://${domain}/users/${username}/inbox`,
              outbox: `https://${domain}/users/${username}/outbox`,
              url: `https://${domain}/users/${username}`,
              server: `@${domain}`,
            };
          }
        }
        // not an actorId string → treat as DB id / other resolvable id
        const o = await getObjectById(s);
        return toMember(o?.object || o);
      }

      // Object case
      if (ref && typeof ref === "object") {
        if (
          typeof ref.actorId === "string" &&
          /^@[^@]+@[^@]+$/.test(ref.actorId)
        ) {
          return resolveActorToMember(ref.actorId);
        }
        // If it already looks like a User/Actor object, let toMember handle it
        return toMember(ref);
      }

      return null;
    }

    // Support array or single object — resolve all in parallel
    const objects = Array.isArray(activity.object) ? activity.object : [activity.object];
    const resolved = (await Promise.all(objects.map(resolveActorToMember))).filter(Boolean);

    if (resolved.length === 0) return { activity, error: "Add: no valid members resolved" };

    // Nobody from a defederated server goes in a circle -- that would start
    // pulling from it -- except a person's own Blocked/Muted circles and the
    // server's own lists (methods/moderation/federationPolicy.js).
    const fromDefederated = [];
    for (const m of resolved) {
      if (m?.id && (await isDefederated(m.id))) fromDefederated.push(m.id);
    }
    if (fromDefederated.length && ownerType !== "Server") {
      let suppressing = false;
      if (ownerType === "User") {
        const o = await User.findOne({ id: ownerId }).select("circles.blocked circles.muted").lean();
        suppressing = activity.target === o?.circles?.blocked || activity.target === o?.circles?.muted;
      }
      if (!suppressing) {
        return {
          activity,
          error: "This server has defederated from theirs, so they can't be added to a circle.",
        };
      }
    }

    // Dedupe the submitted list itself (the same id twice in one Add used to
    // be pushed twice), then push each member with a per-id $ne guard so a
    // concurrent Add can't double-insert between a read and the $push.
    const seenIds = new Set();
    const uniqueResolved = resolved.filter((m) => {
      if (!m?.id || seenIds.has(m.id)) return false;
      seenIds.add(m.id);
      return true;
    });

    // Normalize activity.object for downstream code
    activity.object = resolved.length === 1 ? resolved[0] : resolved;

    const toAdd = [];
    for (const m of uniqueResolved) {
      const r = await Circle.updateOne(
        { id: activity.target, "members.id": { $ne: m.id } },
        { $push: { members: m }, $inc: { memberCount: 1 } }
      );
      if ((r.modifiedCount || 0) > 0) toAdd.push(m);
    }
    const res = { modifiedCount: toAdd.length };

    // Playlist-style icon inheritance: a user-created circle that still shows
    // the generic default icon adopts the first added member's icon (person or
    // server) — like a playlist taking its first track's cover. It stays the
    // generic icon until a member with an icon exists, and we never overwrite a
    // user-chosen icon or touch System circles.
    if (
      ownerType === "User" &&
      targetCircle.type !== "System" &&
      (res.modifiedCount || 0) > 0
    ) {
      const isDefaultIcon = (v) => !v || /\/images\/circle\.svg$/.test(v);
      if (isDefaultIcon(targetCircle.icon)) {
        const fresh = await Circle.findOne({ id: activity.target })
          .select("members icon")
          .lean();
        const firstWithIcon = (fresh?.members || []).find((m) => m.icon);
        if (isDefaultIcon(fresh?.icon) && firstWithIcon?.icon) {
          await Circle.updateOne(
            { id: activity.target },
            { $set: { icon: firstWithIcon.icon } }
          );
        }
      }
    }

    // Federate to any remote members that were actually added
    const localDomain = settings?.domain || process.env.DOMAIN || "";
    const remoteMembers = toAdd.filter((m) => {
      const domain =
        m?.server?.replace(/^@/, "") ||
        (m?.id?.match(/^@[^@]+@(.+)$/) || [])[1] ||
        "";
      return m?.id && domain && domain !== localDomain;
    });

    // NOTE: federation recipients for remote members are carried in the
    // `federation` target below (getMultiFederationTargets) — NOT by overwriting
    // `activity.to`. `to` is a String on the Activity schema, so assigning an
    // array of member IDs (adding 2+ remote members at once) failed to persist
    // with "Cast to string failed ... at path to".

    // Immediately pull recent content for newly added remote entities in
    // user-owned circles. Fire-and-forget — the worker handles retries.
    // Skip entirely for Blocked/Muted: pulling content from a server you're
    // trying to keep out is pointless (and for Blocked, actively wrong).
    let isSuppressedCircle = false;
    if (ownerType === "User" && remoteMembers.length > 0) {
      const owner = await User.findOne({ id: ownerId }).select("circles.blocked circles.muted").lean();
      isSuppressedCircle =
        activity.target === owner?.circles?.blocked || activity.target === owner?.circles?.muted;

      // Blocking a whole server (bare "@domain" added to your own Blocked
      // circle — see ServerMoreMenu.jsx) also cuts off any OAuth grant
      // you've given that domain to act as you (see methods/oauth/tokens.js).
      // Muting doesn't — mute is a read-side filter, not a trust decision.
      if (activity.target === owner?.circles?.blocked) {
        const blockedDomains = remoteMembers
          .filter((m) => /^@[^@]+$/.test(m.id))
          .map((m) => m.id.slice(1));
        for (const domain of blockedDomains) {
          revokeGrantsForDomain({ userId: activity.actorId, clientDomain: domain }).catch(() => {});
        }
      }
    }
    if (ownerType === "User" && remoteMembers.length > 0 && !isSuppressedCircle) {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      for (const member of remoteMembers) {
        const isServer = /^@[^@]+$/.test(member.id);
        const remoteDomain = isServer
          ? member.id.slice(1)
          : (member.id.match(/^@[^@]+@(.+)$/) || [])[1];
        if (!remoteDomain) continue;
        pullFromRemote({
          remoteDomain,
          from: [member.id],
          to: [activity.actorId],
          since,
          limit: 100,
        }).catch(() => {});
      }
    }

    // Refresh the auto-generated mosaic icon for user Circles whose membership
    // just changed. Fire-and-forget; self-guards on eligibility (skips custom
    // icons, System circles, remote shadows).
    if (ownerType === "User" && (res.modifiedCount || 0) > 0) {
      regenerateCircleIcon(activity.target).catch(() => {});
    }

    // PRIVACY: an Add to a person's or the server's circle is never sent
    // anywhere -- the person is never told, and their server must never learn
    // which circle they're in (memory: feedback_no_follow_notifications).
    // Group circles are handled above (methods/groups/moderation.js) and,
    // with groups server-only for beta, don't federate either. Delivering a
    // group approval to a remote member's server (getMultiFederationTargets)
    // comes back with cross-server groups. Before 2026-11-30 a block of a
    // remote person from a group pushed the Add to their server.
    const federateAdd = false;
    let federation;

    return {
      activity,
      circleId: activity.target,
      added: (res.modifiedCount || 0) > 0,
      addedCount: toAdd.length,
      federate: federateAdd,
      federation,
    };
  } catch (err) {
    return { activity, error: err?.message || String(err) };
  }
}
