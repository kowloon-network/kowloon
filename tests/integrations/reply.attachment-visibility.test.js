// Attachments on OUR users' replies follow the post the reply hangs off.
//
// A Reply's own `to` is always blank (it inherits from its root post), and
// the Reply handler never linked attached files to anything -- so a file on a
// reply to a circle-only post stayed `to: "@public"` and anyone holding its
// URL could fetch it (2026-12-01). Now:
//   - the handler ties the author's own uploads to the ROOT post;
//   - a file whose parent is a Reply resolves through to that root, never
//     reading the blank `to` as public;
//   - for a root hosted on another server, that server (which lists the
//     thread and caches the bytes) may fetch it signed; nobody else can.

import crypto from "node:crypto";

const PEER = "peer.example";
const THIRD = "third.example";
const keys = {};
let realFetch;
let AUTHOR, File, Reply, ReplyHandler, circlePostId, DOMAIN;

function makeKey(domain) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  keys[`https://${domain}/users/@${domain}`] = { privateKey, pem: publicKey.export({ type: "spki", format: "pem" }) };
}

async function get(path, signer) {
  const url = new URL(path, new URL(global.__TEST_BASE_URL__));
  const headers = {};
  if (signer) {
    const actorUrl = `https://${signer}/users/@${signer}`;
    const date = new Date().toUTCString();
    const s = crypto.createSign("SHA256");
    s.update([`(request-target): get ${url.pathname + url.search}`, `host: ${url.host}`, `date: ${date}`].join("\n"));
    headers.date = date;
    headers.signature = `keyId="${actorUrl}#main-key",algorithm="rsa-sha256",headers="(request-target) host date",signature="${s.sign(keys[actorUrl].privateKey, "base64")}"`;
  }
  return (await realFetch(url, { headers })).status;
}

const fileUrl = (id) => `/files/${encodeURIComponent(id)}`;

beforeAll(async () => {
  process.env.ALLOW_PRIVATE_FETCH = "true";
  makeKey(PEER);
  makeKey(THIRD);
  realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const actor = String(input?.url || input).split("#")[0];
    if (keys[actor]) {
      return new Response(JSON.stringify({ id: actor, publicKey: { publicKeyPem: keys[actor].pem } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  };

  const { Circle, User } = await import("#schema");
  ({ File, Reply } = await import("#schema"));
  const { getServerSettings } = await import("#methods/settings/schemaHelpers.js");
  DOMAIN = getServerSettings().domain;
  AUTHOR = `@raauthor@${DOMAIN}`;
  const { default: Create } = await import("#ActivityParser/handlers/Create/index.js");
  ({ default: ReplyHandler } = await import("#ActivityParser/handlers/Reply/index.js"));
  await User.create({ username: "raauthor", password: "raauthorpass", email: "ra@example.com", emailVerified: true });
  const circle = await Circle.create({ name: "Friends", actorId: AUTHOR, to: AUTHOR, members: [{ id: AUTHOR }] });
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

async function upload(n) {
  const f = await File.create({
    actorId: AUTHOR, to: "@public", mediaType: "image/png", type: "Image", extension: "png",
    originalFileName: `r${n}.png`, storageKey: `test/r${n}.png`, url: "pending",
  });
  return f.id;
}

test("our user's reply attachment is tied to the root post and not public", async () => {
  const fileId = await upload(1);
  const r = await ReplyHandler({
    type: "Reply", actorId: AUTHOR, objectType: "Reply", to: circlePostId,
    object: { source: { content: "see pic" }, attachments: [{ fileId }] },
  });
  expect(r.error).toBeUndefined();
  expect((await File.findOne({ id: fileId }).lean()).parentObject).toBe(circlePostId);
  expect(await get(fileUrl(fileId))).toBe(401);
});

test("a file already linked to a Reply resolves through to the root, not public", async () => {
  const fileId = await upload(2);
  const reply = await Reply.create({
    actorId: AUTHOR, actor: { id: AUTHOR }, target: circlePostId, parent: circlePostId,
    to: "", canReply: "", canReact: "", source: { content: "x", mediaType: "text/markdown" },
  });
  await File.updateOne({ id: fileId }, { $set: { parentObject: reply.id } });
  expect(await get(fileUrl(fileId))).toBe(401);
});

test("on a reply to a post hosted elsewhere, only that host may fetch the file", async () => {
  const fileId = await upload(3);
  await File.updateOne({ id: fileId }, { $set: { parentObject: `post:00000000000000000000aa01@${PEER}` } });
  expect(await get(fileUrl(fileId))).toBe(401);
  expect([401, 403]).toContain(await get(fileUrl(fileId), THIRD));
  expect([401, 403]).not.toContain(await get(fileUrl(fileId), PEER));
});
