import route from "../utils/route.js";
import { FeedItems, Post, React as ReactModel } from "#schema";
import {
  canView,
  enrichWithCapabilities,
} from "#methods/feed/visibility.js";
import { enrichAttachments } from "#methods/files/enrichAttachments.js";
import { isDefederated } from "#methods/moderation/federationPolicy.js";
import { getSetting } from "#methods/settings/cache.js";
import kowloonId from "#methods/parse/kowloonId.js";
import { cleanReactCounts, fetchRemoteReacts, reactCountsFor } from "#methods/federation/remoteReacts.js";

const VISIBILITY_MAP = { public: "Public", server: "Server", audience: "Audience" };

export default route(async ({ req, params, set, setStatus }) => {
  const { id } = params; // e.g. "post:123@domain.com"
  const viewerId = req.user?.id || null;

  const feedCacheItem = await FeedItems.findOne({
    id,
    objectType: "Post",
    deletedAt: null,
    tombstoned: { $ne: true },
  }).lean();

  // Nothing from a defederated server is shown (federationPolicy.js).
  if (!feedCacheItem || (await isDefederated(feedCacheItem.actorId))) {
    setStatus(404);
    set("error", "Post not found");
    return;
  }

  const allowed = await canView(feedCacheItem, viewerId);

  if (!allowed) {
    setStatus(viewerId ? 403 : 401);
    set("error", viewerId ? "Access denied" : "Authentication required");
    return;
  }

  const enriched = await enrichWithCapabilities(feedCacheItem, viewerId);

  const response = {
    ...enriched.object,
    canReply: enriched.canReply,
    canReact: enriched.canReact,
    publishedAt: enriched.publishedAt,
    updatedAt: enriched.updatedAt,
    // Coarse visibility tier for ALL viewers (the sanitized object omits `to`,
    // and `to` is only added below for the owner). Clients gate share/reshape on
    // this; without it, non-owners can't tell a public post is public and the
    // share button fails closed. Mirrors the feed route (circles/posts.js).
    visibility: VISIBILITY_MAP[feedCacheItem.to] ?? "Public",
  };

  // Resolve `image`/`attachments` to client-usable URLs via the shared
  // enrichment transform. All of a post's files inherit the post's
  // visibility — use feedCacheItem.to (the coarse enum) rather than
  // response.to, which is only populated below for the owner and would
  // otherwise leak into this response for non-owners.
  const enrichTarget = { image: response.image, attachments: response.attachments, to: feedCacheItem.to };
  const protocol = req.headers["x-forwarded-proto"] || "https";
  await enrichAttachments([enrichTarget], { protocol });
  response.featuredImage = enrichTarget.featuredImage ?? null;
  response.attachments = enrichTarget.attachments ?? [];

  // Map event dates for all viewers
  if (feedCacheItem.type === 'Event') {
    response.startTime = response.event?.startDate ?? null;
    response.endTime   = response.event?.endDate   ?? null;
  }

  // For the owner, include raw editable fields from the Post model
  if (viewerId && viewerId === feedCacheItem.actorId) {
    const rawPost = await Post.findOne({ id: feedCacheItem.id })
      .select("source title href to canReply canReact tags location event")
      .lean();
    if (rawPost) {
      response.source = rawPost.source ?? null;
      response.title = rawPost.title ?? null;
      response.href = rawPost.href ?? null;
      response.to = rawPost.to ?? null;
      // The stored reply/react audiences, for edit forms. canReply/canReact
      // above are this viewer's capabilities (booleans), not the setting.
      response.canReplyTo = rawPost.canReply ?? null;
      response.canReactTo = rawPost.canReact ?? null;
      response.tags = rawPost.tags ?? [];
      response.location = rawPost.location ?? null;
      response.startTime = rawPost.event?.startDate ?? null;
      response.endTime   = rawPost.event?.endDate   ?? null;
    }
  }

  // Reactions: the viewer's own reaction (for the react button) and the
  // per-emoji breakdown (for the reacts bar on the post page). The viewer's
  // own reaction is always ours to know: their reacts are stored here.
  if (viewerId) {
    const mine = await ReactModel.findOne({ actorId: viewerId, target: id })
      .select("emoji")
      .lean();
    response.myReact = mine?.emoji ?? null;
  } else {
    response.myReact = null;
  }
  // Per-emoji breakdown. A remote post's reactions live on its home server
  // (every React federates there; we only hold our own users' reacts), so
  // ask it -- signed, naming this viewer, same as replies -- and fall back to
  // what we hold if it can't be reached.
  const localDomain = String(getSetting("domain") || "").toLowerCase();
  const homeDomain = kowloonId(id)?.domain?.toLowerCase() || null;
  let reactCounts = null;
  if (homeDomain && homeDomain !== localDomain) {
    const remote = await fetchRemoteReacts(homeDomain, id, viewerId, { limit: 1, timeout: 5000 });
    if (remote.ok) reactCounts = cleanReactCounts(remote.body.reactCounts);
    if (reactCounts) {
      const total = reactCounts.reduce((n, r) => n + r.count, 0);
      const top = reactCounts[0]?.emoji ?? null;
      const summary = reactCounts.length ? reactCounts.map((r) => r.emoji).join("") : null;
      response.reactCount = total;
      response.reactPreview = top;
      response.reactSummary = summary;
      // Refresh our cached copy so feed cards catch up too. The home server
      // applies only its server-wide hiding for a remote viewer, so these
      // numbers are the same for every one of our users who can see the post.
      const cached = feedCacheItem.object || {};
      if (cached.reactCount !== total || (cached.reactPreview ?? null) !== top || (cached.reactSummary ?? null) !== summary) {
        FeedItems.updateOne(
          { _id: feedCacheItem._id },
          { $set: { "object.reactCount": total, "object.reactPreview": top, "object.reactSummary": summary } }
        ).catch(() => {});
      }
    }
  }
  response.reactCounts = reactCounts ?? (await reactCountsFor(id, viewerId));

  for (const [key, value] of Object.entries(response)) {
    set(key, value);
  }
});
