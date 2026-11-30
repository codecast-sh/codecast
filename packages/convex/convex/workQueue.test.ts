// The work queue end to end (workQueue.ts): a brand-new session's start waits
// for a machine with room when the work_queue feature is on, drains in rank
// order onto the machine with the most free memory, holds its messages while
// it waits, and changes nothing with the feature off.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { enqueueStartSession } from "./devices";
import { drainStartQueue } from "./workQueue";
import { canDaemonSeePendingMessage, enqueuePendingMessage } from "./pendingMessages";
import { drainFleet } from "./subagentFleet";
import { applyHideTransition } from "./cleanup";
import { QUEUE_START_SPACING_MS } from "@codecast/shared/contracts";
import { linkSession } from "./lib/priorityLinks";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);

const GB = 1024 ** 3;
const TOKEN = "work-queue-token";

type MachineSpec = { id: string; roots?: string[]; total?: number; free?: number; pressure?: "normal" | "elevated"; online?: boolean; reported?: boolean };

const snapshot = (device: string, at: number, m: MachineSpec) => ({
  version: 1 as const, deviceId: device, platform: "darwin", collectionDurationMs: 4, limitations: [], processes: [], groups: [], omittedProcessCount: 0,
  sample: { at, memoryTotal: m.total ?? 64 * GB, memoryAvailable: m.free ?? 32 * GB, memoryAvailableIsEstimate: true, load1: 1, logicalCpus: 8, pressure: m.pressure ?? "normal" },
});

async function world(opts: { flag?: boolean; machines?: MachineSpec[] } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const machines = opts.machines ?? [{ id: "mac" }];
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada" } as any);
    const team = await ctx.db.insert("teams", { name: "Union", created_at: now, features: { work_queue: opts.flag !== false, priorities: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "test", created_at: now, last_used_at: now } as any);
    for (const m of machines) {
      await ctx.db.insert("devices", { user_id: user, device_id: m.id, label: m.id, platform: "darwin", last_seen: m.online === false ? now - 3_600_000 : now, local_project_roots: m.roots ?? ["/repo"] } as any);
      if (m.reported !== false) await ctx.db.insert("machine_resources", { user_id: user, device_id: m.id, received_at: now, snapshot: snapshot(m.id, now - 5_000, m), history: [] } as any);
    }
    return { user, team };
  });
  const user = ids.user as Id<"users">;
  const conv = (title: string, extra: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("conversations", {
    user_id: user, agent_type: "claude_code", session_id: `s-${title}`, short_id: title.slice(0, 7), title, project_path: "/repo", git_root: "/repo",
    started_at: now, updated_at: now, message_count: 0, status: "active", ...extra,
  } as any)) as Promise<Id<"conversations">>;
  const start = (id: Id<"conversations">, extra: Record<string, unknown> = {}) =>
    t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id, agentType: "claude", projectPath: "/repo", gitRoot: "/repo", queueable: true, ...extra } as any));
  const starts = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c: any) => c.command === "start_session")
    .map((c: any) => ({ conversation: JSON.parse(c.args).conversation_id as string, device: c.target_device_id as string | undefined })));
  const row = (id: Id<"conversations">) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  const setMachine = (device: string, m: Partial<MachineSpec> & { at?: number }) => t.run(async (ctx) => {
    const r = await ctx.db.query("machine_resources").withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", device)).unique();
    await ctx.db.patch(r!._id, { snapshot: snapshot(device, m.at ?? Date.now() - 5_000, { id: device, ...m }) as any });
  });
  const drain = (at = Date.now()) => t.run(async (ctx) => { await drainStartQueue(ctx, user, at); });
  const priority = (short_id: string, ai_rank: number, workspace = `team:${ids.team}`) => t.run((ctx) => ctx.db.insert("priorities", {
    user_id: user, workspace, short_id, title: short_id, summary: "", status: "active", ai_rank,
    steps: [], first_seen_at: now, last_active_at: now, pass_at: now,
  } as any));
  const asUser = t.withIdentity({ subject: `${user}|session` });
  const startArgs = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c: any) => c.command === "start_session").map((c: any) => JSON.parse(c.args)));
  return { t, user, team: ids.team, now, conv, start, starts, startArgs, row, setMachine, drain, priority, asUser };
}

describe("flag off", () => {
  test("a queueable start on a full machine starts at once and writes no queue field", async () => {
    const w = await world({ flag: false, machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("first");
    expect(await w.start(id)).not.toBeNull();
    expect(await w.starts()).toEqual([{ conversation: id, device: "mac" }]);
    const r = await w.row(id);
    expect(r.start_queue_key).toBeUndefined();
    expect(r.start_queue).toBeUndefined();
    // The list says the feature is off, so `cast queue` leaves its section out.
    expect((await w.asUser.query(api.workQueue.list, {})).on).toBe(false);
  });
  test("rows left in the queue when the flag goes off start on the next drain instead of waiting forever", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("left");
    expect(await w.start(id)).toBeNull();
    await w.t.run(async (ctx) => ctx.db.patch(w.team as any, { features: { work_queue: false } } as any));
    await w.drain();
    expect((await w.starts()).map((s) => s.conversation)).toEqual([id]);
    expect((await w.row(id)).start_queue_key).toBeUndefined();
  });
});

describe("joining the queue", () => {
  test("a machine with room takes the start at once, and its next start waits two minutes", async () => {
    const w = await world();
    const a = await w.conv("a");
    const b = await w.conv("b");
    expect(await w.start(a)).not.toBeNull();
    expect(await w.start(b)).toBeNull();
    expect(await w.starts()).toEqual([{ conversation: a, device: "mac" }]);
    const queued = await w.row(b);
    expect(queued.start_queue).toMatchObject({ rank: null, device: null });
    expect(queued.start_queue.start).toMatchObject({ agentType: "claude", projectPath: "/repo" });
    // Within the spacing nothing more starts; past it, a fresh report lets the next one go.
    await w.drain(Date.now() + 60_000);
    expect(await w.starts()).toHaveLength(1);
    const later = Date.now() + QUEUE_START_SPACING_MS + 1_000;
    await w.setMachine("mac", { at: later - 5_000 });
    await w.drain(later);
    expect(await w.starts()).toEqual([{ conversation: a, device: "mac" }, { conversation: b, device: "mac" }]);
    expect((await w.row(b)).start_queue_key).toBeUndefined();
  });

  test("too small, never stuck: a machine under 20 GB in all starts it at once", async () => {
    const w = await world({ machines: [{ id: "mac", total: 16 * GB, free: GB }] });
    const a = await w.conv("a");
    const b = await w.conv("b");
    await w.start(a);
    await w.start(b);
    expect((await w.starts()).map((s) => s.conversation)).toEqual([a, b]);
  });

  test("a start that is not queueable (a restart, a move) never waits", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    expect(await w.start(a, { queueable: false })).not.toBeNull();
    expect((await w.row(a)).start_queue_key).toBeUndefined();
  });
});

describe("the drain", () => {
  test("orders by rank, then arrival, with no-priority rows last, and starts the top on the freest machine", async () => {
    const w = await world({ machines: [{ id: "small", free: 2 * GB }, { id: "big", free: 2 * GB }] });
    const p1 = await w.priority("pri-1", 1);
    const p2 = await w.priority("pri-2", 2);
    const none = await w.conv("none");
    const second = await w.conv("second", { priority_id: p2 });
    const firstLate = await w.conv("firstlate", { priority_id: p1 });
    for (const id of [none, second, firstLate]) expect(await w.start(id)).toBeNull();
    const firstEarlier = await w.conv("firstearlier", { priority_id: p1 });
    expect(await w.start(firstEarlier)).toBeNull();
    const list = await w.asUser.query(api.workQueue.list, {});
    expect(list.on).toBe(true);
    expect(list.rows.map((r: any) => r.title)).toEqual(["firstlate", "firstearlier", "second", "none"]);
    expect(list.rows.map((r: any) => r.rank)).toEqual([1, 1, 2, null]);
    expect(list.rows[0].priority).toEqual({ id: "pri-1", title: "pri-1", rank: 1 });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [firstLate]: 1, [firstEarlier]: 2, [second]: 3, [none]: 4 });
    expect(list.machines.map((m: any) => [m.device_id, m.room.state])).toEqual([["small", "full"], ["big", "full"]]);

    await w.setMachine("small", { free: 20 * GB });
    await w.setMachine("big", { free: 40 * GB });
    await w.drain();
    // Top of the queue onto the freest machine, the next onto the other; each machine is then spaced.
    expect(await w.starts()).toEqual([{ conversation: firstLate, device: "big" }, { conversation: firstEarlier, device: "small" }]);
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [second]: 1, [none]: 2 });
  });

  test("a subagent with no priority of its own takes its parent's rank", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    await w.priority("pri-1", 1);
    const p2 = await w.priority("pri-2", 2);
    const parent = await w.conv("parent", { priority_id: p2 });
    const worker = await w.conv("worker", { parent_conversation_id: parent, is_subagent: true });
    await w.start(worker);
    expect((await w.row(worker)).start_queue.rank).toBe(2);
    // Its row's chip names the parent's priority too.
    const row = (await w.asUser.query(api.workQueue.list, {})).rows.find((r: any) => r.id === String(worker));
    expect(row.priority).toEqual({ id: "pri-2", title: "pri-2", rank: 2 });
  });

  test("a pinned row goes only to its machine, and a row nobody has room for is skipped while the rest drain", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }] });
    const pinned = await w.conv("pinned");
    const free = await w.conv("free");
    await w.start(pinned, { targetDeviceId: "mini" });
    await w.start(free);
    expect((await w.row(pinned)).start_queue.device).toBe("mini");
    await w.setMachine("mac", { free: 40 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: free, device: "mac" }]);
    await w.setMachine("mini", { free: 20 * GB });
    await w.drain();
    expect((await w.starts())[1]).toEqual({ conversation: pinned, device: "mini" });
  });

  test("only a machine holding the checkout takes a row with a path", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }, { id: "linux", roots: ["/home/x"], free: 50 * GB }] });
    const id = await w.conv("a");
    expect(await w.start(id)).toBeNull();
    await w.setMachine("mac", { free: 20 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: id, device: "mac" }]);
  });

  test("a resource report runs the drain", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("a");
    await w.start(id);
    // The seeded report is fresh, so let the next one past the once-a-minute throttle.
    await w.t.run(async (ctx) => {
      const r = await ctx.db.query("machine_resources").first();
      await ctx.db.patch(r!._id, { received_at: Date.now() - 120_000, snapshot: snapshot("mac", Date.now() - 120_000, { id: "mac", free: 2 * GB }) as any });
    });
    await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: snapshot("mac", Date.now(), { id: "mac", free: 30 * GB }) });
    expect(await w.starts()).toEqual([{ conversation: id, device: "mac" }]);
  });
});

describe("typecheck asks served by rank", () => {
  const agent = (pid: number, sessionId: string) => ({ pid, ppid: 1, name: "claude", kind: "agent" as const, cpu: 1, rss: 1, sessionId });
  const reportOf = (device: string, sessions: string[], waitingJobs?: unknown[]) => ({
    ...snapshot(device, Date.now(), { id: device }),
    sample: { ...snapshot(device, Date.now(), { id: device }).sample, processCount: sessions.length },
    processes: sessions.map((s, i) => agent(100 + i, s)),
    ...(waitingJobs ? { waitingJobs } : {}),
  });
  const seed = async (flag: boolean) => {
    const w = await world({ flag, machines: [{ id: "mac", reported: false }, { id: "mini", reported: false }] });
    const p1 = await w.priority("pri-1", 1);
    const p2 = await w.priority("pri-2", 2);
    const a = await w.conv("a", { priority_id: p2 });
    const b = await w.conv("b", { priority_id: p1 });
    const worker = await w.conv("worker", { parent_conversation_id: a });
    const none = await w.conv("none");
    const elsewhere = await w.conv("elsewhere", { priority_id: p1 });
    const bea = await w.t.run((ctx) => ctx.db.insert("users", { name: "Bea" } as any));
    const theirs = await w.t.run((ctx) => ctx.db.insert("conversations", {
      user_id: bea, agent_type: "claude_code", session_id: "s-theirs", title: "theirs", started_at: w.now, updated_at: w.now, message_count: 0, status: "active", is_private: true, priority_id: p1,
    } as any));
    await w.t.run(async (ctx) => {
      for (const [sid, conv, owner] of [["s-a", a, w.user], ["s-b", b, w.user], ["s-worker", worker, w.user], ["s-none", none, w.user], ["s-elsewhere", elsewhere, w.user], ["s-theirs", theirs, bea]] as const) {
        await ctx.db.insert("managed_sessions", { session_id: sid, conversation_id: conv, user_id: owner, pid: 1, started_at: w.now, last_heartbeat: w.now } as any);
      }
    });
    return { w, a, b, worker, none, elsewhere, theirs };
  };

  test("an accepted report answers each of its owner's sessions there with a rank, with the feature on only, and keeps the waiting asks", async () => {
    const { w, a, b, worker, elsewhere } = await seed(true);
    const jobs = [{ kind: "typecheck", project: "web", conversationId: b, at: w.now - 60_000 }, { kind: "typecheck", project: "cli", at: w.now - 120_000 }];
    const reply: any = await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: reportOf("mac", ["s-a", "s-b", "s-worker", "s-none", "s-theirs"], jobs) as any });
    // b ranks first, a second, the worker takes its parent's; no priority, another machine's session and a teammate's: none.
    expect(reply.ranks).toEqual({ [b]: 1, [a]: 2, [worker]: 2 });
    expect(reply.ranks[elsewhere]).toBeUndefined();
    const stored = await w.t.run((ctx) => ctx.db.query("machine_resources").withIndex("by_user_device", (q) => q.eq("user_id", w.user).eq("device_id", "mac")).unique());
    expect(stored!.snapshot.waitingJobs).toEqual(jobs as any);
    const other: any = await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: reportOf("mini", ["s-elsewhere"]) as any });
    expect(other.ranks).toEqual({ [elsewhere]: 1 });
  });

  test("reports whose process capture timed out, twice in a row, still answer the ranks from the process list they carry over", async () => {
    const { w, a, b } = await seed(true);
    await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: reportOf("mac", ["s-a", "s-b"]) as any });
    for (const step of [1, 2]) {
      // Past the once-a-minute throttle; the next capture misses its budget and sends no processes.
      await w.t.run(async (ctx) => {
        const r = await ctx.db.query("machine_resources").withIndex("by_user_device", (q) => q.eq("user_id", w.user).eq("device_id", "mac")).unique();
        await ctx.db.patch(r!._id, { received_at: Date.now() - 120_000 });
      });
      const timedOut = { ...snapshot("mac", Date.now() + step, { id: "mac" }), limitations: ["Process capture failed or timed out; process totals and session attribution are unavailable."] };
      const reply: any = await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: timedOut as any });
      expect(reply.accepted).toBe(true);
      expect(reply.ranks).toEqual({ [b]: 1, [a]: 2 });
    }
  });

  test("with the feature off the answer carries no ranks", async () => {
    const { w } = await seed(false);
    const reply: any = await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: reportOf("mac", ["s-a", "s-b", "s-worker"]) as any });
    expect(reply.accepted).toBe(true);
    expect("ranks" in reply).toBe(false);
    // Nor is any rank's priority read or kept for later.
    const stored = await w.t.run((ctx) => ctx.db.query("machine_resources").withIndex("by_user_device", (q) => q.eq("user_id", w.user).eq("device_id", "mac")).unique());
    expect(stored!.session_attendance!.map((x) => x.session_id).sort()).toEqual(["s-a", "s-b", "s-worker"]);
    expect(stored!.session_attendance!.every((x) => x.priority_id === undefined)).toBe(true);
  });

  test("/resources lists each machine's waiting asks in served order, naming only sessions the viewer may read", async () => {
    const { w, b, none, theirs } = await seed(true);
    const jobs = [
      { kind: "typecheck", project: "web", conversationId: b, at: w.now - 60_000 },
      { kind: "typecheck", project: "cli", conversationId: none, at: w.now - 240_000 },
      { kind: "typecheck", project: "mobile", conversationId: theirs, at: w.now - 30_000 },
      { kind: "typecheck", project: "evals", conversationId: "not-an-id", at: w.now - 10_000 },
    ];
    await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: reportOf("mac", ["s-b"], jobs) as any });
    const { machines } = await w.asUser.query(api.workQueue.list, {});
    const mac = machines.find((m: any) => m.device_id === "mac")!;
    expect(mac.jobs.map((j: any) => [j.project, j.session?.title ?? null, j.session?.priority?.rank ?? null])).toEqual([
      ["web", "b", 1], ["cli", "none", null], ["mobile", null, null], ["evals", null, null],
    ]);
    expect(mac.jobs[0].session.priority).toMatchObject({ id: "pri-1", title: "pri-1", workspace: `team:${w.team}` });
    expect(machines.find((m: any) => m.device_id === "mini")!.jobs).toEqual([]);
  });

  test("with the feature off /resources lists no waiting asks", async () => {
    const { w, b } = await seed(false);
    await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: reportOf("mac", ["s-b"], [{ kind: "typecheck", project: "web", conversationId: b, at: w.now }]) as any });
    const { machines } = await w.asUser.query(api.workQueue.list, {});
    expect(machines.every((m: any) => m.jobs.length === 0)).toBe(true);
  });
});

describe("held messages", () => {
  test("a queued session's pending message is not deliverable until the drain starts it", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("a");
    // Callers enqueue the first message before the start (task spawns) or after it (spawns): both stay held.
    await w.t.run(async (ctx) => enqueuePendingMessage(ctx, await ctx.db.get(id), w.user, { content: "before" }));
    await w.start(id);
    await w.t.run(async (ctx) => enqueuePendingMessage(ctx, await ctx.db.get(id), w.user, { content: "after" }));
    const deliverable = () => w.t.run(async (ctx) => {
      const conv = await ctx.db.get(id);
      const msgs = await ctx.db.query("pending_messages").collect();
      return msgs.filter((m: any) => canDaemonSeePendingMessage(m, conv as any, w.user, "mac")).map((m: any) => m.content);
    });
    expect(await deliverable()).toEqual([]);
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect(await deliverable()).toEqual(["before", "after"]);
  });
});

describe("leaving the queue", () => {
  test("a killed queued row never starts", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("a");
    await w.start(id);
    await w.asUser.mutation(api.conversations.killSession, { conversation_id: id } as any);
    expect((await w.row(id)).start_queue_key).toBeUndefined();
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([]);
  });

  test("a closed queued row never starts", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("a", { message_count: 3 });
    await w.start(id);
    await w.t.run(async (ctx) => applyHideTransition(ctx as any, (await ctx.db.get(id)) as any, { inbox_dismissed_at: Date.now() }, { close: true, forceKill: true }));
    expect((await w.row(id)).start_queue_key).toBeUndefined();
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([]);
  });

  test("a worker waiting in the queue keeps its fleet slot past the start window", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const parent = await w.conv("parent");
    const old = Date.now() - 20 * 60_000;
    const slot = { parent_conversation_id: parent, is_subagent: true, subagent_slot: "running", subagent_slot_at: old, subagent_caps: { per_session: 0, per_machine: 0 } };
    const waiting = await w.conv("waiting", { ...slot, start_queue_key: 1e13, start_queue: { at: old, rank: null, device: null, start: {} } });
    const gone = await w.conv("gone", slot);
    await w.t.run((ctx) => drainFleet(ctx, w.user));
    expect((await w.row(waiting)).subagent_slot).toBe("running");
    expect((await w.row(gone)).subagent_slot).toBeUndefined();
  });
});

describe("move and Start now", () => {
  test("a drag moves a row and the drain follows the new order", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const [a, b, c] = [await w.conv("a"), await w.conv("b"), await w.conv("c")];
    for (const id of [a, b, c]) await w.start(id);
    await w.asUser.mutation(api.workQueue.move, { id: c, before_id: a });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [a]: 2, [b]: 3 });
    await w.asUser.mutation(api.workQueue.move, { id: c, before_id: null });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [a]: 1, [b]: 2, [c]: 3 });
    await w.asUser.mutation(api.workQueue.move, { id: b, before_id: a });
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect((await w.starts()).map((s) => s.conversation)).toEqual([b]);
  });

  test("Start now starts a row on a full machine, and only the runner may", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }, { id: "mini", free: 6 * GB }] });
    const id = await w.conv("a");
    await w.start(id);
    const other = await w.t.run((ctx) => ctx.db.insert("users", { name: "Bea" } as any));
    await expect(w.t.withIdentity({ subject: `${other}|session` }).mutation(api.workQueue.startNow, { id })).rejects.toThrow("Not found");
    expect(await w.asUser.mutation(api.workQueue.startNow, { id })).toEqual({ device: "mini" });
    expect(await w.starts()).toEqual([{ conversation: id, device: "mini" }]);
    expect((await w.row(id)).start_queue_key).toBeUndefined();
    await expect(w.asUser.mutation(api.workQueue.startNow, { id })).rejects.toThrow("not waiting");
  });

  test("the web's drag and Start now reach the queue through dispatch", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const [a, b, c] = [await w.conv("a"), await w.conv("b"), await w.conv("c")];
    for (const id of [a, b, c]) await w.start(id);
    await w.asUser.mutation(api.dispatch.dispatch, { action: "moveQueuedStart", args: [c, a] });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [a]: 2, [b]: 3 });
    expect(await w.asUser.mutation(api.dispatch.dispatch, { action: "startQueuedNow", args: [a] })).toEqual({ device: "mac" });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [b]: 2 });
    expect(await w.starts()).toEqual([{ conversation: a, device: "mac" }]);
  });

  test("starts_on names where the next drain starts each row, and the drain does just that", async () => {
    const w = await world({ machines: [{ id: "big", free: 2 * GB }, { id: "mini", free: 2 * GB }, { id: "aws", roots: ["/elsewhere"], free: 100 * GB }] });
    const [r1, r2, r3, r4] = [await w.conv("r1"), await w.conv("r2"), await w.conv("r3"), await w.conv("r4")];
    await w.start(r1);
    await w.start(r2, { targetDeviceId: "mini" });
    await w.start(r3);
    await w.start(r4);
    // aws has room but holds no checkout any row can run in: it names nothing.
    let list = await w.asUser.query(api.workQueue.list, {});
    expect(list.rows.map((r: any) => r.starts_on)).toEqual([null, null, null, null]);
    expect(list.machines.find((m: any) => m.device_id === "aws").room.state).toBe("room");

    await w.setMachine("big", { free: 40 * GB });
    await w.setMachine("mini", { free: 20 * GB });
    list = await w.asUser.query(api.workQueue.list, {});
    const preview = list.rows.map((r: any) => [r.title, r.starts_on?.device_id ?? null]);
    // Top first onto the freest machine; the pinned row onto its pin; each machine then waits its spacing.
    expect(preview).toEqual([["r1", "big"], ["r2", "mini"], ["r3", null], ["r4", null]]);
    expect(list.rows[0].starts_on).toEqual({ device_id: "big", name: "big" });

    await w.drain();
    expect(await w.starts()).toEqual(preview.filter(([, d]) => d).map(([c, d]) => ({ conversation: { r1, r2 }[c as "r1" | "r2"], device: d })));
  });

  test("the chip's rank is the priority's rank now; the order keeps the rank it queued with", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const p1 = await w.priority("pri-1", 1);
    const p2 = await w.priority("pri-2", 2);
    const id = await w.conv("a", { priority_id: p2 });
    await w.start(id);
    await w.asUser.mutation(api.workQueue.move, { id, before_id: null });
    await w.t.run((ctx) => ctx.db.patch(p1, { status: "done" } as any));
    const [row] = (await w.asUser.query(api.workQueue.list, {})).rows;
    expect([row.rank, row.priority.rank]).toEqual([2, 1]);
  });

  test("the conversation page's row says null, not nothing, once the session leaves the queue", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const id = await w.conv("a");
    await w.start(id);
    const meta = () => w.asUser.query(api.conversations.getConversationWithMeta, { conversation_id: id }) as Promise<any>;
    expect(typeof (await meta()).start_queue_key).toBe("number");
    await w.asUser.mutation(api.workQueue.startNow, { id });
    const after = await meta();
    expect("start_queue_key" in after).toBe(true);
    expect(after.start_queue_key).toBeNull();
  });

  test("a row someone else asked for names them; the runner's own rows name nobody", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const bea = await w.t.run((ctx) => ctx.db.insert("users", { name: "Bea Example" } as any));
    const mine = await w.conv("mine", { author_user_id: w.user });
    const theirs = await w.conv("theirs", { author_user_id: bea });
    for (const id of [mine, theirs]) await w.start(id);
    const { rows } = await w.asUser.query(api.workQueue.list, {});
    expect(rows.map((r: any) => [r.title, r.author_name])).toEqual([["mine", null], ["theirs", "Bea Example"]]);
  });
});

describe("cast spawn", () => {
  test("a spawn that queued answers with its place", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const res = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "do the thing", agent_type: "claude_code", project_path: "/repo", git_root: "/repo" });
    expect(res.start_queue_place).toBe(1);
    const second = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "and this", agent_type: "claude_code", project_path: "/repo", git_root: "/repo" });
    expect(second.start_queue_place).toBe(2);
    expect(await w.starts()).toEqual([]);
    const list = await w.t.query(api.workQueue.list, { api_token: TOKEN });
    expect(list.rows.map((r: any) => r.place)).toEqual([1, 2]);
  });
});

describe("a start asked for a row still in the queue", () => {
  test("a reconfigure (model, effort, folder) starts nothing, updates the stored start, and the drain starts with it", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { model: "sonnet" });
    const before = await w.row(a);
    await w.asUser.mutation(api.conversations.reconfigureSession, { conversation_id: a, model: "opus", effort: "high", project_path: "/repo/sub", git_root: "/repo" });
    expect(await w.starts()).toEqual([]);
    const after = await w.row(a);
    expect(after.start_queue_key).toBe(before.start_queue_key);
    expect(after.start_queue.start).toMatchObject({ model: "opus", effort: "high", projectPath: "/repo/sub" });
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect(await w.startArgs()).toEqual([expect.objectContaining({ conversation_id: a, model: "opus", effort: "high", project_path: "/repo/sub" })]);
  });

  test("a project switch starts nothing and the drain starts in the new folder", async () => {
    const w = await world({ machines: [{ id: "mac", roots: ["/repo", "/other"], free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a);
    await w.asUser.mutation(api.conversations.switchSessionProject, { conversation_id: a, project_path: "/other" });
    await w.asUser.mutation(api.dispatch.dispatch, { action: "switchProject", args: [a, "/other/app"] });
    expect(await w.starts()).toEqual([]);
    expect((await w.row(a)).start_queue.start).toMatchObject({ projectPath: "/other/app", gitRoot: "/other/app" });
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect(await w.startArgs()).toEqual([expect.objectContaining({ conversation_id: a, project_path: "/other/app" })]);
  });

  test("a queued row parked on a cloud host leaves the queue", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a);
    const { parkOnCloudHost } = await import("./cloudPlacement");
    await w.t.run(async (ctx) => { await parkOnCloudHost(ctx as any, w.user, await ctx.db.get(a), "mac", {}); });
    expect((await w.row(a)).start_queue_key).toBeUndefined();
  });
});

describe("rank follows the priority until a drag", () => {
  test("a milestone's Start is linked before the start queues, so the rank is there when it does", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    await w.priority("pri-1", 1, `user:${w.user}`);
    await w.priority("pri-2", 2, `user:${w.user}`);
    const id = await w.asUser.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/repo", git_root: "/repo", priority: "pri-2" }] });
    const r = await w.row(id as Id<"conversations">);
    expect(r.priority_id).toBeDefined();
    expect(r.start_queue.rank).toBe(2);
  });

  test("a priority linked after the row queued re-ranks it; a dragged row keeps its place", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const p1 = await w.priority("pri-1", 1, `user:${w.user}`);
    const [a, b, c] = [await w.conv("a"), await w.conv("b"), await w.conv("c")];
    for (const id of [a, b, c]) await w.start(id);
    // c is linked to the top priority: it jumps the no-priority rows.
    await w.t.run(async (ctx) => { await linkSession(ctx, (await ctx.db.get(c))!, p1, undefined); });
    expect((await w.row(c)).start_queue.rank).toBe(1);
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [a]: 2, [b]: 3 });
    // b is dragged to the end, then linked: it stays where the person put it.
    await w.asUser.mutation(api.workQueue.move, { id: b, before_id: null });
    expect((await w.row(b)).start_queue.moved).toBe(true);
    await w.t.run(async (ctx) => { await linkSession(ctx, (await ctx.db.get(b))!, p1, undefined); });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [a]: 2, [b]: 3 });
  });
});

describe("follow-ups", () => {
  test("a fleet worker that waited past the start window keeps its slot after its queued start", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const parent = await w.conv("parent");
    const old = Date.now() - 20 * 60_000;
    const worker = await w.conv("worker", { parent_conversation_id: parent, is_subagent: true, subagent_slot: "running", subagent_slot_at: old, subagent_caps: { per_session: 0, per_machine: 0 } });
    await w.start(worker);
    await w.setMachine("mac", { free: 30 * GB });
    await w.drain();
    expect((await w.row(worker)).subagent_slot_at).toBeGreaterThan(old + 10 * 60_000);
    await w.t.run((ctx) => drainFleet(ctx, w.user));
    expect((await w.row(worker)).subagent_slot).toBe("running");
  });

  test("a machine whose reports stopped cannot hold a row back", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    await w.setMachine("mac", { free: 2 * GB, at: Date.now() - 10 * 60_000 });
    const a = await w.conv("a");
    expect(await w.start(a)).not.toBeNull();
  });

  test("fifteen drags into one gap keep a distinct, ordered place for every row", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const first = await w.conv("first");
    const last = await w.conv("last");
    await w.start(first);
    await w.start(last);
    const dragged: Id<"conversations">[] = [];
    for (let i = 0; i < 15; i++) {
      const id = await w.conv(`d${i}`);
      await w.start(id);
      await w.asUser.mutation(api.workQueue.move, { id, before_id: last });
      dragged.push(id);
    }
    const places = await w.asUser.query(api.workQueue.places, {});
    const order = Object.entries(places).sort((x, y) => x[1] - y[1]).map(([id]) => id);
    expect(order).toEqual([first, ...dragged, last].map(String));
    const keys = await w.t.run(async (ctx) => Promise.all(order.map(async (id) => (await ctx.db.get(id as Id<"conversations">))!.start_queue_key!)));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("Start now on a killed row clears it and starts nothing", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a);
    await w.t.run(async (ctx) => { await ctx.db.patch(a, { inbox_killed_at: Date.now() }); });
    expect(await w.asUser.mutation(api.workQueue.startNow, { id: a })).toMatchObject({ device: null, error: expect.stringContaining("killed") });
    expect((await w.row(a)).start_queue_key).toBeUndefined();
    expect(await w.starts()).toEqual([]);
  });

  test("a row that throws in the drain leaves the queue with its error, and the rest still drain through the report", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const bad = await w.conv("bad");
    const good = await w.conv("good");
    await w.start(bad);
    await w.start(good);
    // A stored start whose path is not a string throws inside the drain's placement.
    await w.t.run(async (ctx) => {
      const r = await ctx.db.get(bad);
      await ctx.db.patch(bad, { start_queue: { ...r!.start_queue!, start: { projectPath: 5, gitRoot: 5 } } });
      const m = await ctx.db.query("machine_resources").first();
      await ctx.db.patch(m!._id, { received_at: Date.now() - 120_000, snapshot: snapshot("mac", Date.now() - 120_000, { id: "mac" }) as any });
    });
    const res = await w.t.mutation(api.machineResources.report, { api_token: TOKEN, snapshot: snapshot("mac", Date.now(), { id: "mac", free: 30 * GB }) });
    expect(res.accepted).toBe(true);
    const stored = await w.t.run(async (ctx) => (await ctx.db.query("machine_resources").first())!.snapshot.sample.memoryAvailable);
    expect(stored).toBe(30 * GB);
    const r = await w.row(bad);
    expect(r.start_queue_key).toBeUndefined();
    expect(r.session_error).toBeTruthy();
    expect(await w.starts()).toEqual([{ conversation: good, device: "mac" }]);
  });

  test("a bad row already in the queue never makes a new create throw", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const bad = await w.conv("bad");
    await w.start(bad);
    await w.t.run(async (ctx) => {
      const r = await ctx.db.get(bad);
      await ctx.db.patch(bad, { start_queue: { ...r!.start_queue!, start: { projectPath: 5, gitRoot: 5 } } });
    });
    const fresh = await w.conv("fresh");
    await w.setMachine("mac", { free: 30 * GB });
    expect(await w.start(fresh)).not.toBeNull();
    expect((await w.row(bad)).session_error).toBeTruthy();
  });
});

describe("a reconfigure keeps the pin", () => {
  test("a row pinned to one machine still starts there after a model change", async () => {
    const w = await world({ machines: [{ id: "macA", free: 2 * GB }, { id: "macB", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { targetDeviceId: "macA" });
    await w.asUser.mutation(api.conversations.reconfigureSession, { conversation_id: a, model: "opus" });
    const r = await w.row(a);
    expect(r.start_queue.device).toBe("macA");
    expect(r.start_queue.start.targetDeviceId).toBe("macA");
    await w.setMachine("macB", { free: 40 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([]);
    await w.setMachine("macA", { free: 30 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: a, device: "macA" }]);
    expect((await w.startArgs())[0].model).toBe("opus");
  });

  test("a real device in a reconfigure re-pins", async () => {
    const w = await world({ machines: [{ id: "macA", free: 2 * GB }, { id: "macB", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { targetDeviceId: "macA" });
    await w.asUser.mutation(api.conversations.reconfigureSession, { conversation_id: a, target_device_id: "macB" });
    expect((await w.row(a)).start_queue.device).toBe("macB");
  });
});

describe("moving a queued row starts it there, never resumes it", () => {
  const commands = (w: any, name: string) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === name));
  async function queuedWithMessage(machines: MachineSpec[]) {
    const w = await world({ machines });
    const a = await w.conv("a");
    await w.start(a);
    await w.t.run(async (ctx) => enqueuePendingMessage(ctx, await ctx.db.get(a), w.user, { content: "brief" }));
    return { w, a };
  }
  async function expectStartedOn(w: any, a: Id<"conversations">, device: string) {
    expect(await w.starts()).toEqual([{ conversation: a, device }]);
    expect(await commands(w, "resume_session")).toEqual([]);
    expect(await commands(w, "move_to_device")).toEqual([]);
    const r = await w.row(a);
    expect(r.start_queue_key).toBeUndefined();
    expect(r.start_queue).toBeUndefined();
    const deliverable = await w.t.run(async (ctx: any) => {
      const conv = await ctx.db.get(a);
      return (await ctx.db.query("pending_messages").collect()).filter((m: any) => canDaemonSeePendingMessage(m, conv, w.user, device)).map((m: any) => m.content);
    });
    expect(deliverable).toEqual(["brief"]);
    const stamped = await w.t.run(async (ctx: any) => (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === device).queue_started_at);
    expect(stamped).toBeGreaterThan(0);
  }

  test("Run here (reassignToDevice) on a full machine", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }]);
    const res = await w.asUser.mutation(api.devices.reassignToDevice, { conversation_id: a, device_id: "mini", request_id: "req-1" });
    expect(res.device_id).toBe("mini");
    await expectStartedOn(w, a, "mini");
    // The move's request id rides the start: a replay answers from it and moves nothing again.
    await w.asUser.mutation(api.devices.reassignToDevice, { conversation_id: a, device_id: "mini", request_id: "req-1" });
    expect(await w.starts()).toHaveLength(1);
    expect(await commands(w, "resume_session")).toEqual([]);
  });

  test("the web's Run here through sessionMigrations.runHere", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }]);
    await w.asUser.mutation(api.sessionMigrations.runHere, { conversation_id: a, device_id: "mini" });
    await expectStartedOn(w, a, "mini");
  });

  test("a reparent (cast pull)", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }]);
    await w.asUser.mutation(api.devices.reparentSessionToDevice, { session_id: a, device_id: "mini" });
    await expectStartedOn(w, a, "mini");
  });

  test("move to a remote box (moveToRemote)", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "box", free: 2 * GB }]);
    await w.t.run(async (ctx) => {
      const box = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "box")!;
      await ctx.db.patch(box._id, { is_remote: true });
    });
    const res = await w.asUser.mutation(api.devices.moveToRemote, { conversation_id: a, to_device_id: "box" });
    expect(res).toMatchObject({ source: null, dest: "box" });
    await expectStartedOn(w, a, "box");
  });

  test("cast remote move (moveSessionToDevice) starts in the folder it names", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "box", roots: ["/home/u/repo"], free: 2 * GB }]);
    await w.t.mutation(api.devices.moveSessionToDevice, { api_token: TOKEN, conversation_id: a, owner_device_id: "box", project_path: "/home/u/repo" });
    await expectStartedOn(w, a, "box");
    expect((await w.startArgs())[0].project_path).toBe("/home/u/repo");
  });
});

describe("a restart, repair or resume of a queued row starts it and never resumes it", () => {
  const cmds = (w: any, name: string) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === name));
  async function queued(machines: MachineSpec[] = [{ id: "mac", free: 2 * GB }, { id: "mini", free: 6 * GB }], pin?: string) {
    const w = await world({ machines });
    const a = await w.conv("a");
    await w.start(a, pin ? { targetDeviceId: pin } : {});
    return { w, a };
  }
  async function expectOneStart(w: any, a: Id<"conversations">, device: string) {
    expect(await w.starts()).toEqual([{ conversation: a, device }]);
    expect(await cmds(w, "resume_session")).toEqual([]);
    expect(await cmds(w, "kill_session")).toEqual([]);
    const r = await w.row(a);
    expect(r.start_queue_key).toBeUndefined();
    expect(r.start_queue).toBeUndefined();
  }

  test("the header's Restart (restartSession) starts it on the freest able machine", async () => {
    const { w, a } = await queued();
    await w.asUser.mutation(api.conversations.restartSession, { conversation_id: a, request_id: "r-1" });
    await expectOneStart(w, a, "mini");
    // A replayed click starts nothing more.
    await w.asUser.mutation(api.conversations.restartSession, { conversation_id: a, request_id: "r-1" });
    expect(await w.starts()).toHaveLength(1);
  });

  test("Repair (repairSession) on a pinned row starts it on its pin", async () => {
    const { w, a } = await queued(undefined, "mac");
    await w.asUser.mutation(api.conversations.repairSession, { conversation_id: a });
    await expectOneStart(w, a, "mac");
  });

  test("cast restart (cliRestartSession)", async () => {
    const { w, a } = await queued();
    await w.t.mutation(api.conversations.cliRestartSession, { session: String(a), api_token: TOKEN });
    await expectOneStart(w, a, "mini");
  });

  test("cast resume --tmux (cliResumeSession)", async () => {
    const { w, a } = await queued();
    await w.t.mutation(api.conversations.cliResumeSession, { session: String(a), api_token: TOKEN });
    await expectOneStart(w, a, "mini");
  });

  test("a foreground cast resume is refused and starts nothing", async () => {
    const { w, a } = await queued();
    expect(await w.t.query(api.devices.getConversationOwner, { api_token: TOKEN, conversation_id: a })).toMatchObject({ start_queued: true });
    await expect(w.t.mutation(api.devices.moveSessionToDevice, { api_token: TOKEN, conversation_id: a, owner_device_id: "mac", project_path: "/repo", resume: false }))
      .rejects.toThrow("waiting in the work queue");
    expect(await w.starts()).toEqual([]);
    expect(await cmds(w, "resume_session")).toEqual([]);
    expect((await w.row(a)).start_queue_key).toBeDefined();
  });

  test("a project switch on a queued row writes no kill", async () => {
    const { w, a } = await queued([{ id: "mac", roots: ["/repo", "/other"], free: 2 * GB }]);
    await w.asUser.mutation(api.conversations.switchSessionProject, { conversation_id: a, project_path: "/other" });
    await w.asUser.mutation(api.dispatch.dispatch, { action: "switchProject", args: [a, "/other/app"] });
    expect(await cmds(w, "kill_session")).toEqual([]);
    expect((await w.row(a)).start_queue_key).toBeDefined();
  });
});

describe("a folder move of a queued row", () => {
  test("starts it once, in the new folder, on the machine that holds it", async () => {
    const w = await world({ machines: [{ id: "mac", roots: ["/repo"], free: 2 * GB }, { id: "mini", roots: ["/other"], free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a);
    const { performFolderMove } = await import("./lib/folderMove");
    await w.t.run(async (ctx) => { await performFolderMove(ctx as any, (await ctx.db.get(a))!, { dir: "/other/app", git_root: "/other" }, null, w.user); });
    expect(await w.starts()).toEqual([{ conversation: a, device: "mini" }]);
    expect((await w.startArgs())[0].project_path).toBe("/other/app");
    const cmds = await w.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).map((c: any) => c.command));
    expect(cmds).toEqual(["start_session"]);
    expect((await w.row(a)).start_queue_key).toBeUndefined();
  });

  test("a restart without a new folder keeps the stored one (an isolated start's own path)", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { projectPath: "/repo/.codecast/worktrees/w1", isolated: true });
    await w.asUser.mutation(api.conversations.restartSession, { conversation_id: a });
    expect((await w.startArgs())[0].project_path).toBe("/repo/.codecast/worktrees/w1");
  });
});
