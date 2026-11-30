// /ActivityParser/handlers/utils/getFederationTargets.js
/**
 * Common helper for determining federation targets based on addressing
 * @param {Object} activity - The activity envelope
 * @param {Object} created - The created object (optional)
 * @returns {Promise<FederationRequirements>}
 */
export default async function getFederationTargets(activity, created) {
  // Prefer 'to' from created object, fall back to activity
  const to = created?.to || activity?.to;
  const actorId = created?.actorId || activity?.actorId;

  // Determine if federation is needed based on addressing
  if (to === "@public") {
    // Public posts go to all followers of the actor
    return {
      shouldFederate: true,
      scope: "followers",
      actorId,
    };
  }

  if (to?.startsWith("@") && to !== "@public") {
    // "@user@domain" is a single person ("only me"), not a server: nothing
    // to send. It used to be read as the domain "user@domain" and queued a
    // delivery of the private post to a bogus address (2026-11-29 audit).
    if (to.indexOf("@", 1) !== -1) return { shouldFederate: false };
    // Domain-scoped: only send to that domain -- a real host name, never an
    // IP address or localhost (a post addressed to "@10.0.0.5" made the
    // server POST to an internal address).
    const domain = to.slice(1).toLowerCase();
    if (!isPlausibleHostname(domain)) return { shouldFederate: false };
    return {
      shouldFederate: true,
      scope: "domain",
      domains: [domain],
    };
  }

  if (to?.startsWith("circle:")) {
    // Circle: send to all members of the circle
    return {
      shouldFederate: true,
      scope: "circle",
      circleId: to,
    };
  }

  if (to?.startsWith("group:")) {
    // Groups are server-only for now (beta, 2026-11-24): nothing addressed
    // to a group leaves this server. See ActivityParser/handlers/Join.
    return { shouldFederate: false };
  }

  // Default: no federation
  return {
    shouldFederate: false,
  };
}

// A public DNS name: dotted labels, a letter in the last label, and not
// localhost or an IP literal.
function isPlausibleHostname(d) {
  if (!d || d.length > 253 || d === "localhost" || d.endsWith(".localhost")) return false;
  if (/^[0-9.]+$/.test(d) || d.includes(":") || d.includes("[")) return false;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) return false;
  return /[a-z]/.test(d.split(".").pop());
}
