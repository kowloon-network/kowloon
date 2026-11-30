// routes/posts/reacts.js
// GET /posts/:id/reacts -- Reactions to a post
//
// For local posts: query the local React collection.
// For remote posts: proxy to the post's home server, which holds the
// canonical aggregate (every React federates to it; this server only ever
// holds its own users' reacts). Same shape as routes/posts/replies.js.
//
// Non-public remote posts (circle-only etc.): the viewer never asks the
// origin directly. Their own server signs the proxied GET and names them
// (?viewer=, see methods/federation/signedViewer.js); the origin verifies
// the signature, checks the viewer belongs to the signing server, and applies
// its normal live visibility rules for that viewer. Nothing is cached here,
// so other local users only ever get what the origin grants THEM.
//
// Besides the list, the response carries `reactCounts` ([{ emoji, count }],
// the per-emoji breakdown under the same filter as the list), which the post
// page (routes/posts/id.js) uses for remote posts.

import route from "../utils/route.js";
import { activityStreamsCollection } from "../utils/oc.js";
import { React } from "#schema";
import { excludeBlockedMuted, getExclusionSets } from "#methods/visibility/context.js";
import { authorizeInteraction } from "#methods/feed/visibility.js";
import { getSetting } from "#methods/settings/cache.js";
import kowloonId from "#methods/parse/kowloonId.js";
import { sanitizeRemoteObject } from "#methods/utils/sanitizeRemote.js";
import { resolveSignedViewer } from "#methods/federation/signedViewer.js";
import { cleanReactCounts, fetchRemoteReacts, reactCountsFor } from "#methods/federation/remoteReacts.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

async function serveLocal(ctx) {
  const { req, query, user, set, setStatus } = ctx;
  const targetId = decodeURIComponent(req.params.id);

  // Who is reading: a local session, or a person on another Kowloon server
  // named in a signed server-to-server request (their own server asking for
  // them). A local session wins; anything else is anonymous (public only).
  let viewerId = user?.id || null;
  if (!viewerId) {
    const signed = await resolveSignedViewer(req);
    if (!signed.ok) {
      setStatus(signed.status);
      set("error", signed.error);
      return;
    }
    viewerId = signed.viewerId;
  }

  // SECURITY: this used to list reactions (who reacted, with what) for ANY
  // object id, with no check against the parent's own visibility -- a
  // circle-only post's reactions leaked to anyone who knew its id. Same gate
  // routes/posts/replies.js uses (#58): visibility + block, no capability.
  const authz = await authorizeInteraction({ actorId: viewerId, targetId });
  if (!authz.ok) {
    setStatus(authz.status);
    set("error", authz.message);
    return;
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(
    Math.max(1, parseInt(query.limit, 10) || DEFAULT_LIMIT),
    MAX_LIMIT
  );
  const skip = (page - 1) * limit;

  const filter = { target: targetId, deletedAt: null };
  await excludeBlockedMuted(filter, viewerId);

  const [docs, total, reactCounts] = await Promise.all([
    React.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    React.countDocuments(filter),
    reactCountsFor(targetId, viewerId),
  ]);

  const domain = getSetting("domain");
  const protocol = req.headers["x-forwarded-proto"] || "https";
  const base = `${protocol}://${domain}${req.baseUrl}${req.path}`;

  const collection = activityStreamsCollection({
    id: page ? `${base}?page=${page}` : base,
    orderedItems: docs,
    totalItems: total,
    page,
    itemsPerPage: limit,
    baseUrl: base,
  });
  for (const [key, value] of Object.entries(collection)) set(key, value);
  set("reactCounts", reactCounts);
}

async function proxyToRemote(ctx, remoteDomain, targetId) {
  const { query, user, set, setStatus } = ctx;

  // Signed, naming the local viewer (if signed in), so the origin can return
  // reactions to posts this person may see there but that aren't public.
  const res = await fetchRemoteReacts(remoteDomain, targetId, user?.id || null, {
    page: query.page,
    limit: query.limit,
  });
  if (!res.ok) {
    setStatus(res.status);
    set("error", res.error);
    return;
  }

  const body = res.body;
  // SECURITY: a peer's data relayed to our users -- sanitize every item, and
  // apply the same hiding as local lists: the viewer's blocks/mutes plus
  // whatever this server's own lists hide (methods/visibility/context.js).
  const ex = await getExclusionSets(user?.id || null);
  const hiddenIds = new Set([...ex.blockedActorIds, ...ex.mutedActorIds]);
  const hiddenDomains = new Set([...ex.blockedDomains, ...ex.mutedDomains]);
  const shown = (r) => {
    const a = typeof r?.actorId === "string" ? r.actorId : null;
    if (!a) return true;
    if (a === user?.id) return true;
    return !hiddenIds.has(a) && !hiddenDomains.has(a.slice(a.lastIndexOf("@") + 1).toLowerCase());
  };
  for (const k of ["orderedItems", "items"]) {
    if (Array.isArray(body[k])) body[k] = body[k].filter(shown).map(sanitizeRemoteObject);
  }
  if ("reactCounts" in body) body.reactCounts = cleanReactCounts(body.reactCounts) ?? [];
  for (const [key, value] of Object.entries(body)) set(key, value);
}

export default route(async (ctx) => {
  const { req } = ctx;
  const targetId = decodeURIComponent(req.params.id);
  const localDomain = (getSetting("domain") || "").toLowerCase();
  const parsed = kowloonId(targetId);
  const parentDomain = parsed?.domain?.toLowerCase();

  if (!parentDomain || parentDomain === localDomain) {
    return serveLocal(ctx);
  }

  return proxyToRemote(ctx, parsed.domain, targetId);
});
