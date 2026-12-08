// Admin Posts and Users lists: ?q= search (exact id or text), plus the
// Users "All" filter (deleted=include) that the app's All tab relies on.

import { TestClient } from "../helpers/client.js";

let User, Post, Settings, Circle, Create;
let admin;
let notePostId;

const AUTHOR = "@lsauthor@kwln.org";

beforeAll(async () => {
  ({ User, Post, Settings, Circle } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));

  // isServerAdmin() is admin-circle membership; jest.setup.js doesn't add it.
  const setting = await Settings.findOne({ name: "adminCircle" }).lean();
  await Circle.updateOne(
    { id: setting.value },
    { $addToSet: { members: { id: "@admin@kwln.org", name: "Admin" } } }
  );

  await User.create({
    username: "lsauthor", password: "lsauthorpass", email: "searchable-mail@example.com",
    emailVerified: true, profile: { name: "Quentin Listsearch" },
  });
  await User.create({
    username: "lsgone", password: "lsgonepass", email: "lsgone@example.com",
    emailVerified: true, profile: { name: "Gone Person" },
  });
  await User.updateOne({ id: "@lsgone@kwln.org" }, { $set: { deletedAt: new Date(), active: false } });

  const mk = async (object) => {
    const res = await Create({
      type: "Create", actorId: AUTHOR, objectType: "Post", to: "@public", canReply: "@public", canReact: "@public",
      object: { to: "@public", ...object },
    });
    expect(res.error).toBeUndefined();
    return res.created?.id || res.result?.id;
  };
  notePostId = await mk({ type: "Note", source: { content: "the zanzibar marmalade incident" } });
  await mk({ type: "Article", title: "Totally Unrelated Headline", source: { content: "nothing to see" } });
  await mk({ type: "Note", source: { content: "price is $5 (a.k.a. cheap)" } });

  admin = new TestClient({ baseURL: global.__TEST_BASE_URL__ });
  await admin.login("admin", "adminpass");
});

const ids = (json) => (json.orderedItems || json.items || []).map((x) => x.id);

describe("GET /admin/posts?q=", () => {
  test("matches body text case-insensitively, partial words included", async () => {
    const { status, json } = await admin.request("/admin/posts?q=ZANZIB");
    expect(status).toBe(200);
    expect(ids(json)).toEqual([notePostId]);
  });

  test("matches title text", async () => {
    const { json } = await admin.request("/admin/posts?q=unrelated%20headline");
    expect(ids(json)).toHaveLength(1);
  });

  test("matches an exact post id", async () => {
    const { json } = await admin.request(`/admin/posts?q=${encodeURIComponent(notePostId)}`);
    expect(ids(json)).toEqual([notePostId]);
  });

  test("regex characters are literal, not patterns", async () => {
    const lit = await admin.request(`/admin/posts?q=${encodeURIComponent("$5 (a.k.a.")}`);
    expect(lit.status).toBe(200);
    expect(ids(lit.json)).toHaveLength(1);
    const dot = await admin.request(`/admin/posts?q=${encodeURIComponent(".*")}`);
    expect(dot.status).toBe(200);
    expect(ids(dot.json)).toHaveLength(0);
  });

  test("no match is an empty list, not an error", async () => {
    const { status, json } = await admin.request("/admin/posts?q=nothingmatchesthisxyz");
    expect(status).toBe(200);
    expect(ids(json)).toHaveLength(0);
  });
});

describe("GET /admin/users?q=", () => {
  test("matches display name, username, email and id", async () => {
    for (const q of ["quentin list", "LSAUTH", "searchable-mail", "@lsauthor@kwln.org"]) {
      const { status, json } = await admin.request(`/admin/users?q=${encodeURIComponent(q)}`);
      expect(status).toBe(200);
      expect(ids(json)).toContain(AUTHOR);
    }
  });

  test("the older ?search= name still works", async () => {
    const { json } = await admin.request("/admin/users?search=quentin");
    expect(ids(json)).toContain(AUTHOR);
  });

  test("regex input is escaped", async () => {
    const { status, json } = await admin.request(`/admin/users?q=${encodeURIComponent(".*")}`);
    expect(status).toBe(200);
    expect(ids(json)).toHaveLength(0);
  });

  test("deleted=include (the All tab) lists deleted accounts alongside live ones", async () => {
    const all = await admin.request("/admin/users?deleted=include");
    expect(ids(all.json)).toEqual(expect.arrayContaining([AUTHOR, "@lsgone@kwln.org"]));
    const active = await admin.request("/admin/users");
    expect(ids(active.json)).toContain(AUTHOR);
    expect(ids(active.json)).not.toContain("@lsgone@kwln.org");
  });
});
