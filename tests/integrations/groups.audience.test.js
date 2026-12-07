// Groups are public or community (this server) only -- never scoped to a
// circle, another group or a person (Josh, 2026-12-07). Both Create and
// Update refuse any other `to`; the app's group form offers only these two.

let User, Group, Create, Update;

const ME = "@grouper@kwln.org";

beforeAll(async () => {
  ({ User, Group } = await import("#schema"));
  ({ default: Create } = await import("#ActivityParser/handlers/Create/index.js"));
  ({ default: Update } = await import("#ActivityParser/handlers/Update/index.js"));
  await User.create({ username: "grouper", password: "grouperpass", email: "grouper@example.com", emailVerified: true });
});

async function createGroup(to, name = "Audience test") {
  return Create({
    type: "Create",
    actorId: ME,
    objectType: "Group",
    to,
    canReply: "@public",
    canReact: "@public",
    object: { type: "Group", name, summary: "x", rsvpPolicy: "open", to },
  });
}

async function makeCircle() {
  const res = await Create({
    type: "Create",
    actorId: ME,
    objectType: "Circle",
    to: ME,
    canReply: ME,
    canReact: ME,
    object: { type: "Circle", name: "Pals", members: [], to: ME },
  });
  expect(res.error).toBeUndefined();
  return res.created?.id || res.result?.id;
}

test("a group can be created public or community", async () => {
  for (const to of ["@public", "@kwln.org"]) {
    const res = await createGroup(to, `ok ${to}`);
    expect(res.error).toBeUndefined();
    const id = res.created?.id || res.result?.id;
    expect((await Group.findOne({ id }).lean()).to).toBe(to);
  }
});

test("creating a circle-scoped, person-scoped or foreign-server group is refused", async () => {
  const circleId = await makeCircle();
  for (const to of [circleId, ME, "@other.example"]) {
    const before = await Group.countDocuments({ name: `bad ${to}` });
    const res = await createGroup(to, `bad ${to}`);
    expect(res.error).toMatch(/Group must be addressed/);
    expect(await Group.countDocuments({ name: `bad ${to}` })).toBe(before);
  }
});

test("updating a group to anything but public or community is refused", async () => {
  const res = await createGroup("@public", "edit me");
  expect(res.error).toBeUndefined();
  const id = res.created?.id || res.result?.id;
  const circleId = await makeCircle();

  const bad = await Update({
    type: "Update", actorId: ME, objectType: "Group", target: id,
    object: { to: circleId },
  });
  expect(bad.error).toMatch(/Group must be addressed/);
  expect((await Group.findOne({ id }).lean()).to).toBe("@public");

  const ok = await Update({
    type: "Update", actorId: ME, objectType: "Group", target: id,
    object: { to: "@kwln.org" },
  });
  expect(ok.error).toBeUndefined();
  expect((await Group.findOne({ id }).lean()).to).toBe("@kwln.org");
});
