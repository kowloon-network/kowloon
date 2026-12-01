// Attachments on a reply from ANOTHER server to one of our restricted posts.
//
// The thread is listed from here (routes/posts/replies.js) -- also for people
// on other servers, whose own server proxies the signed, on-behalf request --
// and its attachment URLs point at OUR /files/:id proxy. But nothing ever
// made a File record for the peer's file id: feed posts get their media
// hydrated by pullFromRemote, inbound replies never did. So every such
// attachment answered 404 "File not found", for every viewer.
//
// Now the Reply handler caches the peer's files (signed fetch, so restricted
// media works) and ties them to the reply's root post, so they are gated
// exactly like that post. A reply that arrived before the fix self-heals the
// first time its attachment is requested.
//
// The peer server is simulated with a throwaway key and a stubbed fetch
// (same harness as federation.replies-on-behalf.test.js).

import crypto from "node:crypto";
import { useMemoryStorageIfNoBucket } from "../helpers/memoryStorage.js";

const PEER = "peer.example";
const THIRD = "third.example";
const INSIDER = `@fainsider@${PEER}`;
const PEER_FILE = `file:0000000000000000000000f1@${PEER}`;
const OLD_FILE = `file:0000000000000000000000f2@${PEER}`;
const THIRD_FILE = `file:0000000000000000000000f3@${THIRD}`;

let AUTHOR;
let ReplyHandler, File, Reply;
let circlePostId;
const keys = {};
let realFetch;
const peerRequests = [];

function makeKey(domain) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  keys[`https://${domain}/users/@${domain}`] = { privateKey, pem: publicKey.export({ type: "spki", format: "pem" }) };
}

async function signedGet(path, domain) {
  const url = new URL(path, new URL(global.__TEST_BASE_URL__));
  const actorUrl = `https://${domain}/users/@${domain}`;
  const date = new Date().toUTCString();
  const s = crypto.createSign("SHA256");
  s.update([`(request-target): get ${url.pathname + url.search}`, `host: ${url.host}`, `date: ${date}`].join("\n"));
  const signature = s.sign(keys[actorUrl].privateKey, "base64");
  const res = await realFetch(url, {
    headers: {
      accept: "application/json",
      date,
      signature: `keyId="${actorUrl}#main-key",algorithm="rsa-sha256",headers="(request-target) host date",signature="${signature}"`,
    },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const onTestServer = (u) => {
  const x = new URL(u);
  return new URL(x.pathname + x.search, new URL(global.__TEST_BASE_URL__));
};

const repliesAs = (viewer) =>
  signedGet(`/posts/${encodeURIComponent(circlePostId)}/replies?viewer=${encodeURIComponent(viewer)}`, PEER);

beforeAll(async () => {
  process.env.ALLOW_PRIVATE_FETCH = "true";
  await useMemoryStorageIfNoBucket(); // CI has no MinIO
  makeKey(PEER);
  realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = String(input?.url || input);
    const actor = u.split("#")[0];
    if (keys[actor]) {
      return new Response(JSON.stringify({ id: actor, publicKey: { publicKeyPem: keys[actor].pem } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    for (const host of [PEER, THIRD]) {
      if (!u.startsWith(`https://${host}/files/`)) continue;
      peerRequests.push(u);
      const id = decodeURIComponent(u.slice(`https://${host}/files/`.length).split("/")[0].split("?")[0]);
      if (u.includes("/meta")) {
        return new Response(JSON.stringify({ file: { id, actorId: INSIDER, mediaType: "image/png", type: "Image", to: "@public", extension: "png" } }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(Buffer.from(`bytes-of-${id}`), { status: 200, headers: { "content-type": "image/png" } });
    }
    return realFetch(input, init);
  };

  const { Circle, User } = await import("#schema");
  ({ File, Reply } = await import("#schema"));
  const { getServerSettings } = await import("#methods/settings/schemaHelpers.js");
  AUTHOR = `@faauthor@${getServerSettings().domain}`;
  const { default: Create } = await import("#ActivityParser/handlers/Create/index.js");
  ({ default: ReplyHandler } = await import("#ActivityParser/handlers/Reply/index.js"));
  await User.create({ username: "faauthor", password: "faauthorpass", email: "fa@example.com", emailVerified: true });
  const circle = await Circle.create({ name: "Friends", actorId: AUTHOR, to: AUTHOR, members: [{ id: INSIDER }] });
  const res = await Create({
    type: "Create", actorId: AUTHOR, objectType: "Post", to: circle.id, canReply: circle.id, canReact: circle.id,
    object: { type: "Note", source: { content: "circle only" }, to: circle.id, canReply: circle.id, canReact: circle.id },
  });
  expect(res.error).toBeUndefined();
  circlePostId = res.created?.id || res.result?.id;
});

afterAll(() => {
  if (realFetch) globalThis.fetch = realFetch;
  delete process.env.ALLOW_PRIVATE_FETCH;
});

test("a peer's reply attachment on our circle-only post is served to a viewer who can see it", async () => {
  const r = await ReplyHandler({
    type: "Reply", actorId: INSIDER, objectType: "Reply", to: circlePostId,
    actor: { id: INSIDER, name: "Insider" },
    object: {
      source: { content: "look" },
      attachments: [
        // As it arrives over federation: the peer's proxy URL for its file.
        { url: `https://${PEER}/files/${encodeURIComponent(PEER_FILE)}`, mediaType: "image/png", name: "pic" },
        // A file from some OTHER server: the peer may not attach that here.
        { url: `https://${THIRD}/files/${encodeURIComponent(THIRD_FILE)}`, mediaType: "image/png", name: "not theirs" },
      ],
    },
  });
  expect(r.error).toBeUndefined();

  const shadow = await File.findOne({ id: PEER_FILE }).lean();
  expect(shadow?.parentObject).toBe(circlePostId); // gated like the root post
  expect(shadow?.storageKey).toBeTruthy(); // bytes cached at receipt

  // Never adopted: not the replying server's own file.
  expect(await File.findOne({ id: THIRD_FILE }).lean()).toBeNull();
  expect(peerRequests.some((u) => u.includes(THIRD))).toBe(false);

  const list = await repliesAs(INSIDER);
  expect(list.status).toBe(200);
  const att = list.body.orderedItems[0].attachments.find((a) => a.fileId === PEER_FILE);
  const res = await realFetch(onTestServer(att.url));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe(`bytes-of-${PEER_FILE}`);
});

test("without the signed URL the attachment stays as private as the post", async () => {
  const anon = await realFetch(onTestServer(`https://x/files/${PEER_FILE}`));
  expect(anon.status).toBe(401);
});

test("a reply that arrived before the fix self-heals on first request", async () => {
  // Stored the old way: attachment on the reply, no File record at all.
  const old = await Reply.create({
    actorId: INSIDER, actor: { id: INSIDER, name: "Insider" }, target: circlePostId, parent: circlePostId,
    to: "", canReply: "", canReact: "", source: { content: "older", mediaType: "text/markdown" },
    attachments: [{ fileId: OLD_FILE, mediaType: "image/png", kind: "photo" }],
  });
  expect(await File.findOne({ id: OLD_FILE }).lean()).toBeNull();

  const list = await repliesAs(INSIDER);
  const item = list.body.orderedItems.find((i) => i.id === old.id);
  const res = await realFetch(onTestServer(item.attachments[0].url));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe(`bytes-of-${OLD_FILE}`);
  expect((await File.findOne({ id: OLD_FILE }).lean())?.parentObject).toBe(circlePostId);
});

test("an id no stored reply references is not fetched on demand", async () => {
  const before = peerRequests.length;
  const res = await realFetch(onTestServer(`https://x/files/file:0000000000000000000000f9@${PEER}`));
  expect(res.status).toBe(404);
  expect(peerRequests.length).toBe(before);
});
