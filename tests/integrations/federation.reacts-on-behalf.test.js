// Reactions to a NON-PUBLIC post, read by a person on another Kowloon server.
// Same model as federation.replies-on-behalf.test.js.
//
// That person never asks us directly: their own server signs a GET to
// /posts/:id/reacts naming them (?viewer=, methods/federation/signedViewer.js).
// We verify the signature, check the viewer belongs to the signing server,
// then apply our normal live visibility rules for that viewer.
//
// The peer server is simulated: a throwaway RSA key whose keyId URL is
// answered by a stubbed fetch (ALLOW_PRIVATE_FETCH skips the DNS-based SSRF
// check, which would otherwise refuse the fake host before fetch is called).

import crypto from "node:crypto";

const PEER = "peer.example";
const OTHER = "other.example";
const AUTHOR = "@xauthor@kwln.org";
const INSIDER = `@xinsider@${PEER}`; // in the author's circle
const OUTSIDER = `@xoutsider@${PEER}`; // not in it

let Create, ReactHandler, Circle, User;
let circlePostId, publicPostId;
const keys = {};
let realFetch;

function makeKey(domain) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  keys[`https://${domain}/users/@${domain}`] = {
    privateKey,
    pem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

// GET `path` on the test server, HTTP-signed as `domain`'s server key.
async function signedGet(path, domain, { sign = true } = {}) {
  const base = new URL(global.__TEST_BASE_URL__);
  const url = new URL(path, base);
  const headers = { accept: "application/json" };
  if (sign) {
    const actorUrl = `https://${domain}/users/@${domain}`;
    const date = new Date().toUTCString();
    const target = url.pathname + url.search;
    const signingString = [
      `(request-target): get ${target}`,
      `host: ${url.host}`,
      `date: ${date}`,
    ].join("\n");
    const s = crypto.createSign("SHA256");
    s.update(signingString);
    const signature = s.sign(keys[actorUrl].privateKey, "base64");
    headers.date = date;
    headers.signature = `keyId="${actorUrl}#main-key",algorithm="rsa-sha256",headers="(request-target) host date",signature="${signature}"`;
  }
  const res = await realFetch(url, { headers });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const reactsPath = (postId, viewer) =>
  `/posts/${encodeURIComponent(postId)}/reacts${viewer ? `?viewer=${encodeURIComponent(viewer)}` : ""}`;

const items = (body) => body.orderedItems || body.items || [];

beforeAll(async () => {
  process.env.ALLOW_PRIVATE_FETCH = "true";
  makeKey(PEER);
  makeKey(OTHER);
  realFetch = globalThis.fetch;
  // Answer key fetches for the simulated peers; everything else is real.
  globalThis.fetch = async (input, init) => {
    const u = String(input?.url || input);
    const actor = u.split("#")[0];
    if (keys[actor]) {
      return new Response(JSON.stringify({ id: actor, publicKey: { publicKeyPem: keys[actor].pem } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  };

  ({ Circle, User } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: ReactHandler } = await import("#ActivityParser/handlers/React/index.js"));
  await User.create({ username: "xauthor", password: "xauthorpass", email: "xa@example.com", emailVerified: true });

  const circle = await Circle.create({ name: "Friends", actorId: AUTHOR, to: AUTHOR, members: [{ id: INSIDER }] });

  async function post(to, text) {
    const res = await Create({
      type: "Create", actorId: AUTHOR, objectType: "Post", to, canReply: to, canReact: to,
      object: { type: "Note", source: { content: text }, to, canReply: to, canReact: to },
    });
    expect(res.error).toBeUndefined();
    return res.created?.id || res.result?.id;
  }
  circlePostId = await post(circle.id, "circle only");
  publicPostId = await post("@public", "for everyone");

  for (const target of [circlePostId, publicPostId]) {
    const r = await ReactHandler({
      type: "React", actorId: AUTHOR, objectType: "React", to: target,
      object: { emoji: "\u2764\uFE0F", name: "heart" },
    });
    expect(r.error).toBeUndefined();
  }
});

afterAll(() => {
  if (realFetch) globalThis.fetch = realFetch;
  delete process.env.ALLOW_PRIVATE_FETCH;
});

test("signed request naming a viewer who can see the post gets its reacts and counts", async () => {
  const res = await signedGet(reactsPath(circlePostId, INSIDER), PEER);
  expect(res.status).toBe(200);
  expect(items(res.body)).toHaveLength(1);
  expect(items(res.body)[0].actorId).toBe(AUTHOR);
  expect(res.body.reactCounts).toEqual([{ emoji: "\u2764\uFE0F", count: 1 }]);
});

test("signed request naming a viewer outside the circle gets nothing", async () => {
  const res = await signedGet(reactsPath(circlePostId, OUTSIDER), PEER);
  expect(res.status).toBe(404);
  expect(items(res.body)).toHaveLength(0);
});

test("a server can't speak for another server's users", async () => {
  // other.example signs, but names peer.example's insider.
  const res = await signedGet(reactsPath(circlePostId, INSIDER), OTHER);
  expect(res.status).toBe(403);
  expect(items(res.body)).toHaveLength(0);
});

test("a server can't speak for OUR users either", async () => {
  const res = await signedGet(reactsPath(circlePostId, AUTHOR), PEER);
  expect(res.status).toBe(403);
});

test("naming a viewer without a signature is anonymous: public only", async () => {
  const hidden = await signedGet(reactsPath(circlePostId, INSIDER), PEER, { sign: false });
  expect(hidden.status).toBe(404);
  expect(items(hidden.body)).toHaveLength(0);

  const open = await signedGet(reactsPath(publicPostId), PEER, { sign: false });
  expect(open.status).toBe(200);
  expect(items(open.body)).toHaveLength(1);
  expect(open.body.reactCounts).toEqual([{ emoji: "\u2764\uFE0F", count: 1 }]);
});

test("a bad signature is refused", async () => {
  // Sign as peer.example, then tamper with the named viewer.
  const base = new URL(global.__TEST_BASE_URL__);
  const signedPath = reactsPath(circlePostId, OUTSIDER);
  const actorUrl = `https://${PEER}/users/@${PEER}`;
  const date = new Date().toUTCString();
  const s = crypto.createSign("SHA256");
  s.update([`(request-target): get ${signedPath}`, `host: ${base.host}`, `date: ${date}`].join("\n"));
  const signature = s.sign(keys[actorUrl].privateKey, "base64");
  const res = await realFetch(new URL(reactsPath(circlePostId, INSIDER), base), {
    headers: {
      date,
      signature: `keyId="${actorUrl}#main-key",algorithm="rsa-sha256",headers="(request-target) host date",signature="${signature}"`,
    },
  });
  expect(res.status).toBe(401);
});

test("a viewer the author has blocked gets nothing", async () => {
  const author = await User.findOne({ id: AUTHOR }).lean();
  await Circle.updateOne({ id: author.circles.blocked }, { $push: { members: { id: INSIDER } } });
  const res = await signedGet(reactsPath(circlePostId, INSIDER), PEER);
  expect(res.status).toBe(404);
  await Circle.updateOne({ id: author.circles.blocked }, { $pull: { members: { id: INSIDER } } });
});

test("requester side: only a LOCAL viewer is ever named, and the request is signed", async () => {
  const { signedViewerRequest } = await import("#methods/federation/signedViewer.js");
  const url = `https://${PEER}/posts/x/reacts?page=2`;

  const mine = await signedViewerRequest(url, AUTHOR);
  expect(new URL(mine.url).searchParams.get("viewer")).toBe(AUTHOR);
  expect(new URL(mine.url).searchParams.get("page")).toBe("2");
  expect(mine.headers.signature).toMatch(/keyId="https:\/\/kwln\.org\/users\/@kwln\.org#main-key"/);

  const foreign = await signedViewerRequest(url, INSIDER);
  expect(new URL(foreign.url).searchParams.has("viewer")).toBe(false);

  const anon = await signedViewerRequest(url, null);
  expect(new URL(anon.url).searchParams.has("viewer")).toBe(false);
});

test("reactions from other servers' people are listed, and the counts agree with the list", async () => {
  // The home server holds every reaction (each React federates to it), so a
  // peer's person's reaction shows up for a remote viewer too.
  const { React } = await import("#schema");
  const { reactCountsFor } = await import("#methods/federation/remoteReacts.js");
  await React.create({
    id: "react:0000000000000000000000aa@kwln.org", type: "React",
    actorId: `@someone@${OTHER}`, server: `@${OTHER}`, target: publicPostId, emoji: "\u{1F44D}", name: "thumbs",
  });
  const before = await reactCountsFor(publicPostId, INSIDER);
  expect(before.reduce((n, r) => n + r.count, 0)).toBe(2);
  const res = await signedGet(reactsPath(publicPostId, INSIDER), PEER);
  expect(res.status).toBe(200);
  expect(items(res.body)).toHaveLength(2);
  expect(res.body.reactCounts).toEqual(before);
  expect(res.body.reactCounts).toHaveLength(2);
});
