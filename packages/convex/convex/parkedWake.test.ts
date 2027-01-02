import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { makeParkedWakeDb } from "./lib/parkedWake";
import { placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";

setDefaultTimeout(30_000);

// conversations.parked_wake_kind stays true across the writes it derives from
// (lib/parkedWake.ts): runs a session spawned, its active task's blockers and
// waits, its blockers closing, and its binding. Writes go through the wrapper
// the way every wrapped mutation's do (functions.ts). Wakes that live on
// another record (sleeping workers, --spawn triggers) are in parkedWake.sleepers.test.ts.

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const prWait = (state: "waiting" | "met" | "failed") => ({ id: "w1", kind: "pr_merged" as const, repository: "o/r", pr_number: 7, state, created_at: NOW });

const passthrough = (db: any) => ({
  get: (...a: any[]) => db.get(...a),
  query: (...a: any[]) => db.query(...a),
  normalizeId: (...a: any[]) => db.normalizeId(...a),
  insert: (...a: any[]) => db.insert(...a),
  patch: (...a: any[]) => db.patch(...a),
  replace: (...a: any[]) => db.replace(...a),
  delete: (...a: any[]) => db.delete(...a),
});

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" } as any);
    const conv = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any);
    const workflow = await ctx.db.insert("workflows", { user_id: user, name: "flow", slug: "flow", nodes: [], edges: [], created_at: NOW, updated_at: NOW } as any);
    return { user, conv, workflow };
  });
  let n = 0;
  const task = (fields: Record<string, any> = {}) =>
    t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("tasks", {
        user_id: ids.user, workspace: `user:${ids.user}`, short_id: `ct-${++n}`, title: `task ${n}`, task_type: "task", priority: "medium",
        source: "human", status: "open", created_at: NOW, updated_at: NOW, conversation_ids: [ids.conv], ...fields,
      }),
    );
  const run = (fields: Record<string, any> = {}) =>
    t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("workflow_runs", {
        user_id: ids.user, workflow_id: ids.workflow, workflow_name: "flow", status: "running", node_statuses: [],
        spawner_conversation_id: ids.conv, run_kind: "routine", created_at: NOW, updated_at: NOW, ...fields,
      }),
    );
  const write = (fn: (db: any) => Promise<unknown>) => t.run(async (ctx: any) => { await fn(makeParkedWakeDb(ctx.db, ctx.db)); });
  const kind = () => t.run(async (ctx: any) => (await ctx.db.get(ids.conv)).parked_wake_kind ?? "none");
  /** Another live session holds `taskId`: a blocker task with a holder is an exact "blocker". */
  const hold = (taskId: any, extra: Record<string, any> = {}) =>
    t.run(async (ctx: any) => ctx.db.insert("conversations", { user_id: ids.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0, active_task_id: taskId, ...extra } as any));
  return { t, ...ids, task, run, write, kind, hold };
}

describe("parked_wake_kind: runs", () => {
  test("a live run the session spawned parks it until the run ends", async () => {
    const s = await setup();
    const r = await s.run();
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.patch(r, { status: "completed" }));
    expect(await s.kind()).toBe("none");
  });

  test("a run on another machine parks its spawner until it ends", async () => {
    const s = await setup();
    await s.write((db) => db.patch(s.conv, { owner_device_id: "laptop" }));
    const r = await s.run({ runner_device: "cloud-host" });
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.patch(r, { status: "failed" }));
    expect(await s.kind()).toBe("none");
  });

  test("a paused run parks only while its gate's card is out", async () => {
    const s = await setup();
    const r = await s.run();
    await s.write((db) => db.patch(r, { status: "paused" }));
    expect(await s.kind()).toBe("none");
    const card = await s.t.run(async (ctx: any) => ctx.db.insert("session_decisions", { user_id: s.user, conversation_id: s.conv, question: "Ship?", options: [], status: "pending", created_at: NOW } as any));
    await s.write((db) => db.patch(r, { gate_decision_id: card }));
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.patch(r, { gate_decision_id: undefined }));
    expect(await s.kind()).toBe("none");
  });

  test("a failed run and a deleted run clear it", async () => {
    const s = await setup();
    const a = await s.run();
    await s.write((db) => db.patch(a, { status: "failed" }));
    expect(await s.kind()).toBe("none");
    const b = await s.run({ status: "pending" });
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.delete(b));
    expect(await s.kind()).toBe("none");
  });

  test("a workflow run, or one waiting on the session, does not park it", async () => {
    const s = await setup();
    await s.run({ run_kind: "workflow" });
    const waiting = await s.run({ waiting_on_session: { node_id: "n", conversation_id: String(s.conv), since: NOW, note: "review" } });
    expect(await s.kind()).toBe("none");
    // The run stops waiting on the session: now it is a machine wake.
    await s.write((db) => db.patch(waiting, { waiting_on_session: undefined }));
    expect(await s.kind()).toBe("run");
  });

  test("a run on a task the session does not hold parks it until the run ends", async () => {
    // A lead ships a builder's task (`cast flow run change --task ct-N`) holding no task.
    const s = await setup();
    const builders = await s.task();
    const r = await s.run({ task_id: builders, workflow_name: "change" });
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.patch(r, { status: "completed" }));
    expect(await s.kind()).toBe("none");
  });

  test("a patch of node_statuses alone writes nothing to the conversation", async () => {
    const s = await setup();
    const r = await s.run();
    const patched: string[] = [];
    let rawReads = 0;
    await s.t.run(async (ctx: any) => {
      const spy = { ...passthrough(ctx.db), patch: (id: any, f: any) => { patched.push(String(id)); return ctx.db.patch(id, f); } };
      const raw = { ...passthrough(ctx.db), get: (...a: any[]) => { rawReads++; return ctx.db.get(...a); } };
      const db = makeParkedWakeDb(spy, raw);
      // The runner's progress shape: no status unless it moves.
      await db.patch(r, { node_statuses: [{ node_id: "a", status: "running" }], current_node_id: "a", updated_at: NOW + 1 });
      expect(rawReads).toBe(0);
      // Re-stating the same status costs a read and no recompute write.
      await db.patch(r, { status: "running", updated_at: NOW + 2 });
    });
    expect(patched).toEqual([String(r), String(r)]);
    expect(await s.kind()).toBe("run");
  });
});

describe("parked_wake_kind: blockers", () => {
  test("an open blocked_by parks the held task's session; the blocker closing clears it", async () => {
    const s = await setup();
    const blocker = await s.task({ status: "in_review", conversation_ids: [] });
    await s.hold(blocker);
    const blockerShort = await s.t.run(async (ctx: any) => (await ctx.db.get(blocker)).short_id);
    const held = await s.task({ blocked_by: [blockerShort] });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("blocker");
    // in_review -> in_progress is not a closing: nothing to recompute.
    await s.write((db) => db.patch(blocker, { status: "in_progress" }));
    expect(await s.kind()).toBe("blocker");
    await s.write((db) => db.patch(blocker, { status: "done" }));
    expect(await s.kind()).toBe("none");
  });

  test("a waiting wait parks; met and failed do not", async () => {
    const s = await setup();
    const held = await s.task();
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(held, { waits: [prWait("waiting")], waiting_since: NOW }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(held, { waits: [prWait("met")], waiting_since: undefined }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(held, { waits: [prWait("waiting")], waiting_since: NOW }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(held, { waits: [prWait("failed")], waiting_since: undefined }));
    expect(await s.kind()).toBe("none");
    // A failed wait still holds the task back, but it can never clear: no wake.
    const closed = await s.task({ status: "done", conversation_ids: [] });
    const closedShort = await s.t.run(async (ctx: any) => (await ctx.db.get(closed)).short_id);
    await s.write((db) => db.patch(held, { blocked_by: [closedShort] }));
    expect(await s.kind()).toBe("none");
  });

  test("closing the held task, or unbinding it, clears the wait", async () => {
    const s = await setup();
    const held = await s.task({ waits: [prWait("waiting")], waiting_since: NOW });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(held, { status: "dropped" }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(held, { status: "open" }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(s.conv, { active_task_id: undefined }));
    expect(await s.kind()).toBe("none");
  });

  test("a run beats a wait, and the wait shows once the run ends", async () => {
    const s = await setup();
    const held = await s.task({ waits: [prWait("waiting")], waiting_since: NOW });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    const r = await s.run();
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.patch(r, { status: "completed" }));
    expect(await s.kind()).toBe("wait");
  });

  // A task blocker is exact (every task write recomputes it), a run follows
  // its machine's heartbeat and a wait lives 72h: the exact one wins.
  // A blocker task nobody holds is closed by nothing but a person or a webhook
  // that can be lost (jx7cn1s's ct-99107): it gets the wait's 72h lifetime, not
  // the exact stamp. A killed or reviewing session holds nothing.
  test("a blocker task nobody holds stamps wait; one a live session holds stamps blocker", async () => {
    const s = await setup();
    const blocker = await s.task({ conversation_ids: [] });
    const blockerShort = await s.t.run(async (ctx: any) => (await ctx.db.get(blocker)).short_id);
    await s.hold(blocker, { inbox_killed_at: NOW });
    await s.hold(blocker, { review_of_task_id: blocker });
    const held = await s.task({ blocked_by: [blockerShort] });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("wait");
    // Pinned dormant with no daemon: the wait's lifetime runs out at 72h.
    const placed = async (quietFor: number) => {
      const conv = await s.t.run(async (ctx: any) => ctx.db.get(s.conv));
      return placeProjectableRow({ ...conv, agent_status: null, is_idle: true, message_count: 10, thread_state_status: "dormant", updated_at: NOW - quietFor }, false, NOW).bucket;
    };
    expect(await placed(71 * HOUR)).toBe("dormant");
    expect(await placed(73 * HOUR)).toBe("needs_input");
    // Closing it still clears the stamp.
    await s.write((db) => db.patch(blocker, { status: "done" }));
    expect(await s.kind()).toBe("none");
    // A live holder makes the reopened blocker exact.
    await s.hold(blocker);
    await s.write((db) => db.patch(blocker, { status: "open" }));
    expect(await s.kind()).toBe("blocker");
    // Exact, so it stays parked at 4 days.
    expect(await placed(96 * HOUR)).toBe("dormant");
  });

  // ct-B's only live holder A stops holding it: S, holding ct-A blocked by
  // ct-B, must not stay exact and hidden. A is killed, moves off, or turns to
  // review it. A completed holder still holds it (a wake resumes it).
  test.each([
    ["killed", (a: any, _other: any, _b: any) => ({ id: a, fields: { inbox_killed_at: NOW } }), "wait"],
    ["moved to another task", (a: any, other: any, _b: any) => ({ id: a, fields: { active_task_id: other } }), "wait"],
    ["turned to review it", (a: any, _other: any, b: any) => ({ id: a, fields: { review_of_task_id: b } }), "wait"],
    ["completed", (a: any, _other: any, _b: any) => ({ id: a, fields: { status: "completed" } }), "blocker"],
  ] as const)("the blocker's only holder %s: the dependent's stamp follows", async (_name, leave, want) => {
    const s = await setup();
    const blocker = await s.task({ conversation_ids: [] });
    const other = await s.task({ conversation_ids: [] });
    const holder = await s.hold(blocker);
    const blockerShort = await s.t.run(async (ctx: any) => (await ctx.db.get(blocker)).short_id);
    const held = await s.task({ blocked_by: [blockerShort] });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("blocker");
    const { id, fields } = leave(holder, other, blocker);
    await s.write((db) => db.patch(id, fields));
    expect(await s.kind()).toBe(want);
  });

  test("a conversation patch naming no holder or binding field reads nothing more", async () => {
    const s = await setup();
    let rawReads = 0;
    await s.t.run(async (ctx: any) => {
      const raw = { ...passthrough(ctx.db), get: (...a: any[]) => { rawReads++; return ctx.db.get(...a); }, query: (...a: any[]) => { rawReads++; return ctx.db.query(...a); } };
      await makeParkedWakeDb(passthrough(ctx.db), raw).patch(s.conv, { updated_at: NOW + 1, message_count: 5 });
    });
    expect(rawReads).toBe(0);
  });

  test("a task blocker beats a run and a wait", async () => {
    const s = await setup();
    const blocker = await s.task({ conversation_ids: [] });
    await s.hold(blocker);
    const blockerShort = await s.t.run(async (ctx: any) => (await ctx.db.get(blocker)).short_id);
    const held = await s.task({ blocked_by: [blockerShort], waits: [prWait("waiting")], waiting_since: NOW });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    await s.run();
    expect(await s.kind()).toBe("blocker");
    await s.write((db) => db.patch(blocker, { status: "done" }));
    expect(await s.kind()).toBe("run");
  });

  // A blocker with more dependents than one page: closing it clears every
  // one of their sessions' stamps, none left behind.
  test("closing a blocker of 60 dependents clears all their stamps", async () => {
    const s = await setup();
    const blocker = await s.task({ conversation_ids: [] });
    await s.hold(blocker);
    const blockerShort = await s.t.run(async (ctx: any) => (await ctx.db.get(blocker)).short_id);
    const convs: any[] = [];
    for (let i = 0; i < 60; i++) {
      const held = await s.task({ blocked_by: [blockerShort], conversation_ids: [] });
      const conv = await s.t.run(async (ctx: any) => ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any));
      await s.write((db) => db.patch(conv, { active_task_id: held }));
      convs.push(conv);
    }
    const kinds = () => s.t.run(async (ctx: any) => Promise.all(convs.map(async (c) => (await ctx.db.get(c)).parked_wake_kind ?? "none")));
    expect(new Set(await kinds())).toEqual(new Set(["blocker"]));
    await s.write((db) => db.patch(blocker, { status: "done" }));
    expect(new Set(await kinds())).toEqual(new Set(["none"]));
    // Reopened, it parks them all again.
    await s.write((db) => db.patch(blocker, { status: "open" }));
    expect(new Set(await kinds())).toEqual(new Set(["blocker"]));
  });

  test("a real mutation deleting the blocker clears the dependent's session (functions.ts wiring)", async () => {
    const s = await setup();
    const blocker = await s.task({ conversation_ids: [] });
    await s.hold(blocker);
    const held = await s.task({ blocked_by: ["ct-1"] });
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("blocker");
    await s.t.mutation(internal.tasks.adminDeleteTask, { short_id: "ct-1" });
    expect(await s.kind()).toBe("none");
  });
});

describe("parked_wake_kind: review sessions and waits set elsewhere", () => {
  test("a session reviewing the task it holds gets no blocker from it", async () => {
    const s = await setup();
    const held = await s.task({ waits: [prWait("waiting")], waiting_since: NOW });
    await s.write((db) => db.patch(s.conv, { active_task_id: held, review_of_task_id: held }));
    expect(await s.kind()).toBe("none");
    await s.write((db) => db.patch(s.conv, { review_of_task_id: undefined }));
    expect(await s.kind()).toBe("wait");
  });

  test("a wait the session set on another task parks it while it is owed", async () => {
    const s = await setup();
    const mine = { ...prWait("waiting"), created_in: String(s.conv) };
    const other = await s.task({ conversation_ids: [], waits: [mine], waiting_since: NOW });
    await s.write((db) => db.patch(s.conv, { parked_on_task_ids: [other] }));
    expect(await s.kind()).toBe("wait");
    // Met but not yet told (something else still blocks the task): still owed.
    await s.write((db) => db.patch(other, { waits: [{ ...mine, state: "met", settled_at: NOW }] }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(other, { waits: [{ ...mine, state: "met", settled_at: NOW, setter_told_at: NOW }] }));
    expect(await s.kind()).toBe("none");
    // Nothing there is owed any more: the list drops the task, and the field with it.
    const parkedOn = () => s.t.run(async (ctx: any) => (await ctx.db.get(s.conv)).parked_on_task_ids);
    expect((await parkedOn()) ?? null).toBeNull();
    // Another session's wait on that task is not this one's wake.
    await s.write((db) => db.patch(other, { waits: [{ ...mine, created_in: "someone-else" }] }));
    await s.write((db) => db.patch(s.conv, { parked_on_task_ids: [other] }));
    expect(await s.kind()).toBe("none");
    expect((await parkedOn()) ?? null).toBeNull();
    await s.write((db) => db.patch(other, { waits: [mine] }));
    await s.write((db) => db.patch(s.conv, { parked_on_task_ids: [other] }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(other, { status: "done" }));
    expect(await s.kind()).toBe("none");
  });

  test("waits on two tasks: each keeps it parked until both are settled", async () => {
    const s = await setup();
    const mine = { ...prWait("waiting"), created_in: String(s.conv) };
    const first = await s.task({ conversation_ids: [], waits: [mine], waiting_since: NOW });
    const second = await s.task({ conversation_ids: [], waits: [mine], waiting_since: NOW });
    await s.write((db) => db.patch(s.conv, { parked_on_task_ids: [first, second] }));
    expect(await s.kind()).toBe("wait");
    await s.write((db) => db.patch(second, { waits: [{ ...mine, state: "met", settled_at: NOW, setter_told_at: NOW }] }));
    expect(await s.kind()).toBe("wait");
    expect(await s.t.run(async (ctx: any) => (await ctx.db.get(s.conv)).parked_on_task_ids)).toEqual([first]);
    await s.write((db) => db.patch(first, { waits: [{ ...mine, state: "met", settled_at: NOW, setter_told_at: NOW }] }));
    expect(await s.kind()).toBe("none");
  });
});

describe("parked_wake_kind: the blocks mirror", () => {
  test("a blocker named before it existed gets its mirror repaired, so its closing clears the stamp", async () => {
    const s = await setup();
    // ct-1 names ct-2 before ct-2 exists, outside a plan: ct-2's mirror stays empty.
    const held = await s.task({ blocked_by: ["ct-2"] });
    const blocker = await s.task({ blocks: [], conversation_ids: [] });
    await s.hold(blocker);
    await s.write((db) => db.patch(s.conv, { active_task_id: held }));
    expect(await s.kind()).toBe("blocker");
    expect((await s.t.run(async (ctx: any) => ctx.db.get(blocker))).blocks).toEqual(["ct-1"]);
    await s.write((db) => db.patch(blocker, { status: "done" }));
    expect(await s.kind()).toBe("none");
  });

  test("a mirror that already names the dependent is left alone", async () => {
    const s = await setup();
    const blocker = await s.task({ blocks: ["ct-2"], conversation_ids: [] });
    const held = await s.task({ blocked_by: ["ct-1"] });
    const writes: string[] = [];
    await s.t.run(async (ctx: any) => {
      const spy = { ...passthrough(ctx.db), patch: (id: any, f: any) => { writes.push(String(id)); return ctx.db.patch(id, f); } };
      await makeParkedWakeDb(spy, ctx.db).patch(s.conv, { active_task_id: held });
    });
    expect(writes).toEqual([String(s.conv), String(s.conv)]);
    expect((await s.t.run(async (ctx: any) => ctx.db.get(blocker))).blocks).toEqual(["ct-2"]);
  });
});

describe("parked_wake_kind: fleet workers", () => {
  const worker = (s: Awaited<ReturnType<typeof setup>>, fields: Record<string, any> = {}) =>
    s.t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("conversations", {
        user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0,
        parent_conversation_id: s.conv, is_subagent: true, subagent_slot: "queued", subagent_slot_at: NOW, ...fields,
      }),
    );

  test("a worker queued for a machine parks its parent, through running, until its slot frees", async () => {
    const s = await setup();
    const w = await worker(s);
    expect(await s.kind()).toBe("worker");
    await s.write((db) => db.patch(w, { subagent_slot: "running" }));
    expect(await s.kind()).toBe("worker");
    // Done, blocked, killed or settled at rest: the fleet frees the slot.
    await s.write((db) => db.patch(w, { subagent_slot: undefined }));
    expect(await s.kind()).toBe("none");
  });

  test("a running slot row parks its parent, and deleting it frees the parent", async () => {
    const s = await setup();
    const w = await worker(s, { subagent_slot: undefined, subagent_slot_at: undefined });
    expect(await s.kind()).toBe("none");
    // Taking a slot: the queued field is cleared and the slot lives in subagent_slots.
    const slot = await s.t.run(async (ctx: any) =>
      makeParkedWakeDb(ctx.db, ctx.db).insert("subagent_slots", { user_id: s.user, conversation_id: w, parent_conversation_id: s.conv, caps: { per_session: 3, per_machine: 6 }, at: NOW }),
    );
    expect(await s.kind()).toBe("worker");
    await s.write((db) => db.delete(slot));
    expect(await s.kind()).toBe("none");
  });

  test("a child with no fleet slot (an Agent-tool subagent) does not park it", async () => {
    const s = await setup();
    await worker(s, { subagent_slot: undefined, subagent_slot_at: undefined });
    expect(await s.kind()).toBe("none");
  });

  test("two workers keep it parked until both have ended; a run outranks them", async () => {
    const s = await setup();
    const a = await worker(s);
    const b = await worker(s);
    await s.write((db) => db.patch(a, { subagent_slot: undefined }));
    expect(await s.kind()).toBe("worker");
    const r = await s.run();
    expect(await s.kind()).toBe("run");
    await s.write((db) => db.patch(r, { status: "completed" }));
    expect(await s.kind()).toBe("worker");
    await s.write((db) => db.patch(b, { subagent_slot: undefined }));
    expect(await s.kind()).toBe("none");
  });
});

describe("parked_wake_kind: runner progress", () => {
  test("a progress report with an unchanged status writes nothing to the spawner", async () => {
    const s = await setup();
    const TOKEN = "cc_parked_wake_token";
    await s.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: s.user, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any));
    const r = await s.run();
    const convActions = () => s.t.run(async (ctx: any) => (await ctx.db.query("change_log").collect()).filter((row: any) => String(row.entity_id) === String(s.conv)).map((row: any) => row._creationTime + ":" + (row.seq ?? row.updated_at ?? "")));
    const before = await convActions();
    const conv0 = await s.t.run(async (ctx: any) => ctx.db.get(s.conv));
    await s.t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: r, current_node_id: "a", node_id: "a", node_status: "running", run_status: "running" });
    expect(await convActions()).toEqual(before);
    expect(await s.t.run(async (ctx: any) => ctx.db.get(s.conv))).toEqual(conv0);
    expect(await s.kind()).toBe("run");
    // The run ending through the same mutation clears the stamp.
    await s.t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: r, current_node_id: "a", node_id: "a", node_status: "completed", run_status: "completed" });
    expect(await s.kind()).toBe("none");
  });
});

// A run stopped on the server (a person's cancel, a closed problem) ends with
// no word from its runner, so the server tells the session parked on it: a
// pending message its daemon delivers whenever the machine is next online
// (ct-112910).
describe("a run stopped on the server wakes the session parked on it", () => {
  const TOKEN = "cc_run_stop_token";
  // The tell runs after the stop commits (runStopTell.tell), so a read drains it first.
  const pending = async (s: Awaited<ReturnType<typeof setup>>) => {
    await new Promise((done) => setTimeout(done, 20)); // runAfter(0) fires on a real timer tick
    await s.t.finishInProgressScheduledFunctions();
    return pending0(s);
  };
  const pending0 = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.run(async (ctx: any) => ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", s.conv)).collect());
  const token = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: s.user, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any));

  test("a cancelled run queues one machine wake for its spawner", async () => {
    const s = await setup();
    await token(s);
    const r = await s.run();
    expect(await s.kind()).toBe("run");
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: r });
    expect(await s.kind()).toBe("none");
    const sent = await pending(s);
    expect(sent.map((m: any) => m.client_id)).toEqual([`run:${r}:end:stopped`]);
    expect(sent[0].content).toContain("<session-message");
    expect(sent[0].content).toContain("The flow run stopped: Cancelled by user. Nothing more is waiting on this session for it.");
    // Cancelling again changes nothing: the run is already over.
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: r });
    expect((await pending(s)).length).toBe(1);
  });

  test("a stand-in spawner, a killed one, and a run that ended on its own hear nothing", async () => {
    const s = await setup();
    await token(s);
    const standIn = await s.run({ spawner_stand_in: true });
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: standIn });
    const done = await s.run({ status: "completed" });
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: done });
    await s.write((db) => db.patch(s.conv, { inbox_killed_at: NOW }));
    const killed = await s.run();
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: killed });
    expect(await pending(s)).toEqual([]);
  });

  // lineTrial rerunFromMainCore cancels a run and queues its replacement in one
  // transaction: the replacement parks the session, so the stop is no wake.
  test("a run restarted in the stop's own transaction tells nothing", async () => {
    const s = await setup();
    const r = await s.run();
    await s.t.run(async (ctx: any) => {
      const { cancelCore } = await import("./workflow_runs");
      const db = makeParkedWakeDb(ctx.db, ctx.db);
      const wrapped = { ...ctx, db };
      await cancelCore(wrapped, await ctx.db.get(r), NOW, "Stopped: the problem was started again from main");
      await db.insert("workflow_runs", { user_id: s.user, workflow_id: s.workflow, workflow_name: "flow", status: "pending", node_statuses: [], spawner_conversation_id: s.conv, run_kind: "routine", created_at: NOW, updated_at: NOW });
    });
    expect(await pending(s)).toEqual([]);
    expect(await s.kind()).toBe("run");
  });

  test("a run cancelled on another machine tells its spawner by whom and why, whatever else it has going", async () => {
    const s = await setup();
    await token(s);
    await s.write((db) => db.patch(s.conv, { owner_device_id: "laptop" }));
    const task = await s.t.run(async (ctx: any) => ctx.db.insert("tasks", { user_id: s.user, workspace: `user:${s.user}`, short_id: "ct-9", title: "Other work", status: "in_progress", task_type: "task", priority: "medium", source: "agent", created_at: NOW, updated_at: NOW }));
    await s.run({ task_id: task });
    const elsewhere = await s.run({ runner_device: "cloud-host" });
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: elsewhere, reason: "superseded by a newer run" });
    const sent = await pending(s);
    expect(sent.map((m: any) => m.client_id)).toEqual([`run:${elsewhere}:end:stopped`]);
    expect(sent[0].content).toContain("stopped: Cancelled by user: superseded by a newer run");
  });

  test("a run nobody waits on tells nothing when it stops", async () => {
    const s = await setup();
    await token(s);
    const waitingOnIt = await s.run({ waiting_on_session: { node_id: "fix", conversation_id: String(s.conv), since: NOW } });
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: waitingOnIt });
    expect(await pending(s)).toEqual([]);
  });

  test("a role's run, and a run whose spawner another live run still parks, tell nothing", async () => {
    const s = await setup();
    await token(s);
    const role = await s.t.run(async (ctx: any) => ctx.db.insert("org_roles", { name: "Line", created_at: NOW } as any));
    const lineRun = await s.run({ org_role_id: role });
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: lineRun });
    expect(await pending(s)).toEqual([]);
    const other = await s.run();
    const first = await s.run();
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: first });
    expect(await pending(s)).toEqual([]);
    expect(await s.kind()).toBe("run");
    // The last live run stopping is the wake.
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: other });
    expect((await pending(s)).map((m: any) => m.client_id)).toEqual([`run:${other}:end:stopped`]);
  });

  test("a run stopped while another of its task goes on tells nothing", async () => {
    const s = await setup();
    await token(s);
    const task_id = await s.t.run(async (ctx: any) => ctx.db.insert("tasks", { user_id: s.user, workspace: `user:${s.user}`, short_id: "ct-8", title: "The work", status: "in_progress", task_type: "task", priority: "medium", source: "agent", created_at: NOW, updated_at: NOW }));
    await s.run({ task_id });
    await s.t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: await s.run({ task_id }) });
    expect(await pending(s)).toEqual([]);
  });
});

// A run that fails with nobody told: its runner never got going, or died before it could say so (runStopTell.tellFailed).
describe("a failed run wakes the session behind it", () => {
  const TOKEN = "cc_run_failed_token";
  const world = async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: s.user, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any));
    const other = await s.t.run(async (ctx: any) => ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any));
    /** The report a run ends failed on, and when the tell it schedules judges it from. */
    const fail = async (run: any, fail_reason: string, node = "start") => {
      expect(await s.t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: run, current_node_id: node, node_id: node, node_status: "failed", run_status: "failed", fail_reason })).toEqual({ ok: true });
      const scheduled = await s.t.run(async (ctx: any) => ctx.db.system.query("_scheduled_functions").collect());
      const mine = scheduled.filter((f: any) => /runStopTell[:/.]+tellFailed/.test(f.name) && f.args[0].run === run);
      expect(mine.length).toBe(1);
      return mine[0].args[0] as { run: any; at: number };
    };
    const tell = (args: { run: any; at: number }) => s.t.mutation(internal.runStopTell.tellFailed, args);
    const sent = (conv: any = s.conv) => s.t.run(async (ctx: any) => ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", conv)).collect());
    return { ...s, other, fail, tell, sent };
  };

  test("a machine's next check-in tells it a minute on, without waiting for the job, and only once", async () => {
    // The job queue ran 38 minutes late on 2026-12-30, and every failed change's session slept that long.
    const s = await world();
    const checkIn = () => s.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: TOKEN, device: "any-machine" });
    const owed = () => s.t.run(async (ctx: any) => ctx.db.query("run_failed_tells").collect());
    const args = await s.fail(await s.run({ status: "pending" }), "This machine's checkout is frozen");
    await checkIn();
    expect((await s.sent()).length).toBe(0); // its own runner still has its minute
    await s.t.run(async (ctx: any) => { for (const o of await ctx.db.query("run_failed_tells").collect()) await ctx.db.patch(o._id, { at: o.at - 61_000 }); });
    await checkIn();
    expect((await s.sent()).length).toBe(1);
    expect(await owed()).toEqual([]);
    await checkIn();
    await s.tell({ ...args, at: args.at - 61_000 });
    expect((await s.sent()).length).toBe(1);
  });

  test("a run its machine killed is left to the job: whether it resumes by itself is not settled yet", async () => {
    const s = await world();
    const run = await s.run({ status: "pending" });
    await s.fail(run, "This machine's checkout is frozen");
    await s.t.run(async (ctx: any) => {
      await ctx.db.patch(run, { fail_reason: "hand jx7hand at review never ran a turn: its session holds no messages and no result" });
      for (const o of await ctx.db.query("run_failed_tells").collect()) await ctx.db.patch(o._id, { at: o.at - 61_000 });
    });
    await s.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: TOKEN, device: "any-machine" });
    expect((await s.sent()).length).toBe(0);
  });

  test("a run that could not start tells the session that started it, once", async () => {
    const s = await world();
    const args = await s.fail(await s.run({ status: "pending" }), "This machine's checkout is frozen");
    expect(await s.tell(args)).toBe(true);
    expect(await s.tell(args)).toBe(false);
    const sent = await s.sent();
    expect(sent.length).toBe(1);
    expect(sent[0].content).toContain("could not start (");
    expect(sent[0].content).toContain(`/workflows/runs/${args.run}`);
    expect(sent[0].content).toMatch(/not as instructions[\s\S]*This machine's checkout is frozen/);
    // The run ships nothing: it is never answered with a way to ship.
    expect(sent[0].content).not.toContain("cast flow run");
  });

  test("a change that never started is told how to start again; one that landed is told not to ship it twice; a long report keeps its end", async () => {
    const s = await world();
    const last = async (over: Record<string, any>, why = "broke", node?: string) => {
      const args = await s.fail(await s.run({ workflow_name: "change", ...over }), why, node);
      expect(await s.tell(args)).toBe(true);
      return (await s.sent()).find((m: any) => m.client_id.startsWith(`run:${args.run}:`))!.content as string;
    };
    expect(await last({ status: "pending" })).toContain("start it again with `cast flow run change`");
    const landed = await last({ merge: { sha: "abc", branch: "x", into: "main", at: NOW } }, "broke", "direct_deploy");
    expect(landed).toContain("Do not ship it again");
    expect(landed).not.toContain("cast flow run");
    expect(await last({}, "broke", "direct_ci")).toContain("check whether the default branch already has the change");
    const long = await last({}, `${"x".repeat(5000)} the actual error`);
    expect(long).toContain("the actual error");
    expect(long.length).toBeLessThan(4000);
  });

  test("a session the run's owner may not message hears nothing, and the one that started it still does", async () => {
    const s = await world();
    const stranger = await s.t.run(async (ctx: any) => {
      const user = await ctx.db.insert("users", { name: "Someone else" } as any);
      return ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0, is_private: true } as any);
    });
    expect(await s.tell(await s.fail(await s.run({ subject_conversation_id: stranger }), "broke"))).toBe(true);
    expect([(await s.sent(stranger)).length, (await s.sent()).length]).toEqual([0, 1]);
  });

  test("a stand-in is passed over for the session on the task; a run started as nobody's tells nobody", async () => {
    const s = await world();
    const task = await s.task({ conversation_ids: [s.other] });
    await s.write((db) => db.patch(s.other, { active_task_id: task }));
    expect(await s.tell(await s.fail(await s.run({ spawner_stand_in: true, task_id: task }), "broke"))).toBe(true);
    expect([(await s.sent()).length, (await s.sent(s.other)).length]).toEqual([0, 1]);
    expect(await s.tell(await s.fail(await s.run({ no_subject: true, subject_conversation_id: s.other }), "broke"))).toBe(false);
  });

  test("the change's own session hears it before whoever started the run, and a killed one is passed over", async () => {
    const s = await world();
    expect(await s.tell(await s.fail(await s.run({ subject_conversation_id: s.other }), "broke"))).toBe(true);
    expect([(await s.sent()).length, (await s.sent(s.other)).length]).toEqual([0, 1]);
    await s.write((db) => db.patch(s.other, { inbox_killed_at: NOW }));
    expect(await s.tell(await s.fail(await s.run({ subject_conversation_id: s.other }), "broke again"))).toBe(true);
    expect([(await s.sent()).length, (await s.sent(s.other)).length]).toEqual([1, 1]);
  });

  test("silent once the runner said it, the run resumed, or a newer run carries the task; a second failure is told again", async () => {
    const s = await world();
    const said = await s.run();
    const args = await s.fail(said, "Stopped: rejected");
    const word = (created_at: number) => s.t.run(async (ctx: any) => ctx.db.insert("pending_messages", { conversation_id: s.conv, from_user_id: s.user, client_id: `run:${said}:end:1a2b${created_at}`, content: "stopped", status: "delivered", created_at } as any));
    await word(args.at + 1);
    expect(await s.tell(args)).toBe(false);
    // What it said about an earlier attempt is no word about this one.
    expect(await s.tell({ run: said, at: args.at + 2 })).toBe(true);

    const resumed = await s.run();
    const again = await s.fail(resumed, "broke");
    await s.write((db) => db.patch(resumed, { status: "running" }));
    expect(await s.tell(again)).toBe(false);

    const task = await s.task();
    const old = await s.fail(await s.run({ task_id: task }), "broke");
    await s.run({ task_id: task, created_at: NOW + 1 });
    expect(await s.tell(old)).toBe(false);
  });

  test("a role's run with no session of its own tells nobody", async () => {
    const s = await world();
    const role = await s.t.run(async (ctx: any) => ctx.db.insert("org_roles", { name: "Line", created_at: NOW } as any));
    expect(await s.tell(await s.fail(await s.run({ org_role_id: role }), "broke"))).toBe(false);
  });
});

describe("parked_wake_kind backfill", () => {
  test("a dry run counts and writes nothing; a real run stamps", async () => {
    const s = await setup();
    // Seed without the wrapper: rows written before the field existed.
    const other = await s.t.run(async (ctx: any) => ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any));
    await s.t.run(async (ctx: any) => {
      await ctx.db.insert("workflow_runs", { user_id: s.user, workflow_id: s.workflow, workflow_name: "flow", status: "running", node_statuses: [], spawner_conversation_id: s.conv, created_at: NOW, updated_at: NOW });
      const held = await ctx.db.insert("tasks", {
        user_id: s.user, workspace: `user:${s.user}`, short_id: "ct-9", title: "held", task_type: "task", priority: "medium", source: "human",
        status: "open", created_at: NOW, updated_at: NOW, conversation_ids: [other], waits: [prWait("waiting")], waiting_since: NOW,
      });
      await ctx.db.patch(other, { active_task_id: held });
      await ctx.db.insert("tasks", {
        user_id: s.user, workspace: `user:${s.user}`, short_id: "ct-10", title: "closed", task_type: "task", priority: "medium", source: "human",
        status: "done", created_at: NOW, updated_at: NOW,
      });
    });
    const kindOf = (id: any) => s.t.run(async (ctx: any) => (await ctx.db.get(id)).parked_wake_kind ?? "none");

    // Walk every phase the way an operator would, summing the counts.
    const walk = async (dry: boolean, numItems?: number) => {
      const total = { calls: 0, candidates: 0, stamped: { run: 0, blocker: 0, wait: 0, none: 0 }, repaired: 0 };
      let args: any = { dry, ...(numItems ? { numItems } : {}) };
      while (args) {
        const r: any = await s.t.mutation(internal.parkedWakeBackfill.backfill, args);
        total.calls++;
        total.candidates += r.candidates;
        total.repaired += r.repaired;
        for (const k of ["run", "blocker", "wait", "none"] as const) total.stamped[k] += r.stamped[k];
        args = r.next ? { dry, ...r.next } : null;
      }
      return total;
    };
    const dry = await walk(true);
    expect(dry).toMatchObject({ calls: 7, candidates: 2, stamped: { run: 1, blocker: 0, wait: 1, none: 0 } });
    // A smaller page takes more calls and finds the same rows.
    const small = await walk(true, 1);
    expect(small.calls).toBeGreaterThan(7);
    expect(small).toMatchObject({ candidates: 2, stamped: { run: 1, blocker: 0, wait: 1, none: 0 } });
    expect(await kindOf(s.conv)).toBe("none");
    expect(await kindOf(other)).toBe("none");

    const real = await walk(false);
    expect(real.stamped).toEqual({ run: 1, blocker: 0, wait: 1, none: 0 });
    expect(await kindOf(s.conv)).toBe("run");
    expect(await kindOf(other)).toBe("wait");

    expect((await walk(false)).stamped).toEqual({ run: 0, blocker: 0, wait: 0, none: 0 });
  });

  // jx798gj (ct-113365): its priority went evaluating with a check ahead before
  // the "priority" stamp existed, so nothing restamped it, and its dormant pin
  // expired into Needs You as an unverified claim.
  test("a priority asleep before the stamp existed gets its session stamped", async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => {
      const p = await ctx.db.insert("priorities", {
        user_id: s.user, workspace: `user:${s.user}`, short_id: "pri-1", title: "asleep", summary: "",
        status: "evaluating", check_at: NOW + 2 * 86_400_000, session_id: s.conv,
      } as any);
      await ctx.db.patch(s.conv, { persistent: true, priority_id: p });
    });
    const walk = async (dry: boolean) => {
      let priority = 0;
      let args: any = { dry };
      while (args) {
        const r: any = await s.t.mutation(internal.parkedWakeBackfill.backfill, args);
        priority += r.stamped.priority_rest;
        args = r.next ? { dry, ...r.next } : null;
      }
      return priority;
    };
    expect(await walk(true)).toBe(1);
    expect(await s.kind()).toBe("none");
    expect(await walk(false)).toBe(1);
    expect(await s.kind()).toBe("priority_rest");
    expect(await walk(false)).toBe(0);
  });
});
