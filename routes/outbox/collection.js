// routes/outbox/collection.js
// GET /outbox
//
// Three modes:
//   Batch-pull S2S (from= AND to= present): Remote server fetches content for specific local users.
//     Returns items array + recipients array mapping each item to the to-users who should see it.
//     Used by pullFromRemote() on remote servers.
//   Legacy S2S pull (from= only): Remote server fetches public content by local authors.
//     Returns FeedItems. Kept for backwards compatibility.
//   Public firehose (no from): Human-readable ActivityStreams activity feed (unauthenticated).

import route from "../utils/route.js";
import { Activity, Circle, FeedItems, Group, Page, Post, Reply, User } from "#schema";
import { getSetting } from "#methods/settings/cache.js";
import verifyHttpSignature from "#methods/federation/verifyHttpSignature.js";
import { isDefederated, isPersonBlocked } from "#methods/moderation/federationPolicy.js";

// A bare-server from entry looks like "@kwln2.local" (one @ at position 0, no second @)
// A user from entry looks like "@alice@kwln2.local" (two @s)
function isServerEntry(id) {
  return id.startsWith("@") && !id.slice(1).includes("@");
}

export default route(
  async ({ req, query, set, setStatus }) => {
    const domain = getSetting("domain");
    const base = `https://${domain}/outbox`;
    const limit = Math.min(Math.max(1, parseInt(query.limit, 10) || 20), 100);

    // -------------------------------------------------------------------------
    // Batch-pull S2S mode: ?from= AND ?to= both present
    // -------------------------------------------------------------------------
    if (query.from && query.to) {
      // SECURITY (2026-11-09): this mode returns circle-addressed posts and
      // reveals circle membership, so it must only ever answer a SERVER, and
      // only about that server's own users. It used to be fully
      // unauthenticated with caller-chosen `to` -- anyone could list a
      // user's circle-only posts by naming the people in the circle.
      //   - require a valid HTTP signature (pullFromRemote signs its GET)
      //   - `to` is limited to accounts on the signer's domain
      //   - `from` is limited to OUR accounts / our bare server entry
      const sig = await verifyHttpSignature(req, {});
      if (!sig.ok) {
        setStatus(401);
        set("error", sig.error || "Signature required");
        return;
      }
      let signerDomain = null;
      try { signerDomain = new URL(sig.keyId).hostname.toLowerCase(); } catch (_) {}
      const ownDomain = String(domain || "").toLowerCase();
      const domainOf = (id) => id.slice(id.lastIndexOf("@") + 1).toLowerCase();
      const asStrings = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && x.includes("@"));
      if (!signerDomain || signerDomain === ownDomain) {
        setStatus(403);
        set("error", "Invalid signer");
        return;
      }
      // A defederated server reads nothing; people on our Blocked list are
      // dropped from `to` (methods/moderation/federationPolicy.js).
      if (await isDefederated(signerDomain)) {
        setStatus(403);
        set("error", "This server is not federating with your server");
        return;
      }
      const froms = asStrings(query.from).filter((f) => domainOf(f) === ownDomain);
      const tos = [];
      for (const t of asStrings(query.to)) {
        if (domainOf(t) === signerDomain && !(await isPersonBlocked(t))) tos.push(t);
      }
      if (froms.length === 0 || tos.length === 0) {
        set("@context", "https://www.w3.org/ns/activitystreams");
        set("type", "OrderedCollection");
        set("id", base);
        set("totalItems", 0);
        set("items", []);
        set("recipients", []);
        set("tombstones", []);
        return;
      }
      const sinceRaw = typeof query.since === "string" ? new Date(query.since) : null;
      const since = sinceRaw && !isNaN(sinceRaw) ? sinceRaw : null;
      // `before` (publishedAt of the oldest item on the previous page, i.e.
      // our `next`) lets the puller page backwards through a window larger
      // than `limit`. $lte, not $lt: items sharing the boundary timestamp
      // aren't skipped; the puller dedupes the repeated boundary item.
      const beforeRaw = typeof query.before === "string" ? new Date(query.before) : null;
      const before = beforeRaw && !isNaN(beforeRaw) ? beforeRaw : null;
      // "Changed since": published OR edited since then, so edits to items
      // the puller already has reach it too (updatedAt is FeedItems'
      // timestamp, bumped by every edit). `before` pages by publishedAt.
      const windowClauses = [];
      if (since) {
        windowClauses.push({ $or: [{ publishedAt: { $gte: since } }, { updatedAt: { $gte: since } }] });
      }
      if (before) windowClauses.push({ publishedAt: { $lte: before } });

      const serverFroms = froms.filter(isServerEntry);
      // Groups are server-only for now (beta, 2026-11-24; see the Join
      // handler): group posts are never handed to another server. Step 4
      // below stays for when cross-server groups come back.
      const groupFroms = [];
      const userFroms = froms.filter((f) => !isServerEntry(f) && !f.startsWith("group:"));

      const baseFilter = {
        tombstoned: { $ne: true },
        objectType: { $nin: ["Group", "Circle"] },
        ...(windowClauses.length ? { $and: windowClauses } : {}),
      };

      // Find circles owned by userFrom users that contain any to users.
      // This gives us two things:
      //   - which to users "follow" each from user (are in any of their circles)
      //   - which to users are in each specific circle (for circle-addressed posts)
      const circles =
        userFroms.length > 0
          ? await Circle.find({
              actorId: { $in: userFroms },
              "members.id": { $in: tos },
            }).lean()
          : [];

      // circleMembers: { circleId → Set of to-user ids }
      const circleMembers = {};

      for (const circle of circles) {
        for (const member of circle.members) {
          if (tos.includes(member.id)) {
            if (!circleMembers[circle.id]) circleMembers[circle.id] = new Set();
            circleMembers[circle.id].add(member.id);
          }
        }
      }

      // 1. Public posts from user from entries
      //    Recipients = to users who are in any of that author's circles
      const userPublicItems =
        userFroms.length > 0
          ? await FeedItems.find({
              ...baseFilter,
              actorId: { $in: userFroms },
              to: "public",
            })
              .sort({ publishedAt: -1 })
              .limit(limit)
              .lean()
          : [];

      // 2. Public posts from bare-server from entries
      //    Recipients = all to users (kwln1 is responsible for only including
      //    users who have the server entry in one of their circles).
      //    Query by originDomain (bare domain string, e.g. "kowloon.network") rather than
      //    server (which stores the actorId URL "https://kowloon.network/server" for local records).
      const serverDomains = serverFroms.map((f) => f.slice(1)); // "@domain" -> "domain"
      const serverPublicItems =
        serverFroms.length > 0
          ? await FeedItems.find({
              ...baseFilter,
              originDomain: { $in: serverDomains },
              to: "public",
            })
              .sort({ publishedAt: -1 })
              .limit(limit)
              .lean()
          : [];

      // 3. Circle-addressed posts from user from entries
      //    FeedItems stores to:"audience" for these — must look up Post.to for the circle ID
      const circleIds = Object.keys(circleMembers);
      let circleItems = [];
      const postToCircleMap = {}; // { postId → circleId }

      if (circleIds.length > 0) {
        const posts = await Post.find({
          actorId: { $in: userFroms },
          to: { $in: circleIds },
          deletedAt: null,
          ...(since ? { $or: [{ createdAt: { $gte: since } }, { updatedAt: { $gte: since } }] } : {}),
        })
          .select("id to")
          .lean();

        for (const p of posts) postToCircleMap[p.id] = p.to;

        const postIds = Object.keys(postToCircleMap);
        if (postIds.length > 0) {
          circleItems = await FeedItems.find({
            id: { $in: postIds },
            tombstoned: { $ne: true },
            ...(before ? { publishedAt: { $lte: before } } : {}),
          })
            .sort({ publishedAt: -1 })
            .limit(limit)
            .lean();
        }
      }

      // 4. Posts in groups named in `from` (group ids, "group:x@ourdomain").
      //    Recipients = `to` users who are members of that group -- we know
      //    the membership, the puller doesn't. Previously group ids were
      //    treated as authors and matched nothing.
      const groupMembers = {}; // groupId -> Set of to-user ids
      let groupItems = [];
      if (groupFroms.length > 0) {
        const groups = await Group.find({ id: { $in: groupFroms }, deletedAt: null })
          .select("id circles.members")
          .lean();
        const membersCircleIds = groups.map((g) => g.circles?.members).filter(Boolean);
        const memberCircles = membersCircleIds.length
          ? await Circle.find({ id: { $in: membersCircleIds }, "members.id": { $in: tos } })
              .select("id members.id")
              .lean()
          : [];
        const byCircle = new Map(memberCircles.map((c) => [c.id, c]));
        for (const g of groups) {
          const c = byCircle.get(g.circles?.members);
          const set = new Set((c?.members || []).map((m) => m.id).filter((id) => tos.includes(id)));
          if (set.size) groupMembers[g.id] = set;
        }
        const memberGroupIds = Object.keys(groupMembers);
        if (memberGroupIds.length) {
          groupItems = await FeedItems.find({ ...baseFilter, group: { $in: memberGroupIds } })
            .sort({ publishedAt: -1 })
            .limit(limit)
            .lean();
        }
      }

      // Build deduplicated item map: itemId → { item, recipients: Set }
      const itemMap = new Map();

      const addToMap = (item, recipientIterable) => {
        if (itemMap.has(item.id)) {
          for (const r of recipientIterable) {
            itemMap.get(item.id).recipients.add(r);
          }
        } else {
          itemMap.set(item.id, { item, recipients: new Set(recipientIterable) });
        }
      };

      for (const item of userPublicItems) {
        addToMap(item, tos);
      }

      for (const item of serverPublicItems) {
        addToMap(item, tos);
      }

      for (const item of circleItems) {
        const circleId = postToCircleMap[item.id];
        const members = circleMembers[circleId];
        if (members?.size > 0) addToMap(item, members);
      }

      for (const item of groupItems) {
        const members = groupMembers[item.group];
        if (members?.size > 0) addToMap(item, members);
      }

      // Sort newest first and cut to `limit`. Each sub-query above is
      // limited separately, so the merged list can exceed `limit`; returning
      // all of it would make `next` (oldest returned) jump past items a
      // sub-query cut off. The true newest-`limit` of the union is always
      // within the union of each sub-query's newest-`limit`.
      const page = [...itemMap.values()]
        .sort((a, b) => new Date(b.item.publishedAt) - new Date(a.item.publishedAt))
        .slice(0, limit);

      // An author who has blocked one of our members gets no copy to them:
      // drop that member from the item's recipients; items left with nobody
      // are dropped below. Applies to every kind of item (public, circle, server, group).
      if (page.length) {
        const authors = [...new Set(page.map(({ item }) => item.actorId).filter(Boolean))];
        const authorDocs = authors.length
          ? await User.find({ id: { $in: authors } }).select("id circles.blocked").lean()
          : [];
        const blockedCircleIds = authorDocs.map((u) => u.circles?.blocked).filter(Boolean);
        const blockedCircles = blockedCircleIds.length
          ? await Circle.find({ id: { $in: blockedCircleIds }, "members.id": { $in: tos } })
              .select("id members.id")
              .lean()
          : [];
        if (blockedCircles.length) {
          const byCircle = new Map(blockedCircles.map((c) => [c.id, c]));
          const blockedBy = new Map(); // authorId -> Set of our members they blocked
          for (const u of authorDocs) {
            const c = byCircle.get(u.circles?.blocked);
            if (c) blockedBy.set(u.id, new Set(c.members.map((m) => m.id)));
          }
          for (const entry of page) {
            const blocked = blockedBy.get(entry.item.actorId);
            if (!blocked) continue;
            for (const r of blocked) entry.recipients.delete(r);
          }
        }
      }

      // `next` and `pageSize` describe the page BEFORE that filter, so the
      // puller keeps paging when items were dropped (a short page would read
      // as "the end" and older items would be skipped for good).
      const sorted = page.filter((e) => e.recipients.size > 0);

      const items = sorted.map(({ item }) => item);
      const recipients = sorted.map(({ item, recipients }) => ({
        itemId: item.id,
        to: [...recipients],
      }));

      // Recently-DELETED items so the puller can purge its cached copies —
      // the other half of "what changed since your last pull". Only meaningful
      // on an incremental (since) pull; a first pull has nothing cached to
      // remove. Bounded by the same GC retention window: tombstones older than
      // gcRetentionDays are already hard-purged, so a puller absent longer than
      // that just won't hear about those deletions (acceptable edge).
      let tombstones = [];
      // First page only -- later (`before`) pages would just repeat them.
      if (since && !before) {
        const tombOr = [];
        if (userFroms.length) tombOr.push({ actorId: { $in: userFroms } });
        for (const s of serverFroms) {
          const dom = s.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          tombOr.push({ actorId: { $regex: `@${dom}$`, $options: "i" } });
        }
        // Posts in the requested groups (a group post's `to` is the group).
        const memberGroupIds = Object.keys(groupMembers);
        if (tombOr.length || memberGroupIds.length) {
          const postOr = [...tombOr];
          if (memberGroupIds.length) postOr.push({ to: { $in: memberGroupIds } });
          // Replies and Pages are cached by pullers too, so their deletions
          // count -- not just Posts.
          const [posts, replies, pages] = await Promise.all([
            Post.find({ deletedAt: { $gte: since }, $or: postOr }).select("id").lean(),
            tombOr.length
              ? Reply.find({ deletedAt: { $gte: since }, $or: tombOr }).select("id").lean()
              : [],
            tombOr.length
              ? Page.find({ deletedAt: { $gte: since }, $or: tombOr }).select("id").lean()
              : [],
          ]);
          tombstones = [...posts, ...replies, ...pages].map((d) => d.id);

          // Posts NARROWED since the last pull (e.g. public -> a circle, or
          // -> only me): the puller may hold a public copy, so tell it to drop
          // that copy -- unless this very pull re-delivers the post to its
          // users (then the fresh item replaces the copy). Without this a
          // narrowed post stayed public on every peer (2026-11-29 audit).
          if (tombOr.length) {
            const delivered = new Set(items.map((it) => it.id));
            const narrowed = await Post.find({
              updatedAt: { $gte: since },
              deletedAt: null,
              to: { $ne: "@public" },
              $or: tombOr,
            })
              .select("id")
              .lean();
            for (const d of narrowed) if (!delivered.has(d.id)) tombstones.push(d.id);
          }
        }
      }

      set("@context", "https://www.w3.org/ns/activitystreams");
      set("type", "OrderedCollection");
      set("id", base);
      set("totalItems", items.length);
      set("items", items);
      set("recipients", recipients);
      set("tombstones", tombstones);
      set("pageSize", page.length);
      if (page.length > 0) {
        set("next", new Date(page[page.length - 1].item.publishedAt).toISOString());
      }
      return;
    }

    // -------------------------------------------------------------------------
    // Legacy S2S pull mode: ?from= present, no ?to=
    // -------------------------------------------------------------------------
    if (query.from) {
      const authors = Array.isArray(query.from) ? query.from : [query.from];
      const types = query.type
        ? Array.isArray(query.type)
          ? query.type
          : [query.type]
        : [];

      const itemsQuery = {
        actorId: { $in: authors },
        to: "public",
        tombstoned: { $ne: true },
        objectType: { $nin: ["Group", "Circle"] },
      };

      if (query.since) {
        itemsQuery.publishedAt = { $gte: new Date(query.since) };
      }
      if (types.length > 0) {
        itemsQuery.type = { $in: types };
      }

      const items = await FeedItems.find(itemsQuery)
        .sort({ publishedAt: -1 })
        .limit(limit)
        .lean();

      set("@context", "https://www.w3.org/ns/activitystreams");
      set("type", "OrderedCollection");
      set("id", base);
      set("totalItems", items.length);
      set("orderedItems", items);
      if (items.length > 0) {
        set("next", new Date(items[items.length - 1].publishedAt).toISOString());
      }
      return;
    }

    // -------------------------------------------------------------------------
    // Public firehose mode (no from)
    // -------------------------------------------------------------------------
    // Unauthenticated, so it must stay cheap: createdAt `before` cursor
    // (backed by the {to,createdAt} / {"object.to",createdAt} indexes in
    // schema/Activity.js) and no countDocuments. `page` still works but is
    // capped -- deep skip() is the expensive part; use `next` instead.
    const MAX_PAGE = 20;
    const page = Math.min(MAX_PAGE, Math.max(1, parseInt(query.page, 10) || 1));
    const beforeRaw = typeof query.before === "string" ? new Date(query.before) : null;
    const before = beforeRaw && !isNaN(beforeRaw) ? beforeRaw : null;
    const skip = before ? 0 : (page - 1) * limit;

    const filter = {
      deletedAt: null,
      $or: [{ to: "@public" }, { "object.to": "@public" }],
    };

    const created = {};
    if (query.since) {
      const sinceDate = new Date(query.since);
      if (!isNaN(sinceDate)) created.$gte = sinceDate;
    }
    if (before) created.$lt = before;
    if (Object.keys(created).length) filter.createdAt = created;
    if (typeof query.type === "string") {
      filter.type = query.type;
    }

    const rawDocs = await Activity.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    // The stored activity embeds the object as it was when posted. Only
    // serve a Create/Update whose object is STILL public and not deleted
    // (2026-11-29 audit: deleted and later-narrowed posts stayed readable
    // here). Deletes and other activity types pass through -- peers need
    // the tombstones.
    const contentIds = rawDocs
      .filter((d) => (d.type === "Create" || d.type === "Update") && d.objectId)
      .map((d) => d.objectId);
    const stillPublic = contentIds.length
      ? new Set(
          (await FeedItems.find({ id: { $in: contentIds }, to: "public", tombstoned: { $ne: true } })
            .select("id")
            .lean()).map((f) => f.id)
        )
      : new Set();
    const docs = rawDocs.filter(
      (d) => !((d.type === "Create" || d.type === "Update") && d.objectId) || stillPublic.has(d.objectId)
    );

    // totalItems is intentionally omitted (was a full countDocuments on
    // every unauthenticated request).
    set("@context", "https://www.w3.org/ns/activitystreams");
    set("type", "OrderedCollectionPage");
    set("id", before ? `${base}?before=${encodeURIComponent(before.toISOString())}` : `${base}?page=${page}`);
    set("partOf", base);
    set("orderedItems", docs);
    if (rawDocs.length === limit) {
      const cursor = new Date(rawDocs[rawDocs.length - 1].createdAt).toISOString();
      set("nextCursor", cursor);
      set("next", `${base}?before=${encodeURIComponent(cursor)}&limit=${limit}`);
    }
  },
  { allowUnauth: true }
);
