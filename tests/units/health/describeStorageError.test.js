// /health's storage message: HEAD errors have no body, so the S3 client says
// only "UnknownError"; the status code is turned into a hint.
import { describeStorageError } from "../../../routes/health/index.js";

const headError = (status) =>
  Object.assign(new Error("UnknownError"), { name: "Unknown", $metadata: { httpStatusCode: status } });

test("403 points at the keys", () => {
  expect(describeStorageError(headError(403))).toMatch(/S3_ACCESS_KEY and S3_SECRET_KEY/);
});

test("400 points at the region", () => {
  expect(describeStorageError(headError(400))).toMatch(/S3_REGION/);
});

test("a real message is kept as it is", () => {
  const err = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3900"), { code: "ECONNREFUSED" });
  expect(describeStorageError(err)).toBe("connect ECONNREFUSED 127.0.0.1:3900");
});
