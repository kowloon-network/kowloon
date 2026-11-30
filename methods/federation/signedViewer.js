// methods/federation/signedViewer.js
//
// "On behalf of" reads between Kowloon servers.
//
// A remote person never asks another server for non-public data directly;
// they ask their OWN server, which asks the origin with an HTTP-signed
// server-to-server GET naming them in the query string (?viewer=@bob@a.example).
// The query string is part of the signed (request-target), so the named
// viewer can't be swapped in transit.
//
// Same rules as the GET /outbox batch-pull (routes/outbox/collection.js):
//   - the signature must verify (methods/federation/verifyHttpSignature.js);
//     the SIGNER's domain comes from the verified keyId URL -- the `domain`
//     that verifyHttpSignature returns is the receiver's own Host, not the
//     signer's;
//   - a server may only speak for its OWN people: the viewer's domain must be
//     the signer's domain (and never ours);
//   - defederated servers and people on our Blocked list get nothing beyond
//     what is public.
// The caller then applies its normal live visibility rules (canView, circle
// membership, blocks) with the returned viewerId.
//
// Building the request side: signedViewerFetchHeaders() below.

import verifyHttpSignature from "#methods/federation/verifyHttpSignature.js";
import signHttpRequest from "#methods/federation/signHttpRequest.js";
import { refusalForRequester } from "#methods/moderation/federationPolicy.js";
import { getSetting } from "#methods/settings/cache.js";

export const VIEWER_PARAM = "viewer";

function domainOfPerson(id) {
  // A person id is "@user@domain" -- exactly two "@", first at position 0.
  if (typeof id !== "string") return null;
  const parts = id.split("@");
  if (parts.length !== 3 || parts[0] !== "" || !parts[1] || !parts[2]) return null;
  return parts[2].toLowerCase();
}

/**
 * Work out who a signed S2S request is reading as.
 *
 * Returns one of:
 *   { ok: true, viewerId: null }          -- unsigned, or signed without a
 *                                            viewer: treat as anonymous
 *   { ok: true, viewerId, signerDomain }  -- verified remote viewer
 *   { ok: false, status, error }          -- refuse the request
 */
export async function resolveSignedViewer(req) {
  const viewerParam = req.query?.[VIEWER_PARAM];
  const hasSig = Boolean(req.get?.("Signature"));
  if (!hasSig) {
    // Naming a viewer without a signature proves nothing -- anonymous.
    return { ok: true, viewerId: null };
  }

  // Replay protection is skipped for these read-only GETs (as /resolve
  // does): two identical loads in the same second would otherwise carry an
  // identical signature and the second would be refused. Freshness (Date
  // skew) is still enforced.
  const sig = await verifyHttpSignature(req, { verifyReplay: false });
  if (!sig.ok) {
    return { ok: false, status: sig.status || 401, error: sig.error || "Invalid signature" };
  }

  let signerDomain = null;
  try {
    signerDomain = new URL(sig.keyId).hostname.toLowerCase();
  } catch {
    signerDomain = null;
  }
  const ownDomain = String(getSetting("domain") || "").toLowerCase();
  if (!signerDomain || signerDomain === ownDomain) {
    return { ok: false, status: 403, error: "Invalid signer" };
  }

  if (viewerParam === undefined || viewerParam === "") {
    const refusal = await refusalForRequester({ domain: signerDomain });
    if (refusal) return { ok: false, status: 403, error: refusal };
    return { ok: true, viewerId: null, signerDomain };
  }

  const viewerId = typeof viewerParam === "string" ? viewerParam.trim() : null;
  const viewerDomain = domainOfPerson(viewerId);
  if (!viewerDomain || viewerDomain !== signerDomain) {
    return { ok: false, status: 403, error: "A server may only read on behalf of its own users" };
  }

  const refusal = await refusalForRequester({ domain: signerDomain, actorId: viewerId });
  if (refusal) return { ok: false, status: 403, error: refusal };

  return { ok: true, viewerId, signerDomain };
}

/**
 * Requester side: build the URL (with ?viewer=) and signed headers for a GET
 * to another Kowloon server on behalf of one of OUR users. `viewerId` must
 * be a local, authenticated person -- callers pass the route's own `user`.
 * Returns { url, headers }.
 */
export async function signedViewerRequest(url, viewerId, extraHeaders = {}) {
  const u = new URL(url);
  const ownDomain = String(getSetting("domain") || "").toLowerCase();
  if (viewerId && domainOfPerson(viewerId) === ownDomain) {
    u.searchParams.set(VIEWER_PARAM, viewerId);
  }
  const finalUrl = u.toString();
  const headers = { ...extraHeaders };
  try {
    await signHttpRequest({ method: "GET", url: finalUrl, headers });
  } catch {
    // No signing key available: fall back to a plain (public-only) request
    // rather than failing reads that never needed a signature.
    return { url, headers: { ...extraHeaders } };
  }
  return { url: finalUrl, headers };
}
