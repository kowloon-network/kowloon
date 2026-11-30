// methods/discover/feed.js -- the Discover FEED (GET /discover/feed).
//
// A mostly-random, seeded mix of things the viewer is NOT already reading:
// public (and, for local members, server-only) posts from this server, cached
// public posts from other Kowloon servers, groups, circles, people, media rows
// and the admins' curated picks. Owner decisions: memory
// project_discover_feed_redesign.md; build spec 2026-11-30.
//
// How it works
//   1. Viewer state (fresh every request): who they already read, what they
//      joined, who they blocked/muted, the server's own block lists.
//   2. Pools (bounded, newest first, all created/published <= anchor so they
//      don't move while someone pages): local posts, remote posts, groups,
//      circles, people, picks.
//   3. Layout: every pool is shuffled with ONE mulberry32 stream seeded by
//      `seed`, then pages are dealt from the shuffled queues by a fixed
//      template. The whole sequence of pages is built at once (pools are
//      bounded, so it's small: ids only) and cached in-process, keyed by
//      (viewer, seed, anchor, limit) -- page N is a slice, and paging never
//      rebuilds anything. Same inputs -> same pages; nothing repeats.
//   4. Hydration (per page): load just that page's objects, re-check them
//      against the fresh viewer state + the live visibility rule (canView),
//      and shape them the way the rest of the API does (feedItemToPost +
//      myReact + enrichAttachments for posts, the /groups, /circles and
//      sanitized-user fields for cards).
//
// Group posts never appear (group: null). Remote posts are public only, never
// from defederated or blocked servers.

import {
  FeedItems,
  Group,
  Circle,
  User,
  Discovery,
  DiscoverySection,
  React as ReactModel,
} from "#schema";
import { getSetting } from "#methods/settings/cache.js";
import isLocalDomain from "#methods/parse/isLocalDomain.js";
import kowloonId from "#methods/parse/kowloonId.js";
import feedItemToPost from "#methods/feed/feedItemToPost.js";
import { canView } from "#methods/feed/visibility.js";
import { enrichAttachments } from "#methods/files/enrichAttachments.js";
import {
  getExclusionSets,
  domainExclusionRegex,
  applyActorExclusion,
} from "#methods/visibility/context.js";
import { getBlockSets } from "#methods/moderation/blocklist.js";
import { gateUserProfile } from "#methods/sanitize/object.js";
import resolveImg from "./resolveImg.js";
import { mulberry32, seededShuffle } from "./random.js";

// ---------------------------------------------------------------------------
// Tunables -- one place, adjust freely.
// ---------------------------------------------------------------------------
export const DISCOVER = {
  WINDOW_DAYS: 30, // posts older than anchor - 30 days are out...
  // ...unless that leaves too few to fill a few pages (a quiet server): then
  // look further back, one step at a time.
  WINDOW_FALLBACK_DAYS: [90, 365],
  MIN_POSTS: 60, // ~3 pages of posts before the window stops widening
  POOL_LOCAL: 300, // newest N of each pool
  POOL_REMOTE: 150,
  POOL_GROUPS: 100,
  POOL_CIRCLES: 100,
  POOL_PEOPLE: 200,
  POOL_PICKS: 50,
  REMOTE_MIN: 5, // remote posts per page when there are plenty...
  REMOTE_MAX: 10, // ...scaled up to this
  REMOTE_DIVISOR: 15, // quota = remote pool size / this, clamped to MIN..MAX
  PER_AUTHOR: 2, // posts by one author per page (media rows included) --
  // a SOFT cap: relaxed only when every remaining post is by a capped author
  MEDIA_ROW: 6, // posts per media row
  MEDIA_ROW_MIN: 3, // fewer left than this -> no row
  MEDIA_SLOT: 8, // media row sits around this slot (+-1)
  PICK_EVERY: 2, // one curated pick every N pages
  MIN_CARD_SLOT: 2, // group/person/circle/pick never in the first two slots
  MAX_PAGES: 50,
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 50,
  MIN_LIMIT: 5,
  CACHE_TTL_MS: 5 * 60 * 1000,
  CACHE_MAX: 500,
  ANCHOR_FUTURE_SLACK_MS: 5 * 60 * 1000,
};

const MEDIA_KINDS = new Set(["photo", "video"]);
const PUBLIC_TO = new Set(["@public", "public"]);

// ---------------------------------------------------------------------------
// Layout cache: a tiny LRU (Map keeps insertion order; re-insert on hit).
// ---------------------------------------------------------------------------
const layoutCache = new Map(); // key -> { at, pages }

function cacheGet(key) {
  const hit = layoutCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > DISCOVER.CACHE_TTL_MS) {
    layoutCache.delete(key);
    return null;
  }
  layoutCache.delete(key);
  layoutCache.set(key, hit);
  return hit.pages;
}

function cacheSet(key, pages) {
  layoutCache.set(key, { at: Date.now(), pages });
  while (layoutCache.size > DISCOVER.CACHE_MAX) {
    layoutCache.delete(layoutCache.keys().next().value);
  }
}

// For tests.
export function clearDiscoverCache() {
  layoutCache.clear();
}

// ---------------------------------------------------------------------------
// Params
// ---------------------------------------------------------------------------
export function parseDiscoverParams(query = {}) {
  let seed = Number.parseInt(query.seed, 10);
  if (!Number.isFinite(seed) || seed < 0) seed = Math.floor(Math.random() * 2 ** 31);
  seed = seed % 2 ** 31;

  const now = Date.now();
  let anchor = query.anchor ? new Date(String(query.anchor)) : null;
  if (!anchor || Number.isNaN(anchor.getTime()) || anchor.getTime() > now + DISCOVER.ANCHOR_FUTURE_SLACK_MS) {
    anchor = new Date(now);
  }

  let page = Number.parseInt(query.page, 10);
  if (!Number.isFinite(page) || page < 0) page = 0;
  page = Math.min(page, DISCOVER.MAX_PAGES);

  let limit = Number.parseInt(query.limit, 10);
  if (!Number.isFinite(limit)) limit = DISCOVER.DEFAULT_LIMIT;
  limit = Math.min(Math.max(limit, DISCOVER.MIN_LIMIT), DISCOVER.MAX_LIMIT);

  return { seed, anchor, page, limit };
}

// ---------------------------------------------------------------------------
// Viewer state (fresh per request)
// ---------------------------------------------------------------------------
function isServerEntry(id) {
  return typeof id === "string" && /^@[^@]+$/.test(id);
}

function domainOfId(id) {
  if (typeof id !== "string") return null;
  const at = id.lastIndexOf("@");
  return at === -1 ? null : id.slice(at + 1).toLowerCase();
}

async function loadViewerState(viewerId) {
  const domain = getSetting("domain");
  let isLocal = false;
  if (viewerId) {
    const parsed = kowloonId(viewerId);
    isLocal = !!(parsed?.domain && isLocalDomain(parsed.domain));
  }

  const [excl, blockSets] = await Promise.all([getExclusionSets(viewerId), getBlockSets()]);

  // Blocked + muted people, and anyone the server hides (getExclusionSets
  // folds the server's Blocked people and Defederated servers into "muted").
  const hiddenIds = new Set([...excl.blockedActorIds, ...excl.mutedActorIds]);
  // Discover also hides servers on the server's Blocked list (their posts
  // reach only members who follow people there -- federationPolicy.js).
  const hiddenDomains = new Set(
    [...excl.blockedDomains, ...excl.mutedDomains, ...blockSets.blockedServers].map((d) =>
      String(d).toLowerCase()
    )
  );
  if (viewerId) hiddenIds.delete(viewerId);

  const followed = new Set(); // people in Following / All Following
  const followedDomains = new Set(); // whole servers followed there
  const inCircles = new Set(); // anyone in any of the viewer's circles
  const joinedGroups = new Set(); // member / admin / mod / pending / blocked

  if (viewerId) {
    const [viewer, ownCircles, memberOf] = await Promise.all([
      User.findOne({ id: viewerId }).select("circles").lean(),
      Circle.find({ actorId: viewerId, deletedAt: null }).select("id members.id").lean(),
      // Group circles are owned by the group (actorId = group id), so the
      // circles the viewer sits in name every group they're attached to.
      Circle.find({ "members.id": viewerId, deletedAt: null }).select("actorId").lean(),
    ]);
    const home = new Set([viewer?.circles?.following, viewer?.circles?.allFollowing].filter(Boolean));
    for (const c of ownCircles) {
      const isHome = home.has(c.id);
      const isGroupsCircle = c.id === viewer?.circles?.groups;
      for (const m of c.members || []) {
        if (!m?.id) continue;
        if (isGroupsCircle) {
          if (m.id.startsWith("group:")) joinedGroups.add(m.id);
          continue;
        }
        inCircles.add(m.id);
        if (isHome) {
          if (isServerEntry(m.id)) followedDomains.add(m.id.slice(1).toLowerCase());
          else followed.add(m.id);
        }
      }
    }
    for (const c of memberOf) {
      if (typeof c.actorId === "string" && c.actorId.startsWith("group:")) joinedGroups.add(c.actorId);
    }
  }

  return {
    viewerId: viewerId || null,
    domain,
    isLocal,
    hiddenIds,
    hiddenDomains,
    followed,
    followedDomains,
    inCircles,
    joinedGroups,
  };
}

function authorHidden(actorId, vs) {
  if (!actorId) return true;
  if (vs.hiddenIds.has(actorId)) return true;
  const d = domainOfId(actorId);
  return !!(d && vs.hiddenDomains.has(d));
}

// What the viewer already reads or did themselves (as opposed to "hidden").
function postExcluded(actorId, vs) {
  if (vs.viewerId && actorId === vs.viewerId) return true;
  if (vs.followed.has(actorId)) return true;
  const d = domainOfId(actorId);
  if (d && vs.followedDomains.has(d) && !isLocalDomain(d)) return true;
  return authorHidden(actorId, vs);
}

// ---------------------------------------------------------------------------
// Pools (on a cache miss)
// ---------------------------------------------------------------------------
function tierFilter(vs, kind) {
  // kind "feed": FeedItems coarse enum; "object": raw `to` on Group/Circle/User
  if (kind === "feed") return vs.isLocal ? { $in: ["public", "server"] } : "public";
  return vs.isLocal ? { $in: ["@public", `@${vs.domain}`, "@server"] } : "@public";
}

function isMediaItem(fi) {
  const atts = Array.isArray(fi?.object?.attachments) ? fi.object.attachments : [];
  if (atts.some((a) => a && MEDIA_KINDS.has(a.kind))) return true;
  // Legacy Media posts whose attachments predate `kind`.
  return fi?.type === "Media" && atts.some((a) => a && !a.kind);
}

async function loadPools(vs, anchor) {
  const domain = vs.domain;
  const postExclIds = new Set([...vs.hiddenIds, ...vs.followed]);
  if (vs.viewerId) postExclIds.add(vs.viewerId);
  const hiddenDomainRe = domainExclusionRegex(vs.hiddenDomains);

  const basePost = (since) => ({
    objectType: "Post",
    group: null,
    tombstoned: { $ne: true },
    deletedAt: null,
    publishedAt: { $gte: since, $lte: anchor },
  });

  const localFilter = (since) => applyActorExclusion(
    {
      ...basePost(since),
      to: tierFilter(vs, "feed"),
      origin: { $in: ["local", null] },
      originDomain: { $in: [domain, null] },
    },
    { ids: postExclIds, domainRegex: hiddenDomainRe }
  );
  // Remote: public only -- never another server's server-only posts.
  const remoteSkip = [domain, null, ...vs.hiddenDomains, ...vs.followedDomains];
  const remoteFilter = (since) => applyActorExclusion(
    { ...basePost(since), to: "public", origin: "remote", originDomain: { $nin: remoteSkip } },
    { ids: postExclIds, domainRegex: hiddenDomainRe }
  );

  // Both post queries walk the {objectType, to, origin, publishedAt, _id}
  // FeedItems index newest-first and stop at the pool size.
  const postSelect = "id actorId type object.attachments.kind";
  const objTo = tierFilter(vs, "object");
  const hiddenOwners = [...vs.hiddenIds, ...(vs.viewerId ? [vs.viewerId] : [])];

  // Posts: the recent window first, widening on a quiet server (see
  // WINDOW_FALLBACK_DAYS). Each step re-runs the same indexed queries.
  const loadPosts = async (days) => {
    const since = new Date(anchor.getTime() - days * 86400000);
    return Promise.all([
      FeedItems.find(localFilter(since))
        .select(postSelect)
        .sort({ publishedAt: -1, _id: -1 })
        .limit(DISCOVER.POOL_LOCAL)
        .lean(),
      FeedItems.find(remoteFilter(since))
        .select(postSelect)
        .sort({ publishedAt: -1, _id: -1 })
        .limit(DISCOVER.POOL_REMOTE)
        .lean(),
    ]);
  };
  const postsPromise = (async () => {
    let got = await loadPosts(DISCOVER.WINDOW_DAYS);
    for (const days of DISCOVER.WINDOW_FALLBACK_DAYS) {
      if (got[0].length + got[1].length >= DISCOVER.MIN_POSTS) break;
      got = await loadPosts(days);
    }
    return got;
  })();

  const [[local, remote], groups, circles, people, picks] = await Promise.all([
    postsPromise,
    Group.find({
      deletedAt: null,
      originDomain: { $in: [domain, null] },
      to: objTo,
      id: { $nin: [...vs.joinedGroups] },
      actorId: { $nin: hiddenOwners },
      createdAt: { $lte: anchor },
    })
      .select("id")
      .sort({ createdAt: -1, _id: -1 })
      .limit(DISCOVER.POOL_GROUPS)
      .lean(),
    Circle.find({
      type: "Circle",
      deletedAt: null,
      originDomain: { $in: [domain, null] },
      to: objTo,
      memberCount: { $gte: 2 },
      actorId: { $nin: hiddenOwners },
      createdAt: { $lte: anchor },
    })
      .select("id")
      .sort({ createdAt: -1, _id: -1 })
      .limit(DISCOVER.POOL_CIRCLES)
      .lean(),
    User.find({
      deletedAt: null,
      active: { $ne: false },
      originDomain: { $in: [domain, null] },
      to: objTo,
      "prefs.discoverable": { $ne: false },
      id: { $nin: [...hiddenOwners, ...vs.inCircles] },
      createdAt: { $lte: anchor },
    })
      .select("id")
      .sort({ createdAt: -1, _id: -1 })
      .limit(DISCOVER.POOL_PEOPLE)
      .lean(),
    loadPicks(vs, anchor),
  ]);

  const toPost = (remote) => (fi) => ({ id: fi.id, actorId: fi.actorId, media: isMediaItem(fi), remote });
  return {
    local: local.map(toPost(false)),
    remote: remote.map(toPost(true)),
    groups: groups.map((g) => g.id),
    circles: circles.map((c) => c.id),
    people: people.map((u) => u.id),
    picks,
  };
}

const PICK_KINDS = { Post: "post", Group: "group", Circle: "circle" };

// Curated Discovery items (routes/discovery), restricted to kinds the feed
// renders, from sections this viewer may see, each target re-checked.
async function loadPicks(vs, anchor) {
  const sections = await DiscoverySection.find({ deletedAt: null, active: true })
    .select("id to")
    .lean();
  const visible = sections.filter((s) => {
    const t = (s.to || "").trim();
    if (PUBLIC_TO.has(t)) return true;
    return vs.isLocal && (t === `@${vs.domain}` || t === "@server" || t === "server");
  });
  if (!visible.length) return [];

  const recs = await Discovery.find({
    section: { $in: visible.map((s) => s.id) },
    deletedAt: null,
    active: true,
    refType: { $in: Object.keys(PICK_KINDS) },
    createdAt: { $lte: anchor },
  })
    .select("ref refType note")
    .sort({ order: 1, createdAt: 1, _id: 1 })
    .limit(DISCOVER.POOL_PICKS)
    .lean();
  if (!recs.length) return [];

  const refsOf = (type) => recs.filter((r) => r.refType === type).map((r) => r.ref);
  const objTo = tierFilter(vs, "object");
  const [posts, groups, circles] = await Promise.all([
    FeedItems.find({
      id: { $in: refsOf("Post") },
      objectType: "Post",
      group: null,
      tombstoned: { $ne: true },
      deletedAt: null,
      // Remote posts: public only, whoever is asking.
      $or: [
        { to: "public" },
        ...(vs.isLocal ? [{ to: "server", originDomain: { $in: [vs.domain, null] } }] : []),
      ],
    })
      .select("id actorId type object.attachments.kind")
      .lean(),
    Group.find({ id: { $in: refsOf("Group") }, deletedAt: null, to: objTo }).select("id actorId").lean(),
    Circle.find({ id: { $in: refsOf("Circle") }, deletedAt: null, to: objTo }).select("id actorId").lean(),
  ]);
  const ok = new Map();
  for (const p of posts) {
    if (p.actorId === vs.viewerId || authorHidden(p.actorId, vs)) continue;
    ok.set(p.id, { actorId: p.actorId, media: isMediaItem(p) });
  }
  for (const g of groups) {
    if (g.actorId === vs.viewerId || vs.joinedGroups.has(g.id) || authorHidden(g.actorId, vs)) continue;
    ok.set(g.id, {});
  }
  for (const c of circles) {
    if (c.actorId === vs.viewerId || authorHidden(c.actorId, vs)) continue;
    ok.set(c.id, {});
  }

  const seen = new Set();
  const out = [];
  for (const r of recs) {
    if (seen.has(r.ref) || !ok.has(r.ref)) continue;
    seen.add(r.ref);
    out.push({ kind: PICK_KINDS[r.refType], id: r.ref, actorId: ok.get(r.ref).actorId || null, note: r.note || null });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Layout -- pure and deterministic: same (pools, seed, limit) -> same pages.
// ---------------------------------------------------------------------------
export function remoteQuota(remoteTotal) {
  if (!remoteTotal) return 0;
  const q = Math.ceil(remoteTotal / DISCOVER.REMOTE_DIVISOR);
  return Math.min(DISCOVER.REMOTE_MAX, Math.max(DISCOVER.REMOTE_MIN, q));
}

export function buildLayout(pools, seed, limit) {
  const rand = mulberry32(seed);
  const shuffle = (arr) => seededShuffle(arr, rand);

  // Fixed shuffle order (one shared stream, so the order matters).
  const picksQ = shuffle(pools.picks || []);
  const localQ = shuffle(pools.local || []);
  const remoteQ = shuffle(pools.remote || []);
  const mediaQ = shuffle([...(pools.local || []), ...(pools.remote || [])].filter((p) => p.media));
  const cardQ = {
    group: shuffle(pools.groups || []),
    person: shuffle(pools.people || []),
    circle: shuffle(pools.circles || []),
  };

  const used = new Set(); // every id placed anywhere, so nothing repeats
  // A pick is shown as a pick, never again as an ordinary item.
  for (const p of picksQ) used.add(p.id);
  const quota = remoteQuota((pools.remote || []).length);

  const unusedCount = (q) => q.reduce((n, p) => n + (used.has(p.id) ? 0 : 1), 0);
  const bump = (counts, a) => counts.set(a, (counts.get(a) || 0) + 1);

  // First post in `queue` the neighbours (and, when `capped`, the
  // per-author cap) allow.
  function takePost(queue, counts, avoid, capped = true) {
    for (let i = 0; i < queue.length; i++) {
      const p = queue[i];
      if (used.has(p.id)) {
        queue.splice(i--, 1);
        continue;
      }
      if (capped && (counts.get(p.actorId) || 0) >= DISCOVER.PER_AUTHOR) continue;
      if (avoid.has(p.actorId)) continue;
      queue.splice(i, 1);
      used.add(p.id);
      bump(counts, p.actorId);
      return p;
    }
    return null;
  }

  // Distinct authors among the posts still unplaced in these queues.
  function authorsLeft(queues) {
    const a = new Set();
    for (const q of queues) for (const p of q) if (!used.has(p.id)) a.add(p.actorId);
    return a.size;
  }

  function takeCard(kind) {
    const q = cardQ[kind];
    while (q.length) {
      const id = q.shift();
      if (!used.has(id)) {
        used.add(id);
        return { kind, id };
      }
    }
    return null;
  }

  // Up to MEDIA_ROW media posts, at most `remoteRoom` of them remote.
  function takeMediaRow(counts, remoteRoom) {
    const row = [];
    const rowCounts = new Map(counts);
    let remote = 0;
    for (const p of mediaQ) {
      if (row.length >= DISCOVER.MEDIA_ROW) break;
      if (used.has(p.id)) continue;
      if ((rowCounts.get(p.actorId) || 0) >= DISCOVER.PER_AUTHOR) continue;
      if (p.remote && remote >= remoteRoom) continue;
      row.push(p);
      bump(rowCounts, p.actorId);
      if (p.remote) remote++;
    }
    if (row.length < DISCOVER.MEDIA_ROW_MIN) return null;
    for (const p of row) {
      used.add(p.id);
      bump(counts, p.actorId);
    }
    return { row: { kind: "media", ids: row.map((p) => p.id) }, remote };
  }

  const pages = [];
  for (let pageNo = 0; pageNo < DISCOVER.MAX_PAGES; pageNo++) {
    const lastSlot = limit - 1;

    // Seeded slots: the media row around MEDIA_SLOT; cards anywhere from
    // MIN_CARD_SLOT on, never on the media slot.
    const mediaSlot = Math.min(lastSlot, DISCOVER.MEDIA_SLOT + Math.floor(rand() * 3) - 1);
    const free = [];
    for (let s = Math.min(DISCOVER.MIN_CARD_SLOT, lastSlot); s <= lastSlot; s++) {
      if (s !== mediaSlot) free.push(s);
    }
    const slotOrder = shuffle(free);

    // The page's cards: a pick every PICK_EVERY pages, then one group, one
    // person, one circle -- as many as there are free slots.
    const specials = [];
    if (pageNo % DISCOVER.PICK_EVERY === 0 && picksQ.length && specials.length < slotOrder.length) {
      const pick = picksQ.shift();
      specials.push({ kind: pick.kind, id: pick.id, actorId: pick.actorId, pick: { note: pick.note } });
    }
    for (const kind of ["group", "person", "circle"]) {
      if (specials.length >= slotOrder.length) break;
      const c = takeCard(kind);
      if (c) specials.push(c);
    }
    const specialAt = new Map(specials.map((sp, i) => [slotOrder[i], sp]));

    const counts = new Map();
    for (const sp of specials) if (sp.kind === "post" && sp.actorId) bump(counts, sp.actorId);
    const authorAt = (s) => {
      const sp = specialAt.get(s);
      return sp && sp.kind === "post" ? sp.actorId : null;
    };

    // Remote quota for this page, spread over the post slots at random
    // (sequential sampling: exactly r remote posts unless they run out).
    const postSlots = [];
    for (let s = 0; s <= lastSlot; s++) if (!specialAt.has(s) && s !== mediaSlot) postSlots.push(s);
    const r = Math.min(quota, unusedCount(remoteQ), postSlots.length + 1);
    const slotsFrom = (s) => postSlots.filter((x) => x > s).length + 1;
    let remoteUsed = 0;

    // The media row is chosen FIRST, before ordinary posts use up each
    // author's per-page allowance -- otherwise on a server where a few people
    // post most of the photos the row could never fill.
    const mediaRow = takeMediaRow(counts, r);
    if (mediaRow) remoteUsed += mediaRow.remote;

    const items = [];
    let prevAuthor = null;
    for (let s = 0; s <= lastSlot; s++) {
      const sp = specialAt.get(s);
      if (sp) {
        items.push(sp);
        prevAuthor = sp.kind === "post" ? sp.actorId : null;
        continue;
      }
      if (s === mediaSlot && mediaRow) {
        items.push(mediaRow.row);
        prevAuthor = null;
        continue;
      }
      // (no row -> the media slot is an ordinary post slot)
      const avoid = new Set([prevAuthor, authorAt(s + 1)].filter(Boolean));
      const need = r - remoteUsed;
      const left = slotsFrom(s);
      const flag = need > 0 && (need >= left || rand() < need / left);
      const remoteOk = remoteUsed < r; // the remote cap is never relaxed
      const queues = !remoteOk ? [localQ] : flag ? [remoteQ, localQ] : [localQ, remoteQ];
      let p = null;
      // 1) per-author cap + no neighbours by the same author.
      for (const q of queues) p = p || takePost(q, counts, avoid, true);
      // 2) Soft cap: every remaining candidate is by an author who already
      //    has PER_AUTHOR posts here -- on a small server (a handful of
      //    writers) a strict cap would leave the page nearly empty. Fill from
      //    them, still keeping same-author posts apart.
      if (!p) for (const q of queues) p = p || takePost(q, counts, avoid, false);
      // 3) Only one author left at all: adjacency is unavoidable.
      if (!p && authorsLeft(queues) === 1) {
        for (const q of queues) p = p || takePost(q, counts, new Set(), false);
      }
      if (!p) continue; // skipped slot: prevAuthor stays the real neighbour
      if (p.remote) remoteUsed++;
      items.push({ kind: "post", id: p.id, actorId: p.actorId });
      prevAuthor = p.actorId;
    }

    // Posts ran out: the remaining cards fill the page.
    if (!unusedCount(localQ) && !unusedCount(remoteQ)) {
      const kinds = ["group", "person", "circle"];
      let k = 0;
      let misses = 0;
      while (items.length < limit && misses < kinds.length) {
        const c = takeCard(kinds[k++ % kinds.length]);
        if (c) {
          items.push(c);
          misses = 0;
        } else misses++;
      }
    }

    if (!items.length) break;
    pages.push(items);
  }
  return pages;
}

// ---------------------------------------------------------------------------
// Hydration
// ---------------------------------------------------------------------------
function serverName() {
  return getSetting("profile")?.name || getSetting("domain");
}

function isRestricted(to) {
  return !PUBLIC_TO.has((to || "").trim());
}

async function hydratePage(entries, vs, { protocol }) {
  const domain = vs.domain;
  const postIds = new Set();
  const ids = { group: new Set(), circle: new Set(), person: new Set() };
  const pickIds = new Set(entries.filter((e) => e.pick).map((e) => e.id));
  for (const e of entries) {
    if (e.kind === "post") postIds.add(e.id);
    else if (e.kind === "media") e.ids.forEach((id) => postIds.add(id));
    else ids[e.kind]?.add(e.id);
  }

  const [fis, groups, circles, people] = await Promise.all([
    postIds.size
      ? FeedItems.find({ id: { $in: [...postIds] }, tombstoned: { $ne: true }, group: null }).lean()
      : [],
    ids.group.size
      ? Group.find({ id: { $in: [...ids.group] }, deletedAt: null })
          .select("id name summary icon image to rsvpPolicy memberCount url actorId createdAt")
          .lean()
      : [],
    ids.circle.size
      ? Circle.find({ id: { $in: [...ids.circle] }, deletedAt: null })
          .select("id name summary icon to memberCount reactCount reactPreview actorId actor url createdAt")
          .lean()
      : [],
    ids.person.size
      ? User.find({ id: { $in: [...ids.person] }, deletedAt: null, active: { $ne: false } })
          .select("id username domain to profile url postCount createdAt")
          .lean()
      : [],
  ]);

  // Posts: re-check exclusions (fresh) + the live visibility rule.
  const visCtx = {};
  const postById = new Map();
  for (const fi of fis) {
    if (fi.objectType !== "Post") continue;
    // Picks may be by someone the viewer follows; ordinary posts may not.
    const followedOk = pickIds.has(fi.id);
    if (followedOk ? fi.actorId === vs.viewerId || authorHidden(fi.actorId, vs) : postExcluded(fi.actorId, vs)) continue;
    if (!(await canView(fi, vs.viewerId, visCtx))) continue;
    postById.set(fi.id, feedItemToPost(fi));
  }
  if (postById.size) {
    const posts = [...postById.values()];
    if (vs.viewerId) {
      const mine = await ReactModel.find({ actorId: vs.viewerId, target: { $in: [...postById.keys()] } })
        .select("target emoji")
        .lean();
      const byTarget = new Map(mine.map((r) => [r.target, r.emoji]));
      for (const p of posts) p.myReact = byTarget.get(p.id) ?? null;
    } else {
      for (const p of posts) p.myReact = null;
    }
    await enrichAttachments(posts, { protocol });
  }

  const groupById = new Map();
  for (const g of groups) {
    if (vs.joinedGroups.has(g.id) || g.actorId === vs.viewerId || authorHidden(g.actorId, vs)) continue;
    const restricted = isRestricted(g.to);
    groupById.set(g.id, {
      id: g.id,
      name: g.name || null,
      summary: g.summary || null,
      icon: resolveImg(g.icon, domain, protocol, restricted),
      image: resolveImg(g.image, domain, protocol, restricted),
      to: g.to,
      rsvpPolicy: g.rsvpPolicy || "open",
      memberCount: g.memberCount ?? null,
      url: g.url || null,
      actorId: g.actorId,
    });
  }

  const circleById = new Map();
  let reacted = new Set();
  if (vs.viewerId && circles.length) {
    const r = await ReactModel.find({ actorId: vs.viewerId, target: { $in: circles.map((c) => c.id) } })
      .select("target")
      .lean();
    reacted = new Set(r.map((x) => x.target));
  }
  for (const c of circles) {
    if (c.actorId === vs.viewerId || authorHidden(c.actorId, vs)) continue;
    circleById.set(c.id, {
      id: c.id,
      name: c.name || null,
      summary: c.summary || null,
      // `icon` is the member mosaic unless the creator set their own.
      icon: resolveImg(c.icon, domain, protocol, false),
      to: c.to,
      memberCount: c.memberCount ?? 0,
      reactCount: c.reactCount ?? 0,
      reactPreview: c.reactPreview ?? null,
      actorId: c.actorId,
      actor: c.actor ? { id: c.actorId, name: c.actor.name ?? null, icon: c.actor.icon ?? null } : null,
      url: c.url || null,
      userReacted: reacted.has(c.id),
    });
  }

  const viewerCtx = vs.viewerId
    ? { viewerId: vs.viewerId, isAuthenticated: true, viewerDomain: domainOfId(vs.viewerId) }
    : null;
  const personById = new Map();
  for (const u of people) {
    if (u.id === vs.viewerId || vs.inCircles.has(u.id) || authorHidden(u.id, vs)) continue;
    const profile = gateUserProfile(u, viewerCtx) || {};
    personById.set(u.id, {
      id: u.id,
      username: u.username,
      name: profile.name || u.username,
      icon: resolveImg(profile.icon, domain, protocol, false),
      featuredImage: resolveImg(profile.featuredImage, domain, protocol, false),
      subtitle: profile.subtitle ?? null,
      summary: profile.description ?? null,
      pronouns: profile.pronouns ?? null,
      url: u.url || null,
      domain: u.domain || domainOfId(u.id),
      postCount: u.postCount ?? 0,
    });
  }

  const by = serverName();
  const out = [];
  for (const e of entries) {
    let item = null;
    if (e.kind === "post") {
      const post = postById.get(e.id);
      if (post) item = { kind: "post", post };
    } else if (e.kind === "media") {
      const posts = e.ids.map((id) => postById.get(id)).filter(Boolean);
      if (posts.length) item = { kind: "media", posts };
    } else if (e.kind === "group") {
      const group = groupById.get(e.id);
      if (group) item = { kind: "group", group };
    } else if (e.kind === "circle") {
      const circle = circleById.get(e.id);
      if (circle) item = { kind: "circle", circle };
    } else if (e.kind === "person") {
      const person = personById.get(e.id);
      if (person) item = { kind: "person", person };
    }
    if (!item) continue;
    if (e.pick) item.pick = { by, note: e.pick.note ?? null };
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export default async function getDiscoverFeed({ viewerId = null, query = {}, protocol = "https" } = {}) {
  const { seed, anchor, page, limit } = parseDiscoverParams(query);
  const anchorIso = anchor.toISOString();

  const vs = await loadViewerState(viewerId);

  const key = `${viewerId || "anon"}|${seed}|${anchorIso}|${limit}`;
  let pages = cacheGet(key);
  let cached = true;
  if (!pages) {
    cached = false;
    const pools = await loadPools(vs, anchor);
    pages = buildLayout(pools, seed, limit);
    cacheSet(key, pages);
  }

  const entries = pages[page] || [];
  const items = entries.length ? await hydratePage(entries, vs, { protocol }) : [];
  const next = page + 1 < pages.length ? { seed, anchor: anchorIso, page: page + 1 } : null;

  return { seed, anchor: anchorIso, page, limit, next, items, cached };
}
