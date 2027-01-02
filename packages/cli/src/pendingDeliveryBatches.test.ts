import { expect, test } from "bun:test";
import { createPendingDeliveryBatches } from "./pendingDeliveryBatches";
import { isMachineDeliveredMessage } from "@codecast/shared/contracts";

test("production message content prioritizes direct requests without a human field", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const dispatch = createPendingDeliveryBatches<{ conversation_id: string; content: string }>(async rows => {
    started.push(rows[0].conversation_id);
    await gate;
  }, message => !isMachineDeliveredMessage(message.content));
  const background = Array.from({ length: 20 }, (_, i) => ({ conversation_id: String(i), content: '<scheduled-task title="Check">Check progress</scheduled-task>' }));
  const run = dispatch([...background, { conversation_id: "human", content: "Please continue my work" }]);
  await Bun.sleep(0);
  expect(started).toHaveLength(8);
  expect(started[0]).toBe("human");
  release();
  await run;
});

test("a stalled conversation does not block a human message in another conversation", async () => {
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const calls: string[][] = [];
  const dispatch = createPendingDeliveryBatches<{ conversation_id: string; human?: boolean; content: string }>(async rows => {
    calls.push(rows.map(row => row.content));
    if (rows[0].conversation_id === "old") await stalled;
  });
  const rows = [
    { conversation_id: "old", content: "background" },
    { conversation_id: "new", content: "first", human: true },
    { conversation_id: "new", content: "second", human: true },
  ];
  const first = dispatch(rows);
  await Bun.sleep(0);
  expect(calls).toEqual([["first", "second"], ["background"]]);
  await dispatch([rows[0]]);
  expect(calls).toHaveLength(2);
  release();
  await first;
  expect(calls).toHaveLength(3);
  await dispatch([rows[0]]);
  expect(calls).toHaveLength(4);
});

test("overlapping scans share one concurrency limit", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  const dispatch = createPendingDeliveryBatches(async () => { started++; await gate; });
  const run = dispatch(Array.from({ length: 30 }, (_, i) => ({ conversation_id: String(i) })));
  const overlap = dispatch(Array.from({ length: 10 }, (_, i) => ({ conversation_id: String(i + 30) })));
  await Bun.sleep(0);
  expect(started).toBe(8);
  release();
  await Promise.all([run, overlap]);
  expect(started).toBe(40);
});

test("a failed batch releases its slot and does not strand queued conversations", async () => {
  let calls = 0;
  const dispatch = createPendingDeliveryBatches(async () => { calls++; throw new Error("offline"); });
  const rows = Array.from({ length: 20 }, (_, i) => ({ conversation_id: String(i) }));
  await expect(dispatch(rows)).rejects.toThrow("Pending delivery batches failed");
  expect(calls).toBe(20);
  await expect(dispatch(rows)).rejects.toThrow("Pending delivery batches failed");
  expect(calls).toBe(40);
});

test("a push for a conversation mid-delivery runs once that delivery ends", async () => {
  // The server pushes the next head the moment the previous row leaves "pending",
  // which is before deliver() returns. Dropping that push left the next message
  // waiting for the 60s poll, so a busy session drained one message a minute.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const dispatch = createPendingDeliveryBatches<{ conversation_id: string; content: string }>(async rows => {
    calls.push(rows[0].content);
    if (rows[0].content === "first") await gate;
  });
  const first = dispatch([{ conversation_id: "busy", content: "first" }]);
  await Bun.sleep(0);
  await dispatch([{ conversation_id: "busy", content: "second" }]);
  await dispatch([{ conversation_id: "busy", content: "third" }]);
  expect(calls).toEqual(["first"]);
  release();
  await first;
  expect(calls).toEqual(["first", "third"]);
});

test("a new human send gets a free slot before repeated background deliveries", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const dispatch = createPendingDeliveryBatches(async rows => {
    started.push(rows[0].conversation_id);
    await gate;
  });
  const busy = Array.from({ length: 8 }, (_, i) => ({ conversation_id: String(i) }));
  const first = dispatch(busy);
  await Bun.sleep(0);
  const next = dispatch([...busy, { conversation_id: "person", human: true }]);
  release();
  await Promise.all([first, next]);
  expect(started[8]).toBe("person");
});

test("a question replacing a waiting trigger takes the next slot without running the stale trigger", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const dispatch = createPendingDeliveryBatches(async rows => {
    calls.push(rows[0].human ? "question" : rows[0].conversation_id);
    await gate;
  });
  const run = dispatch(Array.from({ length: 12 }, (_, i) => ({ conversation_id: String(i) })));
  await Bun.sleep(0);
  await dispatch([{ conversation_id: "11", human: true }]);
  release();
  await run;
  expect(calls[8]).toBe("question");
  expect(calls).not.toContain("11");
});

test("continuous direct sends still leave room for a waiting scheduled session", async () => {
  const calls: string[] = [];
  const dispatch = createPendingDeliveryBatches(async rows => { calls.push(rows[0].conversation_id); });
  await dispatch([{ conversation_id: "scheduled" }, ...Array.from({ length: 32 }, (_, i) => ({ conversation_id: String(i), human: true }))]);
  expect(calls.indexOf("scheduled")).toBeLessThan(16);
});

test("a wrapped human send can start while eight background deliveries stall", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const dispatch = createPendingDeliveryBatches<{ conversation_id: string; human?: boolean }>(async ([row]) => {
    started.push(row.conversation_id);
    await gate;
  }, () => false); // A session-message wrapper looks automated to the content classifier.
  const first = dispatch(Array.from({ length: 10 }, (_, i) => ({ conversation_id: String(i) })));
  await Bun.sleep(0);
  const direct = dispatch([{ conversation_id: "9", human: true }, { conversation_id: "10", human: true }]);
  try {
    await Bun.sleep(0);
    expect(started.slice(8)).toEqual(["9"]);
  } finally {
    release();
    await Promise.all([first, direct]);
  }
  expect(started).toHaveLength(11);
  expect(new Set(started).size).toBe(11);
});

// On a loaded machine an attempt can type a long message into a pane for five minutes. Eight of those held every slot,
// and after each daemon restart the same eight went first again: messages to other sessions waited 30 minutes for a
// first attempt (2027-01-02).
const stuckSends = (n: number, fields: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => ({ conversation_id: `stuck${i}`, ...fields }));
function stuckQueue(slowAfterMs: number) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const ended: string[] = [];
  const dispatch = createPendingDeliveryBatches<{ conversation_id: string; human?: boolean; retry_count?: number; claimed_at?: number; delivery_disposition_reason?: string }>(async ([row]) => {
    started.push(row.conversation_id);
    if (row.conversation_id.startsWith("stuck")) await gate;
    ended.push(row.conversation_id);
  }, undefined, slowAfterMs);
  return { dispatch, started, ended, release };
}

test("eight slow deliveries give their slots to the messages waiting behind them", async () => {
  const q = stuckQueue(20);
  const slow = q.dispatch(stuckSends(8));
  const waiting = q.dispatch(Array.from({ length: 20 }, (_, i) => ({ conversation_id: `quick${i}` })));
  await Bun.sleep(0);
  expect(q.started).toHaveLength(8);
  await waiting;
  expect(q.ended).toHaveLength(20);
  // Each slow one still runs, once.
  await q.dispatch(stuckSends(8));
  expect(q.started).toHaveLength(28);
  q.release();
  await slow;
  expect(new Set(q.ended).size).toBe(28);
});

test("slow deliveries stop handing over their slots at a limit, and take it up again when one ends", async () => {
  const q = stuckQueue(10);
  const run = q.dispatch(stuckSends(40));
  await Bun.sleep(120);
  expect(q.started).toHaveLength(16);
  q.release();
  await run;
  expect(q.ended).toHaveLength(40);
});

for (const [what, tried] of [["a failed attempt", { retry_count: 1 }], ["an attempt a restart cut off", { retry_count: 0, claimed_at: 1 }], ["a hold", { retry_count: 0, delivery_disposition_reason: "waiting for a human answer in the terminal" }]] as const) {
  test(`after ${what}, a message waits behind those never tried and holds at most half the slots`, async () => {
    const q = stuckQueue(60_000);
    // The server sends the oldest first.
    const run = q.dispatch([...stuckSends(12, tried), ...Array.from({ length: 30 }, (_, i) => ({ conversation_id: `new${i}` }))]);
    await Bun.sleep(20);
    expect(q.started.slice(0, 7).every(id => id.startsWith("new"))).toBe(true);
    expect(q.ended.filter(id => id.startsWith("new"))).toHaveLength(30);
    expect(q.started.filter(id => id.startsWith("stuck"))).toHaveLength(4);
    q.release();
    await run;
    expect(q.ended).toHaveLength(42);
  });
}

test("after a restart, a fresh send starts while sixteen held messages are still blocked", async () => {
  const q = stuckQueue(10);
  // A hold re-pends the row with its retry count as it was and its claim cleared.
  const held = q.dispatch(stuckSends(16, { retry_count: 0, claimed_at: undefined, delivery_disposition_reason: "waiting for terminal input confirmation" }));
  await Bun.sleep(80);
  await q.dispatch([{ conversation_id: "fresh" }]);
  expect(q.ended).toEqual(["fresh"]);
  q.release();
  await held;
  expect(q.ended).toHaveLength(17);
});

test("a message tried before gets its turn while new ones keep coming", async () => {
  const q = stuckQueue(60_000);
  await q.dispatch([{ conversation_id: "again", retry_count: 3 }, ...Array.from({ length: 60 }, (_, i) => ({ conversation_id: `new${i}` }))]);
  expect(q.started.indexOf("again")).toBeLessThan(20);
});

test("a person's message that failed once is not sent behind the machine's", async () => {
  const q = stuckQueue(60_000);
  const run = q.dispatch(stuckSends(8));
  await Bun.sleep(0);
  await q.dispatch([{ conversation_id: "person", human: true, retry_count: 2, delivery_disposition_reason: "waiting for a human answer in the terminal" }]);
  expect(q.ended).toEqual(["person"]);
  q.release();
  await run;
});
