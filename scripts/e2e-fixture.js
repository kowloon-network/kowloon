// scripts/e2e-fixture.js
//
// Prepares a server for the browser end-to-end tests (frontend/e2e). Run it
// against a TEST database only -- it creates accounts and an invite:
//
//   MONGO_URI=mongodb://localhost:27018/kowloon1 DOMAIN=kwln1.local \
//     node scripts/e2e-fixture.js
//
// Prints one line of JSON for the test runner:
//   { domain, inviteCode, user, other, admin }   (each { username, password, id })
//
// Idempotent: the two fixed accounts are created once and their passwords
// reset on every run; a fresh open invite is made each time.

import mongoose from "mongoose";

const uri = process.env.MONGO_URI;
const domain = process.env.DOMAIN;
if (!uri || !domain) {
  console.error("MONGO_URI and DOMAIN are required");
  process.exit(1);
}
if (/kwln\.(social|city|dev)|handmaidsoflv|kowloon\.network/.test(domain)) {
  console.error(`Refusing to run against a live server (${domain})`);
  process.exit(1);
}

await mongoose.connect(uri);
const { User, Invite, Settings, Circle } = await import("#schema");
const { loadSettings } = await import("#methods/settings/cache.js");
await loadSettings(Settings);

const PASSWORD = "e2e-Pass-12345";

async function ensureUser(username, name) {
  let u = await User.findOne({ username });
  if (!u) {
    u = await User.create({
      username,
      password: PASSWORD,
      email: `${username}@example.com`,
      profile: { name },
      emailVerified: true,
    });
  } else {
    // Reset anything a previous run may have changed.
    u.password = PASSWORD;
    u.active = true;
    u.profile = { ...(u.profile?.toObject?.() || u.profile || {}), name };
    await u.save();
  }
  return { username, password: PASSWORD, id: u.id };
}

const user = await ensureUser("e2ealice", "E2E Alice");
const other = await ensureUser("e2ebob", "E2E Bob");
const admin = await ensureUser("e2eadmin", "E2E Admin");

// e2eadmin is a server admin, so the suite can exercise the admin pages.
const ac = await Settings.findOne({ name: "adminCircle" }).lean();
await Circle.updateOne(
  { id: ac.value, "members.id": { $ne: admin.id } },
  { $push: { members: { id: admin.id, name: "E2E Admin" } }, $inc: { memberCount: 1 } }
);

// Something for the Discover feed to show on a fresh database: public posts
// by two people, an open public group and a public circle with members.
// Created once (looked up by name/marker), through the normal activity
// pipeline so feeds and counts are real.
{
  const { default: createActivity } = await import("#methods/activities/create.js");
  const { Group, Post } = await import("#schema");
  const act = async (a) => {
    const r = await createActivity(a);
    if (r?.error) throw new Error(`e2e fixture: ${a.type} ${a.objectType}: ${r.error}`);
    return r;
  };
  const MARK = "e2e discover seed";
  const have = await Post.countDocuments({ "source.content": { $regex: MARK }, deletedAt: null });
  if (have < 6) {
    for (const [who, n] of [[user.id, 3], [admin.id, 3]]) {
      for (let i = 1; i <= n; i++) {
        await act({
          type: "Create", objectType: "Post", actorId: who, to: "@public", canReply: "@public", canReact: "@public",
          object: { type: "Note", source: { content: `${MARK}: note ${i} from ${who}` }, to: "@public" },
        });
      }
    }
  }
  if (!(await Group.exists({ name: "E2E Discover Group" }))) {
    await act({
      type: "Create", objectType: "Group", actorId: admin.id, to: "@public", canReply: "@public", canReact: "@public",
      object: { type: "Group", name: "E2E Discover Group", summary: "An open group for the Discover tests.", rsvpPolicy: "open", to: "@public" },
    });
  }
  if (!(await Circle.exists({ name: "E2E Discover Circle", actorId: user.id }))) {
    await Circle.create({
      name: "E2E Discover Circle", summary: "A public circle for the Discover tests.", type: "Circle",
      actorId: user.id, to: "@public", canReply: "@public", canReact: "@public",
      members: [{ id: other.id, name: "E2E Bob" }, { id: admin.id, name: "E2E Admin" }],
      memberCount: 2,
    });
  }
}

const invite = await Invite.createOpen(admin.id, {
  maxRedemptions: 20,
  expiresAt: new Date(Date.now() + 864e5),
  note: "e2e test run",
});

console.log(JSON.stringify({ domain, inviteCode: invite.code, user, other, admin }));
await mongoose.disconnect();
