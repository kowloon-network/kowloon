// methods/federation/remoteReacts.js
//
// Reactions on objects that live on another Kowloon server.
//
// The object's home server is the single source of truth for its reactions:
// every React federates there (ActivityParser/handlers/React), while each
// other server only ever holds its OWN users' reacts. So "who reacted" and
// the per-emoji counts for a remote post come from its home server, asked
// the same way replies are (routes/posts/replies.js): a signed GET naming
// the local viewer (methods/federation/signedViewer.js), so the home server
// applies its normal live visibility rules for that person. Anonymous
// viewers are named as nobody -> public only.
//
// Also: reactCountsFor(), the per-emoji breakdown both the reacts list and
// the post page use, so the numbers always match the list a viewer gets.

import { React as ReactModel } from "#schema";
import { excludeBlockedMuted } from "#methods/visibility/context.js";
import { getSetting } from "#methods/settings/cache.js";
import { safeFetch } from "#methods/utils/safeUrl.js";
import { signedViewerRequest } from "#methods/federation/signedViewer.js";

/**
 * Per-emoji counts for a target, as `viewerId` may see them (blocked/muted
 * reactors and whatever the server's own lists hide are left out, the same
 * filter GET /posts/:id/reacts lists with). Sorted by count desc.
 * Returns [{ emoji, count }].
 */
export async function reactCountsFor(targetId, viewerId) {
  const filter = { target: targetId, deletedAt: null };
  await excludeBlockedMuted(filter, viewerId || null);
  const groups = await ReactModel.aggregate([
    { $match: filter },
    { $group: { _id: "$emoji", count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]);
  return groups.filter((g) => g._id).map((g) => ({ emoji: g._id, count: g.count }));
}

/**
 * Keep only well-formed { emoji, count } rows from a peer's response.
 * Returns null when the peer sent no usable breakdown (e.g. an older
 * server that doesn't include one).
 */
export function cleanReactCounts(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const row of raw.slice(0, 200)) {
    const emoji = typeof row?.emoji === "string" ? row.emoji.trim() : "";
    const count = Number(row?.count);
    if (!emoji || emoji.length > 64) continue;
    if (!Number.isInteger(count) || count <= 0) continue;
    out.push({ emoji, count });
  }
  out.sort((a, b) => b.count - a.count || (a.emoji < b.emoji ? -1 : a.emoji > b.emoji ? 1 : 0));
  return out;
}

/**
 * Signed GET of https://<remoteDomain>/posts/<targetId>/reacts on behalf of
 * `viewerId` (a LOCAL signed-in user, or null for anonymous).
 * Returns { ok: true, body } or { ok: false, status, error }.
 */
export async function fetchRemoteReacts(remoteDomain, targetId, viewerId, { page, limit, timeout = 15000 } = {}) {
  const params = new URLSearchParams();
  if (page) params.append("page", String(page));
  if (limit) params.append("limit", String(limit));
  const qs = params.toString();
  const url = `https://${remoteDomain}/posts/${encodeURIComponent(targetId)}/reacts${qs ? "?" + qs : ""}`;
  const localDomain = getSetting("domain") || "unknown";

  try {
    const signed = await signedViewerRequest(url, viewerId || null, {
      Accept: "application/activity+json",
      "User-Agent": `Kowloon/${localDomain}`,
    });
    // SECURITY: the domain comes from a user-supplied id, so go through the
    // shared SSRF guard (blocks internal hosts, re-checks every redirect).
    const response = await safeFetch(signed.url, {
      method: "GET",
      headers: signed.headers,
      timeout,
    });
    if (!response.ok) {
      return { ok: false, status: response.status, error: `Remote reacts fetch failed (${response.status})` };
    }
    const body = await response.json();
    if (!body || typeof body !== "object") {
      return { ok: false, status: 502, error: "Remote reacts fetch returned no data" };
    }
    return { ok: true, body };
  } catch (err) {
    return { ok: false, status: 502, error: `Failed to fetch reacts from ${remoteDomain}: ${err.message}` };
  }
}
