import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { internal } from "./_generated/api";
import { makeParkedWakeDb, priorityHoldsAsleep } from "./lib/parkedWake";
import { placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";

setDefaultTimeout(30_000);

// The wakes a session's own row does not show (lib/parkedWake.ts, ct-113548):
// a worker asleep on its own wake ("worker"), an armed --spawn trigger the
// session created ("spawn"), and a priority's sleep coming before both
// (ct-113547). Writes go through the wrapper as every wrapped mutation's do.

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" } as any);
    const conv = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any);
    const workflow = await ctx.db.insert("workflows", { user_id: user, name: "flow", slug: "flow", nodes: [], edges: [], created_at: NOW, updated_at: NOW } as any);
    return { user, conv, workflow };
  });
  const write = (fn: (db: any) => Promise<unknown>) => t.run(async (ctx: any) => { await fn(makeParkedWakeDb(ctx.db, ctx.db)); });
  const kind = () => t.run(async (ctx: any) => (await ctx.db.get(ids.conv)).parked_wake_kind ?? "none");
  return { t, ...ids, write, kind };
}

// jx7d7rpq (ct-113548): its worker jx7969p went dormant on an hourly trigger
// into itself and gave its fleet slot up, so the lead counted no wake and its
// own dormant pin expired into Needs You after 2h.
describe("parked_wake_kind: a worker asleep on its own wake", () => {
  const sleeper = (s: Awaited<ReturnType<typeof setup>>, fields: Record<string, any> = {}) =>
    s.t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("conversations", {
        user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 4,
        parent_conversation_id: s.conv, is_subagent: true, last_turn_at: NOW, last_turn_origin: "machine", ...fields,
      }),
    );

  test("a slotless worker pinned dormant behind its own trigger parks its lead until the pin or the trigger goes", async () => {
    const s = await setup();
    const w = await sleeper(s, { armed_trigger_kind: "standing" });
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(w, { thread_state_status: "dormant", thread_state_at: NOW + 1_000 }));
    expect(await s.kind()).toBe("worker_rest");
    // Its trigger is cancelled: nothing wakes it, so nothing wakes the lead.
    await s.write((db) => db.patch(w, { armed_trigger_kind: "none" }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(w, { armed_trigger_kind: "standing" }));
    expect(await s.kind()).toBe("worker_rest");
    // A turn after the pin, not re-pinned: the pin is no longer its word.
    await s.write((db) => db.patch(w, { last_turn_at: NOW + 5_000, last_turn_origin: "person" }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(w, { thread_state_status: "done", thread_state_at: NOW + 6_000 }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(w, { thread_state_status: "dormant", thread_state_at: NOW + 7_000 }));
    expect(await s.kind()).toBe("worker_rest");
    await s.write((db) => db.patch(w, { inbox_killed_at: NOW + 8_000 }));
    expect(await s.kind()).toBe("none");
  });

  test("a worker's own park stamp moving restamps its lead", async () => {
    const s = await setup();
    const w = await sleeper(s, { thread_state_status: "dormant", thread_state_at: NOW + 1_000 });
    expect(await s.kind()).toBe("none");
    // The worker starts a run of its own: its stamp turns "run", which wakes it, so the lead parks.
    const r = await s.t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("workflow_runs", {
        user_id: s.user, workflow_id: s.workflow, workflow_name: "flow", status: "running", node_statuses: [],
        spawner_conversation_id: w, run_kind: "routine", created_at: NOW, updated_at: NOW,
      }),
    );
    expect(await s.t.run(async (ctx: any) => (await ctx.db.get(w)).parked_wake_kind)).toBe("run");
    expect(await s.kind()).toBe("worker");
    await s.write((db) => db.patch(r, { status: "completed" }));
    expect(await s.kind()).toBe("none");
  });

  test("a turn's opener turning person (turnOpenerPatch, no last_turn_at) unparks the lead", async () => {
    const s = await setup();
    // A machine turn after the pin carries it (rowPinCarried).
    const w = await sleeper(s, { armed_trigger_kind: "standing", thread_state_status: "dormant", thread_state_at: NOW - 1_000 });
    expect(await s.kind()).toBe("worker_rest");
    await s.write((db) => db.patch(w, { last_turn_origin: "person" }));
    expect(await s.kind()).toBe("none");
  });

  test("a sleeping worker's trigger going while its own stamp stays leaves the lead on the stamp", async () => {
    const s = await setup();
    const w = await sleeper(s, { armed_trigger_kind: "standing", parked_wake_kind: "run", thread_state_status: "dormant", thread_state_at: NOW + 1_000 });
    expect(await s.kind()).toBe("worker_rest");
    await s.write((db) => db.patch(w, { armed_trigger_kind: "none" }));
    expect(await s.kind()).toBe("worker");
  });

  // jx70vcwd (2027-01-01): its worker's hourly check was armed, yet it came back to the person after 72 quiet hours.
  test("a lead stays dormant behind a worker's armed trigger however long it is quiet, and behind a held slot for 72h", () => {
    const at = NOW - 100 * HOUR;
    const place = (parked_wake_kind: string) => placeProjectableRow({
      _id: "lead", status: "active", message_count: 9, updated_at: at, last_turn_at: at - 5_000, last_turn_origin: "machine",
      thread_state_status: "dormant", thread_state: "One measurement remains", thread_state_at: at, is_idle: true, parked_wake_kind,
      settle_verdict: "machine_wait", settle_verdict_at: at + 1_000,
    } as any, false, NOW).bucket;
    expect(place("worker_rest")).toBe("dormant");
    expect(place("worker")).toBe("needs_input");
  });

  test("a dormant worker with no wake of its own does not park the lead", async () => {
    const s = await setup();
    await sleeper(s, { thread_state_status: "dormant", thread_state_at: NOW + 1_000 });
    expect(await s.kind()).toBe("none");
  });
});

// jx765h5n (ct-113548): it waits on tr-8601, a recurring --spawn trigger it
// armed. The trigger names it only as creator, so the wake count missed it
// and the dormant pin expired into Needs You after 2h.
describe("parked_wake_kind: an armed --spawn trigger the session created", () => {
  const trigger = (s: Awaited<ReturnType<typeof setup>>, fields: Record<string, any> = {}) =>
    s.t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("agent_tasks", {
        user_id: s.user, title: "digest", prompt: "p", schedule_type: "recurring", interval_ms: 2 * 86_400_000, run_at: NOW + HOUR,
        mode: "apply", status: "scheduled", retry_count: 0, run_count: 3, created_at: NOW, updated_at: NOW,
        created_by_conversation_id: s.conv, ...fields,
      } as any),
    );

  test("parks its creator while armed, a flagged run included, until it is cancelled", async () => {
    const s = await setup();
    const tr = await trigger(s);
    expect(await s.kind()).toBe("spawn");
    // tr-8601's last run asked for attention: that report already woke the creator.
    await s.write((db) => db.patch(tr, { last_run_needs_attention: true }));
    expect(await s.kind()).toBe("spawn");
    await s.write((db) => db.patch(tr, { status: "paused" }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(tr, { status: "scheduled" }));
    expect(await s.kind()).toBe("spawn");
    await s.write((db) => db.delete(tr));
    expect(await s.kind()).toBe("none");
  });

  test("a trigger that injects into the session is armed_trigger_kind's, not a spawn park", async () => {
    const s = await setup();
    await trigger(s, { originating_conversation_id: s.conv });
    expect(await s.kind()).toBe("none");
  });

  test("the placement keeps its dormant pin parked past the 2h claim window", async () => {
    const s = await setup();
    await trigger(s);
    const conv = await s.t.run(async (ctx: any) => ctx.db.get(s.conv));
    const row = {
      ...conv, _id: String(conv._id), message_count: 40, is_idle: true, agent_status: "idle", updated_at: NOW,
      thread_state_status: "dormant", thread_state_at: NOW, last_turn_at: NOW - 1_000, last_turn_origin: "machine", last_message_preview: "<session-message from=\"jx74xgz\">",
    };
    expect(placeProjectableRow(row as any, false, NOW + 3 * HOUR).bucket).toBe("dormant");
    expect(placeProjectableRow({ ...row, parked_wake_kind: "none" } as any, false, NOW + 3 * HOUR).bucket).toBe("needs_input");
  });
});

describe("parked_wake_kind: a priority's sleep comes first", () => {
  test("a set-aside priority's session stamps priority over a worker it also waits on", async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => {
      const p = await ctx.db.insert("priorities", { user_id: s.user, workspace: `user:${s.user}`, short_id: "pri-1", title: "aside", summary: "", status: "set_aside", session_id: s.conv } as any);
      await ctx.db.patch(s.conv, { persistent: true, priority_id: p });
    });
    await s.t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("conversations", {
        user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0,
        parent_conversation_id: s.conv, is_subagent: true, subagent_slot: "running", subagent_slot_at: NOW,
      }),
    );
    expect(await s.kind()).toBe("priority");
  });

  // jx7975r (2026-12-31): the pass marked pri-178 quiet, and the first change its
  // session asked Ashot to pick stayed under Sleeping, as if the person had snoozed it.
  test("only the person's own set aside or snooze is their sleep; a quiet or evaluating priority rests", () => {
    const at = (p: Record<string, unknown>) => priorityHoldsAsleep(p as any, NOW);
    expect(at({ status: "set_aside" })).toBe("priority");
    expect(at({ status: "active", snoozed_until: NOW + 1 })).toBe("priority");
    expect(at({ status: "quiet" })).toBe("priority_rest");
    expect(at({ status: "evaluating", check_at: NOW + 1 })).toBe("priority_rest");
    for (const p of [{ status: "active", snoozed_until: NOW }, { status: "evaluating", check_at: NOW }, { status: "done" }]) expect(at(p)).toBeNull();
  });
});

describe("parked_wake_kind backfill: wakes that live on another record", () => {
  // ct-113548: jx765h5n's --spawn trigger and jx7d7rpq's sleeping worker were
  // written before either counted, so nothing restamped them.
  test("a --spawn trigger's creator and a sleeping worker's lead get stamped", async () => {
    const s = await setup();
    const { lead, worker } = await s.t.run(async (ctx: any) => {
      // Raw writes: rows as they stood before the wrapper knew these wakes.
      await ctx.db.insert("agent_tasks", {
        user_id: s.user, title: "digest", prompt: "p", schedule_type: "recurring", run_at: NOW + HOUR, mode: "apply", status: "scheduled",
        retry_count: 0, run_count: 0, created_at: NOW, updated_at: NOW, created_by_conversation_id: s.conv,
      } as any);
      const lead = await ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 3 } as any);
      const worker = await ctx.db.insert("conversations", {
        user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 3, parent_conversation_id: lead,
        is_subagent: true, thread_state_status: "dormant", thread_state_at: NOW + 1_000, last_turn_at: NOW, armed_trigger_kind: "standing",
      } as any);
      await ctx.db.insert("agent_tasks", {
        user_id: s.user, title: "hourly", prompt: "p", schedule_type: "recurring", run_at: NOW + HOUR, mode: "apply", status: "scheduled",
        retry_count: 0, run_count: 0, created_at: NOW, updated_at: NOW, created_by_conversation_id: worker, originating_conversation_id: worker,
      } as any);
      return { lead, worker };
    });
    const kindOf = (id: any) => s.t.run(async (ctx: any) => (await ctx.db.get(id)).parked_wake_kind ?? "none");
    const walk = async (dry: boolean) => {
      const stamped = { spawn: 0, worker_rest: 0 };
      let args: any = { dry };
      while (args) {
        const r: any = await s.t.mutation(internal.parkedWakeBackfill.backfill, args);
        stamped.spawn += r.stamped.spawn;
        stamped.worker_rest += r.stamped.worker_rest;
        args = r.next ? { dry, ...r.next } : null;
      }
      return stamped;
    };
    expect(await walk(true)).toEqual({ spawn: 1, worker_rest: 1 });
    expect(await kindOf(s.conv)).toBe("none");
    expect(await kindOf(lead)).toBe("none");
    expect(await walk(false)).toEqual({ spawn: 1, worker_rest: 1 });
    expect(await kindOf(s.conv)).toBe("spawn");
    expect(await kindOf(lead)).toBe("worker_rest");
    expect(await kindOf(worker)).toBe("none");
    expect(await walk(false)).toEqual({ spawn: 0, worker_rest: 0 });
  });
});

describe("parked_wake_kind: the session's own open card", () => {
  test("a blocking card it asked parks it, through its readers' check, until it is answered", async () => {
    const s = await setup();
    let card: any;
    const ask = (fields: Record<string, any>) => s.write(async (db) => {
      card = await db.insert("session_decisions", { conversation_id: s.conv, user_id: s.user, question: "Ship the letter?", options: [], status: "checking", blocking: true, created_at: NOW, ...fields });
    });
    await ask({ blocking: false });
    expect(await s.kind()).toBe("none");
    await ask({ silent: true });
    expect(await s.kind()).toBe("none");
    await ask({});
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(card, { status: "pending" }));
    expect(await s.kind()).toBe("wait");
    const conv = await s.t.run(async (ctx: any) => ctx.db.get(s.conv));
    const place = (extra: Record<string, any> = {}) => placeProjectableRow({ ...conv, agent_status: "idle", is_idle: true, message_count: 10, thread_state_status: "dormant", thread_state_at: NOW + 1, last_turn_at: NOW, last_turn_origin: "machine", ...extra } as any, false, NOW + 3 * HOUR).bucket;
    expect(place()).toBe("dormant");
    expect(place({ parked_wake_kind: "none" })).toBe("needs_input");
    await s.write((db) => db.patch(card, { status: "answered" }));
    expect(await s.kind()).toBe("none");
    await ask({});
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.delete(card));
    expect(await s.kind()).toBe("none");
  });
});
