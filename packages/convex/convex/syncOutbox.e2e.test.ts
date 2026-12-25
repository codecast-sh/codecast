import { describe, expect, test } from "bun:test";
import { mutation, syncAckReceipts } from "./functions";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { DRAIN_SLOTS, drainSyncOutbox, planRecovery, readDeliveryReceipts, recover, recoverSlot } from "./syncOutbox";
import { attachSyncOutbox, enqueueSyncAction } from "./syncOutboxWriter";
import { makeSyncAckCollector } from "./syncLog";
import { readRangePage } from "./syncLog";

/** The recovery cron as convex runs it: an action whose plan and writes are
 *  their own transactions. `settle` stands in for the write half. */
const runRecover = (ctx: any, settle = (args: any) => (recoverSlot as any)._handler(ctx, args)) =>
  (recover as any)._handler({
    runQuery: async (_ref: any, args: any) => (planRecovery as any)._handler(ctx, args),
    runMutation: async (_ref: any, args: any) => settle(args),
  }, {});

function fixture() {
  const db = makeFakeDb({ users: [{ _id: "owner" }] }, {
    strictPatch: true, indexes: schemaIndexes(schema), mintId: (table, n) => `${table}_${n}`,
    creationTime: () => Date.now(),
  });
  // The scheduler as convex keeps it: each job is a row whose state moves from
  // pending to success, failed or canceled.
  const scheduled: any[] = [];
  const jobs = new Map<string, { args: any[]; state: { kind: string } }>();
  const ctx: any = {
    db,
    scheduler: {
      runAfter: async (...args: any[]) => {
        scheduled.push(args);
        const id = `job_${jobs.size + 1}`;
        jobs.set(id, { args, state: { kind: "pending" } });
        return id;
      },
      cancel: async (id: string) => {
        const job = jobs.get(id);
        if (job?.state.kind === "pending") job.state = { kind: "canceled" };
      },
    },
  };
  db.system = { get: async (id: string) => jobs.get(id) ?? null };
  /** Run every due drain the way the scheduler would, oldest first; returns how many ran. */
  const runJobs = async () => {
    let ran = 0;
    for (let i = 0; i < 1000; i++) {
      const next = [...jobs.values()].find((j) => j.state.kind === "pending");
      if (!next) return ran;
      next.state = { kind: "success" };
      await drainSyncOutbox(ctx, next.args[2].id);
      ran++;
    }
    throw new Error("drain jobs did not settle");
  };
  return { db, ctx, scheduled, jobs, runJobs };
}
const save = (mutation({
  args: {},
  handler: async (ctx: any, args: any) => {
    if (args.id) await ctx.db.patch(args.id, args.fields);
    else args.id = await ctx.db.insert("conversations", { user_id: "owner", title: "Initial", ...args.fields });
    return { id: args.id, receipts: syncAckReceipts(ctx) };
  },
}) as any)._handler;

async function deliverAll(ctx: any) {
  for (let i = 0; i < 20; i++) {
    const pending = (ctx.db._tables.sync_outbox ?? []).find((r: any) => r.pending);
    if (!pending) return;
    await drainSyncOutbox(ctx, pending._id);
  }
  throw new Error("outbox did not drain");
}

describe("durable sync delivery through wrapped application saves", () => {
  test("64 concurrent semantic saves touch no shared head; bounded delivery converges", async () => {
    const { ctx, db } = fixture();
    const query = db.query.bind(db);
    db.query = ((table: string) => {
      if (table === "sync_heads") throw new Error("application save read shared counter");
      return query(table);
    }) as any;
    const saved = await Promise.all(Array.from({ length: 64 }, (_, i) => save(ctx, { fields: { title: `Session ${i}` } })));
    expect(db._tables.conversations).toHaveLength(64);
    expect(db._tables.sync_outbox).toHaveLength(64);
    expect(db._tables.sync_heads ?? []).toHaveLength(0);
    expect(saved.every((r: any) => r.receipts.length === 1)).toBe(true);
    db.query = query;
    await deliverAll(ctx);
    expect(db._tables.sync_actions).toHaveLength(64);
    expect(db._tables.sync_heads[0].position).toBe(64);
    expect(new Set(db._tables.sync_actions.map((r: any) => r.position)).size).toBe(64);
  });

  test("one scheduled job continues across full batches even when later slots have no job", async () => {
    const { ctx, db, runJobs, scheduled } = fixture();
    const collector = makeSyncAckCollector();
    attachSyncOutbox(ctx, collector);
    for (let i = 0; i < 65; i++) await collector.enqueue!("user:owner", "tasks", String(i), "upsert", {});
    expect(scheduled).toHaveLength(1);
    expect(await runJobs()).toBe(3);
    expect(db._tables.sync_actions).toHaveLength(65);
    expect(db._tables.sync_outbox.every((row: any) => !row.pending)).toBe(true);
  });

  test("a drain reads only through its start time, including when checking for more work", async () => {
    const { ctx, db, scheduled } = fixture();
    const first = await save(ctx, { fields: { title: "Ready" } });
    const later = await save(ctx, { fields: { title: "Later" } });
    // Model a new key beyond the transaction's snapshot. Reading that part
    // of the index would make a concurrent insert invalidate this drain.
    await db.patch(later.receipts[0].id, { updated_at: Date.now() + 60_000 });
    scheduled.length = 0;
    await drainSyncOutbox(ctx, first.receipts[0].id);
    expect(db._tables.sync_actions).toHaveLength(1);
    expect((await db.get(later.receipts[0].id))?.pending).toBe(true);
    expect(scheduled).toHaveLength(0);
  });

  test("a full drain reserves its ordered positions with one head write", async () => {
    const { ctx, db } = fixture();
    for (let i = 0; i < 30; i++) await save(ctx, { fields: { title: String(i) } });
    for (const op of ["scope_removed", "scope_added"] as const) {
      await enqueueSyncAction(ctx, "user:owner", "scope", "team", op);
    }
    const headUpdates = () => db._patched.filter(({ _id }) => _id === db._tables.sync_heads[0]._id);
    await drainSyncOutbox(ctx, db._tables.sync_outbox[0]._id);
    expect(db._tables.sync_heads[0].position).toBe(32);
    expect(headUpdates()).toHaveLength(0); // The insert already includes the entire reservation.
    const actions = db._tables.sync_actions.sort((a: any, b: any) => a.position - b.position);
    expect(actions.map((a: any) => a.position)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    expect(actions.filter((a: any) => a.entity_type === "scope").map((a: any) => a.op)).toEqual(["scope_removed", "scope_added"]);
    for (const row of db._tables.sync_outbox) expect(actions[row.position - 1].entity_id).toBe(row.entity_id);
    for (let i = 0; i < 3; i++) await save(ctx, { fields: { title: String(i) } });
    await deliverAll(ctx);
    expect(headUpdates()).toHaveLength(1);
    expect(db._tables.sync_heads[0].position).toBe(35);
  });

  test("superseded writes and unsets coalesce, receipts settle only after delivery", async () => {
    const { ctx, db } = fixture();
    const a = await save(ctx, { fields: { title: "Old", subtitle: "Remove" } });
    const b = await save(ctx, { id: a.id, fields: { title: "New", subtitle: undefined } });
    expect(b.receipts[0].revision).toBe(2);
    expect(await readDeliveryReceipts(db, [a.receipts[0]], new Set(["user:owner"])))
      .toMatchObject([{ revision: 0, position: 0 }]);
    await deliverAll(ctx);
    expect(db._tables.sync_actions[0]).toMatchObject({ patch: { title: "New" }, unset: ["subtitle"] });
    expect(db._tables.sync_actions[0].patch.subtitle).toBeUndefined();
    expect(await readDeliveryReceipts(db, [a.receipts[0]], new Set(["user:owner"])))
      .toMatchObject([{ revision: 2, position: 1 }]);
    await drainSyncOutbox(ctx, a.receipts[0].id);
    expect(db._tables.sync_heads[0].position).toBe(1);
  });

  test("worker rollback leaves saved data and pending delivery recoverable", async () => {
    const { ctx, db, scheduled, jobs } = fixture();
    const a = await save(ctx, { fields: { title: "Saved" } });
    const patch = db.patch.bind(db);
    db.__beginJournal();
    db.patch = (async (id: any, fields: any) => {
      if (fields.delivered_revision) throw new Error("worker crashed before commit");
      return patch(id, fields);
    }) as any;
    await expect(drainSyncOutbox(ctx, a.receipts[0].id)).rejects.toThrow("worker crashed");
    db.__rollback();
    db.patch = patch;
    expect((await db.get(a.id))?.title).toBe("Saved");
    expect(db._tables.sync_actions ?? []).toHaveLength(0);
    expect((await db.get(a.receipts[0].id))?.pending).toBe(true);
    jobs.get("job_1")!.state = { kind: "failed" };
    scheduled.length = 0;
    await runRecover(ctx);
    expect(scheduled).toHaveLength(1);
    await deliverAll(ctx);
    expect(db._tables.sync_actions).toHaveLength(1);
  });

  test("failed application transaction rolls back its outbox too", async () => {
    const { ctx, db } = fixture();
    db.__beginJournal();
    await save(ctx, { fields: { title: "Aborted" } });
    db.__rollback();
    expect(db._tables.conversations ?? []).toHaveLength(0);
    expect(db._tables.sync_outbox ?? []).toHaveLength(0);
  });

  test("deletion before delivery emits only a tombstone and cannot resurrect cargo", async () => {
    const { ctx, db } = fixture();
    const a = await save(ctx, { fields: { title: "Delete me" } });
    const remove = mutation({ args: {}, handler: async (wrapped: any) => wrapped.db.delete(a.id) });
    await (remove as any)._handler(ctx, {});
    await deliverAll(ctx);
    expect(await db.get(a.id)).toBeNull();
    expect(db._tables.sync_actions).toHaveLength(1);
    expect(db._tables.sync_actions[0].op).toBe("delete");
    expect(db._tables.sync_actions[0].patch).toBeUndefined();
  });

  test("a later write survives an earlier delivery and duplicate worker invocations", async () => {
    const { ctx, db } = fixture();
    const a = await save(ctx, { fields: { title: "First" } });
    await deliverAll(ctx);
    await save(ctx, { id: a.id, fields: { title: "Second" } });
    await drainSyncOutbox(ctx, a.receipts[0].id);
    await drainSyncOutbox(ctx, a.receipts[0].id);
    expect(db._tables.sync_actions[0]).toMatchObject({ position: 2, patch: { title: "Second" } });
    expect((await db.get(a.receipts[0].id))?.delivered_revision).toBe(2);
  });

  test("pending revoke fences old cargo immediately; revoke then regrant cannot replay a stale delete", async () => {
    const { ctx, db } = fixture();
    const extra = { cargo: { patch: { title: "Secret" }, full: true }, access: async () => ({ access_owner: "owner", access_key: "team:team" }) };
    const a = await enqueueSyncAction(ctx, "team:team", "tasks", "task", "upsert", extra);
    await deliverAll(ctx);
    await enqueueSyncAction(ctx, "team:team", "tasks", "task", "delete");
    const viewer = { userId: "member", heldKeys: new Set(["team:team"]) };
    expect((await readRangePage(db, "team:team", 0, 10, viewer, { cargo: true })).actions)
      .toEqual([{ position: 1, entity_type: "tasks", entity_id: "task", op: "delete" }]);
    await enqueueSyncAction(ctx, "team:team", "tasks", "task", "upsert", extra);
    await drainSyncOutbox(ctx, a.id);
    expect(db._tables.sync_actions).toHaveLength(1);
    expect(db._tables.sync_actions[0].op).toBe("upsert");
    expect((await db.get(a.id))?.delivered_revision).toBe(3);
  });

  test("bootstrap never replays stale cargo while a newer save awaits delivery", async () => {
    const { ctx, db } = fixture();
    const a = await save(ctx, { fields: { title: "Before snapshot" } });
    await deliverAll(ctx);
    await save(ctx, { id: a.id, fields: { title: "Snapshot value" } });
    const page = await readRangePage(db, "user:owner", 0, 10, undefined, { cargo: true });
    expect(page.actions[0]).not.toHaveProperty("patch");
    expect((await db.get(a.id))?.title).toBe("Snapshot value");
    await deliverAll(ctx);
    expect((await readRangePage(db, "user:owner", 1, 10, undefined, { cargo: true })).actions[0])
      .toMatchObject({ patch: { title: "Snapshot value" } });
  });

  test("membership events preserve remove/add/remove order and are not deduplicated", async () => {
    const { ctx, db } = fixture();
    for (const op of ["scope_removed", "scope_added", "scope_removed"] as const)
      await enqueueSyncAction(ctx, "user:owner", "scope", "team", op);
    await deliverAll(ctx);
    expect(db._tables.sync_actions.map((r: any) => r.op)).toEqual(["scope_removed", "scope_added", "scope_removed"]);
    expect(db._tables.sync_actions.map((r: any) => r.position)).toEqual([1, 2, 3]);
  });

  // Every drain job costs the scheduler a slot whether or not it finds work,
  // and in prod most of them found none (2026-10-14: 10.6k of 13.6k an hour).
  test("one transaction touching many entities in a scope schedules one drain", async () => {
    const { ctx, db, scheduled } = fixture();
    const collector = makeSyncAckCollector();
    attachSyncOutbox(ctx, collector);
    for (let i = 0; i < 10; i++) await collector.enqueue!("user:owner", "conversations" as any, `c${i}`, "upsert", { cargo: { partial: true } } as any);
    await collector.enqueue!("team:t1", "conversations" as any, "c0", "upsert", { cargo: { partial: true } } as any);
    expect(db._tables.sync_outbox.filter((r: any) => r.pending)).toHaveLength(11);
    expect(scheduled.map((args) => args[2].id)).toHaveLength(2);
    await deliverAll(ctx);
    expect(db._tables.sync_actions).toHaveLength(11);
  });

  // Saves in separate transactions each schedule a drain, and the first one
  // to run delivers the whole scope. On 2026-10-23 86% of prod drains found
  // nothing to do; the delivered slots' drains are now canceled instead.
  test("saves in separate transactions run one drain for the scope", async () => {
    const { ctx, db, scheduled, jobs, runJobs } = fixture();
    for (let i = 0; i < DRAIN_SLOTS; i++) await save(ctx, { fields: { title: `Session ${i}` } });
    expect(scheduled).toHaveLength(DRAIN_SLOTS);
    expect(await runJobs()).toBe(1);
    expect(db._tables.sync_actions).toHaveLength(DRAIN_SLOTS);
    expect([...jobs.values()].filter((j) => j.state.kind === "canceled")).toHaveLength(DRAIN_SLOTS - 1);
    expect(db._tables.sync_outbox.every((r: any) => !r.pending && r.drain_job === undefined)).toBe(true);
  });

  // A save to anything a pass read throws the pass away, so what it reads decides whether it commits in a busy scope.
  test("a pass reads no slot saved after it began, and that slot's own drain delivers it", async () => {
    const { ctx, db, jobs, runJobs } = fixture();
    for (const task of ["now", "later"]) await enqueueSyncAction(ctx, "team:t1", "tasks", task, "upsert", { cargo: { partial: true } } as any);
    const [now, later] = db._tables.sync_outbox;
    const after = Date.now() + 60_000;
    await db.patch(later._id, { updated_at: after });
    jobs.get(now.drain_job)!.state = { kind: "success" };
    await drainSyncOutbox(ctx, now._id);
    const slot = (id: string) => db._tables.sync_outbox.find((r: any) => r._id === id);
    expect([slot(now._id).pending, slot(later._id).pending]).toEqual([false, true]);
    expect(jobs.get(slot(later._id).drain_job)!.state.kind).toBe("pending");
    // Its drain reaches it even when its save is stamped ahead of this clock.
    expect(await runJobs()).toBe(1);
    expect(slot(later._id).pending).toBe(false);
  });

  test("a transaction's slots past one pass's cap, which have no drain of their own, are all delivered", async () => {
    const { ctx, db, runJobs } = fixture();
    const once = new Set<string>();
    const slots = DRAIN_SLOTS * 3 + 1;
    for (let i = 0; i < slots; i++) await enqueueSyncAction(ctx, "team:t1", "tasks", `task-${i}`, "upsert", { cargo: { partial: true } } as any, once);
    expect(db._tables.sync_outbox.filter((r: any) => r.drain_job)).toHaveLength(1);
    expect(await runJobs()).toBe(4);
    expect(db._tables.sync_outbox.every((r: any) => !r.pending)).toBe(true);
    expect(db._tables.sync_actions).toHaveLength(slots);
  });

  test("recover leaves a scope whose drain is still waiting alone", async () => {
    const { ctx, db, scheduled, jobs, runJobs } = fixture();
    await save(ctx, { fields: { title: "Waiting" } });
    await enqueueSyncAction(ctx, "team:t1", "tasks", "task", "upsert", { cargo: { partial: true } } as any);
    scheduled.length = 0;
    for (let minute = 0; minute < 5; minute++) await runRecover(ctx);
    expect(scheduled).toHaveLength(0);
    // A drain that died without delivering leaves its scope to recover.
    jobs.get("job_1")!.state = { kind: "failed" };
    await runRecover(ctx);
    expect(scheduled.map((args) => args[2].id)).toEqual([db._tables.sync_outbox[0]._id]);
    expect(await runJobs()).toBe(2);
    expect(db._tables.sync_actions).toHaveLength(2);
  });

  test("recover leaves a slot with no drain of its own to the one its scope is waiting on", async () => {
    const { ctx, db, scheduled, jobs, runJobs } = fixture();
    // One save touching two rows of a scope schedules one drain, on the first.
    const once = new Set<string>();
    for (const task of ["with-job", "without-job"]) {
      await enqueueSyncAction(ctx, "team:t1", "tasks", task, "upsert", { cargo: { partial: true } } as any, once);
    }
    const [withJob, withoutJob] = db._tables.sync_outbox;
    expect([withJob.drain_job, withoutJob.drain_job]).toEqual(["job_1", undefined]);
    // The first is saved again, so the slot with no drain now heads the pending index.
    await db.patch(withoutJob._id, { updated_at: 1 });
    await db.patch(withJob._id, { updated_at: 2 });
    scheduled.length = 0;
    for (let minute = 0; minute < 5; minute++) await runRecover(ctx);
    expect(scheduled).toHaveLength(0);
    expect(jobs.size).toBe(1);
    expect(await runJobs()).toBe(1);
    expect(db._tables.sync_outbox.every((row: any) => !row.pending)).toBe(true);
  });

  test("a slot that loses its retries costs recovery only itself, and one covered or delivered since the plan gets no second drain", async () => {
    const { ctx, db, scheduled, jobs } = fixture();
    for (const scope of ["team:busy", "team:covered", "team:delivered", "team:stranded"]) {
      await enqueueSyncAction(ctx, scope, "tasks", `task-${scope}`, "upsert", { cargo: { partial: true } } as any);
    }
    for (const job of jobs.values()) job.state = { kind: "failed" };
    scheduled.length = 0;
    const slot = (scope: string) => db._tables.sync_outbox.find((r: any) => r.scope_key === scope);
    const logged: string[] = [];
    const error = console.error;
    console.error = (line: string) => void logged.push(line);
    try {
      await runRecover(ctx, async (args) => {
        if (args.id === slot("team:busy")._id) throw new Error("changed while this mutation was being run");
        if (args.id === slot("team:covered")._id) await ctx.db.patch(args.id, { drain_job: await ctx.scheduler.runAfter(25, "drain", { id: args.id }) });
        if (args.id === slot("team:delivered")._id) await drainSyncOutbox(ctx, args.id);
        return (recoverSlot as any)._handler(ctx, args);
      });
    } finally {
      console.error = error;
    }
    expect(scheduled.map((args) => args[2].id)).toEqual([slot("team:covered")._id, slot("team:stranded")._id]);
    expect(logged).toHaveLength(1);
    // The next pass picks up the one that failed, and only that one.
    scheduled.length = 0;
    await runRecover(ctx);
    expect(scheduled.map((args) => args[2].id)).toEqual([slot("team:busy")._id]);
  });

  test("a lifecycle slot past one pass's event cap gets exactly one follow-up drain", async () => {
    const { ctx, db, scheduled } = fixture();
    for (let i = 0; i < 40; i++) await enqueueSyncAction(ctx, "user:owner", "member", "m1", i % 2 ? "scope_added" : "scope_removed");
    scheduled.length = 0;
    await drainSyncOutbox(ctx, db._tables.sync_outbox[0]._id);
    expect(db._tables.sync_actions).toHaveLength(32);
    expect(scheduled).toHaveLength(1);
    await drainSyncOutbox(ctx, scheduled[0][2].id);
    expect(db._tables.sync_actions).toHaveLength(40);
  });

  test("receipts never reveal another scope's position", async () => {
    const { ctx, db } = fixture();
    const a = await save(ctx, { fields: {} });
    await deliverAll(ctx);
    expect(await readDeliveryReceipts(db, [a.receipts[0]], new Set(["user:intruder"])))
      .toEqual([{ id: a.receipts[0].id, revision: 1, revoked: true }]);
  });
});

test("Convex transactions validate the schema and deliver actual title mutations", async () => {
  const { convexTest } = await import("convex-test");
  const { makeFunctionReference } = await import("convex/server");
  const t = convexTest(schema, {
    "./_generated/server.ts": () => import("./_generated/server"),
    "./titleGeneration.ts": () => import("./titleGeneration"),
    "./syncOutbox.ts": () => import("./syncOutbox"),
  });
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Sync fixture" });
    const conversations = [];
    for (let i = 0; i < 12; i++) conversations.push(await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: `outbox-${i}`, started_at: 1, updated_at: 1,
      is_private: true, status: "active", title: "Before",
    } as any));
    return conversations;
  });
  const title = makeFunctionReference<"mutation">("titleGeneration:setTitleAndSubtitle");
  await Promise.all(ids.map((conversation_id, i) => t.mutation(title, { conversation_id, title: `After ${i}` })));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await t.finishInProgressScheduledFunctions();
  await t.run(async (ctx) => {
    const pending = await ctx.db.query("sync_outbox").collect();
    expect(pending).toHaveLength(12);
    expect(pending.every((r) => !r.pending && r.delivered_revision === 1)).toBe(true);
    const actions = await ctx.db.query("sync_actions").collect();
    expect(actions).toHaveLength(12);
    expect(new Set(actions.map((r) => r.position)).size).toBe(12);
    for (let i = 0; i < ids.length; i++) expect((await ctx.db.get(ids[i]))?.title).toBe(`After ${i}`);
  });
}, 120_000);

test("the recovery cron delivers a stranded slot through its real plan and write functions", async () => {
  const { convexTest } = await import("convex-test");
  const { makeFunctionReference } = await import("convex/server");
  const t = convexTest(schema, {
    "./_generated/server.ts": () => import("./_generated/server"),
    "./syncOutbox.ts": () => import("./syncOutbox"),
  });
  const id = await t.run((ctx) => ctx.db.insert("sync_outbox", {
    scope_key: "team:t1", entity_type: "tasks", entity_id: "task", revision: 1, delivered_revision: 0,
    position: 0, pending: true, updated_at: 1, op: "upsert", cargo: { partial: true },
  } as any));
  await t.action(makeFunctionReference<"action">("syncOutbox:recover"), {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  await t.finishInProgressScheduledFunctions();
  const row = await t.run((ctx) => ctx.db.get(id));
  expect(row).toMatchObject({ pending: false, delivered_revision: 1 });
}, 120_000);
