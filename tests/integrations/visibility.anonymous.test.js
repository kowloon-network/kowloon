// 2026-11-29 audit: signed-out viewers get the same visibility rules.

import { TestClient } from "../helpers/client.js";

let User, Bookmark;
const anon = () => new TestClient({ baseURL: global.__TEST_BASE_URL__ });

beforeAll(async () => {
  ({ User, Bookmark } = await import("#schema"));
  await User.create({ username: "anonpub", password: "anonpubpass", email: "ap@example.com", emailVerified: true });
  await User.create({ username: "anongone", password: "anongonepass", email: "ag@example.com", emailVerified: true });
  await User.updateOne({ id: "@anongone@kwln.org" }, { $set: { active: false } });
});

test("a public profile is still visible signed out", async () => {
  expect((await anon().request("/users/%40anonpub%40kwln.org")).status).toBe(200);
});

test("a deactivated profile isn't shown to signed-out viewers", async () => {
  expect((await anon().request("/users/%40anongone%40kwln.org")).status).not.toBe(200);
});

test("a public bookmark inside a private folder is hidden when signed out", async () => {
  const owner = "@anonpub@kwln.org";
  const folder = await Bookmark.create({ actorId: owner, ownerId: owner, type: "Folder", name: "Private", to: owner });
  const bm = await Bookmark.create({ actorId: owner, ownerId: owner, type: "Bookmark", href: "https://example.com", name: "inside", to: "@public", parentFolder: folder.id });
  expect((await anon().request(`/bookmarks/${encodeURIComponent(bm.id)}`)).status).not.toBe(200);
});
