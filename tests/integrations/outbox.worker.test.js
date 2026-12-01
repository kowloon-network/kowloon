// Outbound federation worker: atomic claim (no double-send when batches
// overlap), due-only selection (backed-off jobs don't starve due ones), and
// expired-lease re-queue.
import Outbox from "#schema/Outbox.js";
import { processOutboxBatch, startOutboxWorker } from "#methods/federation/outboxWorker.js";
import { guardedTick, withDeadline } from "#methods/workers/stallGuard.js";

const realFetch = global.fetch;
let sends;

function mkJob(n, deliveryOverrides = {}) {
  return Outbox.create({
    activityId: `activity:test${n}@x`,
    activity: { type: "Create", id: `activity:test${n}@x` },
    createdBy: "@a@x",
    deliveries: [
      {
        target: `@b${n}@remote.example`,
        inboxUrl: `https://remote.example/inbox/${n}`,
        host: "remote.example",
        idempotencyKey: `k${n}`,
        ...deliveryOverrides,
      },
    ],
  });
}

beforeEach(async () => {
  await Outbox.deleteMany({});
  sends = [];
  global.fetch = async (url, opts) => {
    sends.push(url);
    expect(opts.signal).toBeDefined(); // real timeout, not the ignored `timeout` option
    await new Promise((r) => setTimeout(r, 50));
    return new Response("ok", { status: 202 });
  };
});

afterAll(() => {
  global.fetch = realFetch;
});

test("overlapping batches deliver each delivery exactly once", async () => {
  await mkJob(1);
  await mkJob(2);
  await Promise.all([processOutboxBatch(), processOutboxBatch(), processOutboxBatch()]);
  expect(sends.sort()).toEqual([
    "https://remote.example/inbox/1",
    "https://remote.example/inbox/2",
  ]);
  const jobs = await Outbox.find({}).lean();
  for (const j of jobs) {
    expect(j.deliveries[0].status).toBe("delivered");
    expect(j.deliveries[0].attempts).toBe(1);
    expect(j.status).toBe("delivered");
    expect(j.counts.pending).toBe(0);
  }
});

test("backed-off jobs do not starve due ones", async () => {
  const future = new Date(Date.now() + 3600_000);
  for (let i = 0; i < 12; i++) await mkJob(100 + i, { nextAttemptAt: future });
  await mkJob(999);
  await processOutboxBatch();
  expect(sends).toEqual(["https://remote.example/inbox/999"]);
});

test("expired lease is re-queued and delivered", async () => {
  await mkJob(7, {
    status: "delivering",
    leaseUntil: new Date(Date.now() - 1000),
    attempts: 1,
  });
  await processOutboxBatch();
  expect(sends).toEqual(["https://remote.example/inbox/7"]);
  const j = await Outbox.findOne({}).lean();
  expect(j.deliveries[0].status).toBe("delivered");
  expect(j.deliveries[0].attempts).toBe(2);
});

test("live lease is not stolen", async () => {
  await mkJob(8, {
    status: "delivering",
    leaseUntil: new Date(Date.now() + 60_000),
    attempts: 1,
  });
  await processOutboxBatch();
  expect(sends).toEqual([]);
});

// --- Losing the database (2026-12) ---------------------------------------
// The worker skipped ticks while a batch was running. A batch stuck on a
// Mongo call that never returns (connection dropped mid-query; the driver
// has no socket timeout by default) left that flag set forever: outbound
// federation stopped until a restart. Now a batch that runs past stallMs is
// treated as wedged and the worker starts a fresh one.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("a batch that never finishes does not stop the worker for good", async () => {
  let calls = 0;
  const batch = () => {
    calls++;
    if (calls === 1) return new Promise(() => {}); // wedged forever
    return Promise.resolve(0);
  };
  const handle = startOutboxWorker(10, { stallMs: 100, batch });
  try {
    await sleep(60);
    expect(calls).toBe(1); // still inside the stall window: ticks skipped
    await sleep(250);
    expect(calls).toBeGreaterThan(1); // recovered on its own
  } finally {
    clearInterval(handle);
  }
});

test("database errors in a batch don't stop later batches", async () => {
  let calls = 0;
  const batch = async () => {
    calls++;
    if (calls <= 2) throw new Error("MongoNetworkError: connection 1 to 127.0.0.1:27017 closed");
    return 0;
  };
  const handle = startOutboxWorker(10, { stallMs: 1000, batch });
  try {
    await sleep(150);
    expect(calls).toBeGreaterThan(3);
  } finally {
    clearInterval(handle);
  }
});

test("a wedged run settling late doesn't release the newer run's slot", async () => {
  let t = 0;
  let releaseOld;
  let releaseNew;
  let runs = 0;
  const tick = guardedTick(
    () => {
      runs++;
      return new Promise((r) => (runs === 1 ? (releaseOld = r) : (releaseNew = r)));
    },
    { stallMs: 100, now: () => t }
  );
  tick(); // run 1 starts at t=0
  t = 150;
  tick(); // run 1 stalled -> run 2 starts
  expect(runs).toBe(2);
  releaseOld(); // the old run finally returns
  await sleep(0);
  t = 160;
  expect(await tick()).toBe(false); // run 2 still holds the slot
  releaseNew();
});

test("withDeadline stops waiting on a call that never returns", async () => {
  await expect(withDeadline(new Promise(() => {}), 30, "pull")).rejects.toThrow(/did not finish/);
  await expect(withDeadline(Promise.resolve(7), 30)).resolves.toBe(7);
});

test("after a real disconnect/reconnect the batch works again", async () => {
  const mongoose = (await import("mongoose")).default;
  const connUri = mongoose.connection._connectionString;
  expect(connUri).toBeTruthy();
  await mkJob(42);
  await mongoose.connection.close();
  // While disconnected a batch fails or waits -- it must not wedge.
  const during = processOutboxBatch().catch((e) => e);
  await mongoose.connect(connUri);
  await during;
  await processOutboxBatch();
  const j = await Outbox.findOne({ activityId: "activity:test42@x" }).lean();
  expect(j.deliveries[0].status).toBe("delivered");
}, 30000);
