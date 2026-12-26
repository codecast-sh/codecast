// The work queue end to end (workQueue.ts): a brand-new session's start waits
// for a machine with room when the work_queue feature is on, drains in rank
// order onto the machine with the most free memory, holds its messages while
// it waits, and changes nothing with the feature off.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { canDaemonSeePendingMessage, enqueuePendingMessage } from "./pendingMessages";
import { drainFleet } from "./subagentFleet";
import { applyHideTransition } from "./cleanup";
import { QUEUE_START_SPACING_MS } from "@codecast/shared/contracts";
import { linkSession } from "./lib/priorityLinkWrite";
import type { Id } from "./_generated/dataModel";
import { GB, TOKEN, snapshot, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);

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
  test("a person who turned the queue off in Settings starts at once on a team that has it on, and what was waiting starts", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const left = await w.conv("left");
    expect(await w.start(left)).toBeNull();
    await w.t.run(async (ctx) => { await ctx.db.insert("client_state", { user_id: w.user, ui: { work_queue: false } } as any); });
    await w.drain();
    const id = await w.conv("first");
    expect(await w.start(id)).not.toBeNull();
    expect((await w.starts()).map((s) => s.conversation)).toEqual([left, id]);
    expect((await w.row(id)).start_queue_key).toBeUndefined();
    expect((await w.asUser.query(api.workQueue.list, {})).on).toBe(false);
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

  test("a 16 GB Mac under elevated pressure holds a start back like any other machine", async () => {
    const w = await world({ machines: [{ id: "mac", total: 16 * GB, free: 3 * GB, estimate: true, pressure: "elevated" }] });
    const a = await w.conv("a");
    expect(await w.start(a)).toBeNull();
    expect(await w.starts()).toEqual([]);
    await w.setMachine("mac", { total: 16 * GB, free: 3 * GB, estimate: true, pressure: "normal" });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: a, device: "mac" }]);
  });

  test("work sent by name to a full reserved machine waits for it; unnamed work never lands there", async () => {
    const w = await world({ machines: [{ id: "server", total: 16 * GB, free: GB, reserved: "home server" }, { id: "laptop" }] });
    const named = await w.conv("named");
    const unnamed = await w.conv("unnamed");
    expect(await w.start(named, { targetDeviceId: "server" })).toBeNull();
    expect(await w.start(unnamed)).not.toBeNull();
    expect(await w.starts()).toEqual([{ conversation: unnamed, device: "laptop" }]);
    await w.setMachine("server", { total: 16 * GB, free: 8 * GB });
    await w.drain();
    expect((await w.starts())[1]).toEqual({ conversation: named, device: "server" });
  });

  test("work sent by name to a reserved 16 GB Mac at elevated pressure starts; critical pressure holds it", async () => {
    const w = await world({ machines: [{ id: "server", total: 16 * GB, free: 3 * GB, estimate: true, pressure: "critical", reserved: "home server" }] });
    const a = await w.conv("a");
    expect(await w.start(a, { targetDeviceId: "server" })).toBeNull();
    await w.setMachine("server", { total: 16 * GB, free: 3 * GB, estimate: true, pressure: "elevated" });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: a, device: "server" }]);
  });

  test("a 24 GB Mac with an estimated 10 GB free and normal pressure starts it, where a fixed 16 GB floor held it forever", async () => {
    const w = await world({ machines: [{ id: "mac", total: 24 * GB, free: 10.4 * GB, estimate: true }] });
    const a = await w.conv("a");
    expect(await w.start(a)).not.toBeNull();
    expect((await w.row(a)).start_queue_key).toBeUndefined();
  });

  test("a start that is not queueable (a restart, a move) never waits", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    expect(await w.start(a, { queueable: false })).not.toBeNull();
    expect((await w.row(a)).start_queue_key).toBeUndefined();
  });
});

describe("the drain", () => {
  test("skips a row under a migration fence, and starts it once the fence lifts", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("fenced");
    expect(await w.start(a)).toBeNull();
    await w.t.run(async (ctx) => {
      const migration_id = await ctx.db.insert("session_migrations", {
        user_id: w.user, batch_id: "mg-1", conversation_id: a, direction: "to_cloud", to_device_id: "box", executor_device_id: "mac",
        status: "queued", position: 0, attempt: 0, created_at: w.now, updated_at: w.now,
      } as any);
      await ctx.db.patch(a, { migration: { batch_id: "mg-1", migration_id, to_device_id: "box", started_at: w.now } });
    });
    await w.setMachine("mac", { free: 40 * GB });
    expect((await w.asUser.query(api.workQueue.list, {})).rows[0].starts_on).toBeNull();
    await w.drain();
    expect(await w.starts()).toEqual([]);
    await w.t.run((ctx) => ctx.db.patch(a, { migration: undefined }));
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: a, device: "mac" }]);
  });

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
    expect(list.rows[0].priority).toEqual({ id: "pri-1", title: "pri-1", rank: 1, own: false });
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
    expect(row.priority).toEqual({ id: "pri-2", title: "pri-2", rank: 2, own: false });
  });

  test("the session that runs a priority is marked its own on its row; a worker under it is not", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const p = await w.priority("pri-1", 1);
    const runs = await w.conv("runs", { priority_id: p });
    await w.t.run((ctx) => ctx.db.patch(p, { session_id: runs } as any));
    const worker = await w.conv("worker", { priority_id: p });
    for (const id of [runs, worker]) await w.start(id);
    const rows = (await w.asUser.query(api.workQueue.list, {})).rows;
    expect(rows.find((r: any) => r.id === String(runs)).priority.own).toBe(true);
    expect(rows.find((r: any) => r.id === String(worker)).priority.own).toBe(false);
  });

  test("a worker under a teammate's session ranks by their priority but shows no chip the viewer may not read", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const parent = await w.t.run(async (ctx) => {
      const bea = await ctx.db.insert("users", { name: "Bea" } as any);
      const theirs = await ctx.db.insert("priorities", {
        user_id: bea, workspace: `user:${bea}`, short_id: "pri-bea", title: "Bea's secret", summary: "", status: "active", ai_rank: 1,
        steps: [], first_seen_at: w.now, last_active_at: w.now, pass_at: w.now,
      } as any);
      return ctx.db.insert("conversations", {
        user_id: bea, agent_type: "claude_code", session_id: "s-bea", title: "bea", started_at: w.now, updated_at: w.now, message_count: 0, status: "active", is_private: true, priority_id: theirs,
      } as any);
    });
    const worker = await w.conv("worker", { parent_conversation_id: parent, is_subagent: true });
    await w.start(worker);
    const row = (await w.asUser.query(api.workQueue.list, {})).rows.find((r: any) => r.id === String(worker));
    expect(row.rank).toBe(1);
    expect(row.priority).toBeNull();
  });

  test("a teammate's priority chip is numbered as the viewer sees their list, never counting the ones hidden from them", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const parent = await w.t.run(async (ctx) => {
      const bea = await ctx.db.insert("users", { name: "Bea" } as any);
      await ctx.db.insert("team_memberships", { user_id: bea, team_id: w.team, role: "member", joined_at: 1 } as any);
      const priority = (short_id: string, ai_rank: number) => ctx.db.insert("priorities", {
        user_id: bea, workspace: `team:${w.team}`, short_id, title: short_id, summary: "", status: "active", ai_rank, steps: [], first_seen_at: w.now, last_active_at: w.now, pass_at: w.now,
      } as any);
      await priority("pri-hidden", 1);
      const shared = await priority("pri-shared", 2);
      return ctx.db.insert("conversations", {
        user_id: bea, team_id: w.team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: "s-bea", title: "bea",
        started_at: w.now, updated_at: w.now, message_count: 1, status: "active", priority_id: shared,
      } as any);
    });
    const worker = await w.conv("worker", { parent_conversation_id: parent, is_subagent: true });
    await w.start(worker);
    const row = (await w.asUser.query(api.workQueue.list, {})).rows.find((r: any) => r.id === String(worker));
    expect(row.rank).toBe(2);
    expect(row.priority).toMatchObject({ id: "pri-shared", rank: 1 });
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

  test("a saved default machine is not a pin: the spawn starts on another machine with room, while an explicit --device waits", async () => {
    const w = await world({ machines: [{ id: "jb-m5-max", free: 2 * GB }, { id: "mini", free: 40 * GB }] });
    await w.t.run((ctx) => ctx.db.insert("client_state", { user_id: w.user, ui: { default_device: "jb-m5-max" } } as any));
    const spawn = (extra: Record<string, unknown> = {}) => w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "go", agent_type: "claude_code", project_path: "/repo", git_root: "/repo", ...extra });
    const byDefault = await spawn();
    expect(byDefault.start_queue_place ?? null).toBeNull();
    expect(await w.starts()).toEqual([{ conversation: byDefault.conversation_id, device: "mini" }]);
    // mini is now spaced; the explicit pick waits for jb-m5-max, pinned there.
    const picked = await spawn({ device: "jb-m5-max" });
    expect(picked.start_queue_place).toBe(1);
    expect((await w.row(picked.conversation_id)).start_queue.device).toBe("jb-m5-max");
    expect(await w.starts()).toHaveLength(1);
  });

  test("a spawn from inside a worktree keeps its saved default as a pin: the worktree exists only there", async () => {
    const repo = "/Users/jason/code/codecast";
    const w = await world({ machines: [{ id: "jb-m5-max", free: 2 * GB, roots: [repo] }, { id: "mini", free: 40 * GB, roots: [repo] }] });
    await w.t.run((ctx) => ctx.db.insert("client_state", { user_id: w.user, ui: { default_device: "jb-m5-max" } } as any));
    const spawn = (path: string) => w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "go", agent_type: "claude_code", project_path: path, git_root: path });
    const inWorktree = await spawn(`${repo}/.codecast/worktrees/x`);
    expect(inWorktree.start_queue_place).toBe(1);
    expect((await w.row(inWorktree.conversation_id)).start_queue.device).toBe("jb-m5-max");
    expect(await w.starts()).toEqual([]);
    const fromRoot = await spawn(repo);
    expect(fromRoot.start_queue_place ?? null).toBeNull();
    expect(await w.starts()).toEqual([{ conversation: fromRoot.conversation_id, device: "mini" }]);
  });

  test("a default-device spawn that waits is pinned nowhere, and Start now sends it to the freest eligible machine", async () => {
    const w = await world({ machines: [{ id: "jb-m5-max", free: 2 * GB }, { id: "mini", free: 6 * GB }] });
    await w.t.run((ctx) => ctx.db.insert("client_state", { user_id: w.user, ui: { default_device: "jb-m5-max" } } as any));
    const res = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "go", agent_type: "claude_code", project_path: "/repo", git_root: "/repo" });
    expect(res.start_queue_place).toBe(1);
    expect((await w.row(res.conversation_id)).start_queue.device).toBeNull();
    expect((await w.t.mutation(api.workQueue.startNow, { api_token: TOKEN, id: res.conversation_id })).device).toBe("mini");
    expect(await w.starts()).toEqual([{ conversation: res.conversation_id, device: "mini" }]);
  });

  test("a workflow station's hand starts at once on a full machine, while a plain spawn there waits", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const spawn = (extra: Record<string, unknown> = {}) => w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "go", agent_type: "claude_code", project_path: "/repo", git_root: "/repo", device: "mac", ...extra });
    const station = await spawn({ workflow_station: true });
    expect(station.start_queue_place ?? null).toBeNull();
    expect((await w.row(station.conversation_id)).start_queue_key).toBeUndefined();
    expect(await w.starts()).toEqual([{ conversation: station.conversation_id, device: "mac" }]);
    const plain = await spawn();
    expect(plain.start_queue_place).toBe(1);
    expect(await w.starts()).toHaveLength(1);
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

describe("a queued row that lands on a cloud host", () => {
  test("a machine the queue chose is only a default; the row's own pin, or a machine picked while it waits, is named", async () => {
    const parked = async (extra: Record<string, unknown>, pick?: string) => {
      const w = await world({ machines: [{ id: "mac", free: 2 * GB }, { id: "host", free: 2 * GB }] });
      const a = await w.conv("a");
      await w.start(a, { targetDeviceId: "mac", callerUserId: w.user, ...extra });
      await w.t.run(async (ctx) => {
        const host = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "host")!;
        await ctx.db.patch(host._id, { platform: "linux", is_remote: true, local_project_roots: ["/home/ubuntu/work/app"], cloud_host: { managed_by: "mac", instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: w.now } } as any);
        const { startQueued, startQueuedOn } = await import("./lib/startQueue");
        if (pick) await startQueuedOn(ctx as any, a, pick);
        else await startQueued(ctx as any, (await ctx.db.get(a)) as any, "host", [], w.now);
      });
      return await w.row(a);
    };
    const queueChose = await parked({ targetIsDefault: true });
    expect(queueChose).toMatchObject({ owner_device_id: "host", cloud_placement: "pending", cloud_machine_default: true });
    expect((await parked({})).cloud_machine_default).toBeUndefined();
    const picked = await parked({ targetIsDefault: true }, "host");
    expect(picked).toMatchObject({ owner_device_id: "host", cloud_placement: "pending" });
    expect(picked.cloud_machine_default).toBeUndefined();
  });
});

describe("a web composer create", () => {
  test("a machine picked in the composer pins the row; the picker's untouched default does not", async () => {
    const w = await world({ machines: [{ id: "a", free: 2 * GB }, { id: "b", free: 40 * GB }] });
    const create = (extra: Record<string, unknown>) => w.asUser.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/repo", git_root: "/repo", target_device_id: "a", ...extra }] }) as Promise<Id<"conversations">>;
    const picked = await create({ target_picked: true });
    expect((await w.row(picked)).start_queue.device).toBe("a");
    expect(await w.starts()).toEqual([]);
    const unpicked = await create({ target_picked: false });
    expect(await w.starts()).toEqual([{ conversation: unpicked, device: "b" }]);
    // An open tab on the older client sends no target_picked: its machine stays a pin, as before.
    const older = await create({});
    expect((await w.row(older)).start_queue.device).toBe("a");
  });

  // Triggers do not wait in the queue: a run stamped complete while its session waits ran nothing.
  test("a project trigger's first run starts at once on a full machine, while a composer create there waits", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const project = await w.t.run((ctx) => ctx.db.insert("projects", { user_id: w.user, workspace: `user:${w.user}`, title: "Sources", status: "active", project_path: "/repo", created_at: w.now, updated_at: w.now } as any));
    const task = await w.t.run((ctx) => ctx.db.insert("agent_tasks", { user_id: w.user, title: "New lines", prompt: "read them", schedule_type: "event", status: "scheduled", run_count: 0, run_at: Date.now() - 1, project_id: project, event_filter: { event_type: "chat_message" }, created_at: w.now, updated_at: w.now } as any));
    const run = await w.t.mutation(internal.projectSources.fireProjectTrigger, { task_id: task });
    expect(run).toBeTruthy();
    expect((await w.row(run!)).start_queue_key).toBeUndefined();
    expect(await w.starts()).toEqual([{ conversation: String(run), device: "mac" }]);
    const composed = await w.asUser.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/repo", git_root: "/repo" }] }) as Id<"conversations">;
    expect((await w.row(composed)).start_queue_key).toBeDefined();
    expect(await w.starts()).toHaveLength(1);
  });
});

describe("rank follows the priority until a drag", () => {
  test("a milestone's Start is linked before the start queues, so the rank is there when it does", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    await w.priority("pri-1", 1, `user:${w.user}`);
    await w.priority("pri-2", 2, `user:${w.user}`);
    // As the web composer sends it: the picker's machine, untouched.
    const id = await w.asUser.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/repo", git_root: "/repo", priority: "pri-2", target_device_id: "mac", target_picked: false }] });
    const r = await w.row(id as Id<"conversations">);
    expect(r.priority_id).toBeDefined();
    expect(r.start_queue.rank).toBe(2);
    expect(r.start_queue.device).toBeNull();
  });

  test("a priority linked after the row queued re-ranks it; a dragged row keeps its place", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const p1 = await w.priority("pri-1", 1, `user:${w.user}`);
    const [a, b, c] = [await w.conv("a"), await w.conv("b"), await w.conv("c")];
    for (const id of [a, b, c]) await w.start(id);
    // c is linked to the top priority: it jumps the no-priority rows.
    await w.t.run(async (ctx) => { await linkSession(ctx, (await ctx.db.get(c))!, p1); });
    expect((await w.row(c)).start_queue.rank).toBe(1);
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [a]: 2, [b]: 3 });
    // b is dragged to the end, then linked: it stays where the person put it.
    await w.asUser.mutation(api.workQueue.move, { id: b, before_id: null });
    expect((await w.row(b)).start_queue.moved).toBe(true);
    await w.t.run(async (ctx) => { await linkSession(ctx, (await ctx.db.get(b))!, p1); });
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [c]: 1, [a]: 2, [b]: 3 });
  });

  // A session filed onto another workspace's priority (priority_across) ranks
  // by that list, which its own workspace's queue still orders it by.
  test("a session following a parent filed across onto a team priority takes that priority's team rank", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    await w.priority("own-1", 1, `user:${w.user}`);
    await w.priority("t-1", 1);
    await w.priority("t-2", 2);
    const t3 = await w.priority("t-3", 3);
    const [a, b] = [await w.conv("a"), await w.conv("b")];
    for (const id of [a, b]) expect(await w.start(id)).toBeNull();
    expect(await w.t.run(async (ctx) => linkSession(ctx, (await ctx.db.get(b))!, t3, "link", { follows: true }))).toBe(true);
    const row = await w.row(b);
    expect(row.priority_across).toBe(true);
    expect(row.start_queue.rank).toBe(3);
    expect(await w.asUser.query(api.workQueue.places, {})).toEqual({ [b]: 1, [a]: 2 });
  });

  test("a worker with no priority of its own under a parent filed across takes the parent's rank when it queues", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    await w.priority("t-1", 1);
    const t2 = await w.priority("t-2", 2);
    const parent = await w.conv("parent", { priority_id: t2, priority_across: true });
    const worker = await w.conv("worker", { parent_conversation_id: parent, is_subagent: true });
    expect(await w.start(worker)).toBeNull();
    expect((await w.row(worker)).start_queue.rank).toBe(2);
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
