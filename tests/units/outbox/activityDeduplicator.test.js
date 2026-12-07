// The outbox duplicate guard must not refuse a second edit of the same post.
// Regression (2026-12-06): changing only a post's audience right after saving
// it was rejected with "Duplicate activity", because the hash only looked at
// the body text.
import { activityDeduplicator } from "../../../routes/middleware/rateLimiter.js";

// CI runs with RATE_LIMITING_ENABLED=false, which also switches the guard off;
// this file tests the guard itself, so turn it on here (as in production).
const saved = process.env.RATE_LIMITING_ENABLED;
beforeAll(() => { process.env.RATE_LIMITING_ENABLED = "true"; });
afterAll(() => { process.env.RATE_LIMITING_ENABLED = saved; });

function run(body, userId = "@dedup-test@example.org") {
  let status = 200;
  let nextCalled = false;
  const res = {
    statusCode: 200,
    status(code) { status = code; this.statusCode = code; return this; },
    json() { return this; },
    on() {},
  };
  activityDeduplicator({ method: "POST", body, user: { id: userId } }, res, () => { nextCalled = true; });
  return { status, nextCalled };
}

test("editing a post's audience twice in a row is allowed", () => {
  const edit = (to) => ({
    type: "Update",
    objectType: "Post",
    target: "post:abc@example.org",
    object: { source: { content: "<p>same text</p>" }, to },
  });
  expect(run(edit("@public")).nextCalled).toBe(true);
  expect(run(edit("circle:xyz@example.org")).nextCalled).toBe(true);
  // Even an identical repeat edit is harmless (idempotent) and goes through.
  expect(run(edit("circle:xyz@example.org")).nextCalled).toBe(true);
});

test("an identical post created twice in a row is still refused", () => {
  const create = {
    type: "Create",
    objectType: "Post",
    object: { type: "Note", source: { content: "<p>double tap</p>" } },
    to: "@public",
  };
  expect(run(create, "@dedup-create@example.org").nextCalled).toBe(true);
  const second = run(create, "@dedup-create@example.org");
  expect(second.nextCalled).toBe(false);
  expect(second.status).toBe(409);
});
