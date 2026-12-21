import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import { killConversation } from "./conversations";
import { performSetThreadState } from "./lib/threadStateWrite";
import { applyMergeBackReport, drainFleet, fleetSlotOf, queueStatus, rejudgeForeignLimits, runningSlotOf } from "./subagentFleet";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "./inboxFilters";
import { hashToken } from "./apiTokens";

const OWNER = "fleet-owner";
const PARENT = {
  _id: "parent-conversation", user_id: OWNER, session_id: "parent-uuid", short_id: "parent0",
  git_root: "/repo", project_path: "/repo", owner_device_id: "mac", status: "active", message_count: 3,
};

function world() {
  const db = makeFakeDb({ users: [{ _id: OWNER }], conversations: [PARENT] });
  const ctx = { db, scheduler: { runAfter: async () => null }, auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) } };
  const spawn = (prompt: string, extra: Record<string, unknown> = {}) =>
    (createSessionFromCli as any)._handler(ctx, {
      prompt,
      agent_type: "claude_code",
      project_path: "/repo",
      git_root: "/repo",
      isolated: true,
      parent_session: PARENT.session_id,
      spawner_session: PARENT.session_id,
      subagent_caps: { per_session: 2 },
      spawn_device_id: "mac",
      merge_back: true,
      ...extra,
    });
  const commands = (name: string) => db._inserted.filter((e: any) => e.table === "daemon_commands" && e.doc.command === name).map((e: any) => e.doc);
  const pendingFor = (id: string) => db._inserted.filter((e: any) => e.table === "pending_messages" && String(e.doc.conversation_id) === id).map((e: any) => e.doc);
  // What the daemon stamps once it has made the worktree and started the worker.
  const started = (id: string, n: number) => db.patch(id, { worktree_path: `/repo/.codecast/worktrees/w${n}`, owner_device_id: "mac" });
  const slot = async (id: string) => fleetSlotOf(ctx, await db.get(id));
  // Age a running worker's slot: its start window opened at `at`.
  const slotSince = async (id: string, at: number) => db.patch((await runningSlotOf(ctx, id as any))._id, { at });
  return { db, ctx, spawn, commands, pendingFor, started, slot, slotSince };
}

describe("the fleet cap", () => {
  test("a workflow station's hand under its run starts at once, even with the machine full: its run paces it", async () => {
    const w = world();
    for (let i = 0; i < 24; i++) await w.spawn(`worker ${i}`, { subagent_caps: { per_session: 50, per_machine: 24 } });
    const full = await w.spawn("one more worker", { subagent_caps: { per_session: 50, per_machine: 24 } });
    expect(full.queued).toBe(true);
    // The runner's spawn: nested under the run's session, on this machine, no fleet limits declared.
    const hand = await w.spawn("Prove line", { subagent_caps: undefined, spawn_device_id: undefined, device: undefined, merge_back: undefined });
    expect(hand.queued).toBeUndefined();
    expect(await w.slot(hand.conversation_id)).toBeNull();
    expect(w.pendingFor(hand.conversation_id).map((m: any) => m.content)).toEqual(["Prove line"]);
  });

  test("a spawn past the session's limit queues without starting, and starts when a worker ends done", async () => {
    const w = world();
    const a = await w.spawn("task a");
    const b = await w.spawn("task b");
    const c = await w.spawn("task c");
    expect([a.queued, b.queued, c.queued]).toEqual([undefined, undefined, true]);
    expect(w.commands("start_session")).toHaveLength(2);
    // The queued worker's prompt waits with it: a pending message would bring it up early.
    expect(w.pendingFor(c.conversation_id)).toHaveLength(0);
    const queuedRow = await w.db.get(c.conversation_id);
    expect(await w.slot(c.conversation_id)).toBe("queued");
    expect(queuedRow.subagent_caps).toEqual({ per_session: 2, per_machine: 0 });

    await w.started(a.conversation_id, 1);
    await performSetThreadState(w.ctx as any, await w.db.get(a.conversation_id), "finished the task", "done");

    expect(await w.slot(a.conversation_id)).toBeNull();
    expect(await w.slot(c.conversation_id)).toBe("running");
    expect(w.commands("start_session")).toHaveLength(3);
    expect(w.pendingFor(c.conversation_id).map((m: any) => m.content)).toEqual(["task c"]);
  });

  test("a done worker's worktree is merged back on its own machine; a blocked one keeps it and tells the parent", async () => {
    const w = world();
    const a = await w.spawn("task a");
    const b = await w.spawn("task b");
    await w.started(a.conversation_id, 1);
    await w.started(b.conversation_id, 2);

    await performSetThreadState(w.ctx as any, await w.db.get(a.conversation_id), "done", "done");
    const [merge] = w.commands("merge_back");
    expect(merge.target_device_id).toBe("mac");
    expect(JSON.parse(merge.args)).toEqual({ conversation_id: a.conversation_id, worktree_path: "/repo/.codecast/worktrees/w1", target_path: "/repo" });
    expect((await w.db.get(a.conversation_id)).merge_back.state).toBe("pending");

    await performSetThreadState(w.ctx as any, await w.db.get(b.conversation_id), "stuck on creds", "blocked");
    expect(w.commands("merge_back")).toHaveLength(1);
    expect((await w.db.get(b.conversation_id)).merge_back.state).toBe("kept");
    const notes = w.pendingFor(PARENT._id).map((m: any) => m.content);
    expect(notes.some((n: string) => n.includes("ended blocked") && n.includes("/repo/.codecast/worktrees/w2"))).toBe(true);

    // The machine reports a conflict: the chip says so and the parent hears which files.
    await applyMergeBackReport(w.ctx, OWNER as any, { conversation_id: a.conversation_id, state: "conflict", files: ["src/a.ts"] });
    expect((await w.db.get(a.conversation_id)).merge_back).toMatchObject({ state: "conflict", files: ["src/a.ts"] });
    expect(w.pendingFor(PARENT._id).some((m: any) => m.content.includes("- src/a.ts"))).toBe(true);

    // A later done after a conflict tries again: the parent may have resolved it.
    await performSetThreadState(w.ctx as any, await w.db.get(a.conversation_id), "done again", "done");
    expect(w.commands("merge_back")).toHaveLength(2);
  });

  test("a worker whose turn settles without a declaration gives its slot back, and the queue starts", async () => {
    const w = world();
    const a = await w.spawn("task a");
    const b = await w.spawn("task b");
    const c = await w.spawn("task c");
    expect(c.queued).toBe(true);
    await w.started(a.conversation_id, 1);
    await w.started(b.conversation_id, 2);
    const now = Date.now();
    const slotAt = now - 10 * 60_000;
    await w.slotSince(a.conversation_id, slotAt);
    await w.slotSince(b.conversation_id, slotAt);
    // a stopped, waiting on its parent, but only just: inside the idle grace nothing moves.
    const aSession = await w.db.insert("managed_sessions", { conversation_id: a.conversation_id, agent_status: "idle", agent_status_updated_at: now });
    // b is parked on a wake of its own, and keeps its slot.
    await w.db.insert("managed_sessions", { conversation_id: b.conversation_id, agent_status: "dormant", agent_status_updated_at: slotAt + 1 });
    await drainFleet(w.ctx, OWNER as any);
    expect(await w.slot(c.conversation_id)).toBe("queued");

    await w.db.patch(aSession, { agent_status_updated_at: now - NEEDS_INPUT_IDLE_CHECK_DELAY_MS - 1_000 });
    await drainFleet(w.ctx, OWNER as any);
    expect(await w.slot(a.conversation_id)).toBeNull();
    expect(await w.slot(b.conversation_id)).toBe("running");
    expect(await w.slot(c.conversation_id)).toBe("running");
    // No declaration, so no merge back.
    expect(w.commands("merge_back")).toHaveLength(0);
  });

  test("a worker whose session was reaped gives its slot back once the start window has passed", async () => {
    const w = world();
    const a = await w.spawn("task a");
    const b = await w.spawn("task b");
    const c = await w.spawn("task c");
    await drainFleet(w.ctx, OWNER as any);
    expect(await w.slot(c.conversation_id)).toBe("queued");
    await w.slotSince(a.conversation_id, Date.now() - 60 * 60_000);
    await drainFleet(w.ctx, OWNER as any);
    expect(await w.slot(a.conversation_id)).toBeNull();
    expect(await w.slot(b.conversation_id)).toBe("running");
    expect(await w.slot(c.conversation_id)).toBe("running");
  });

  test("a kill frees the slot and keeps the worktree", async () => {
    const w = world();
    const a = await w.spawn("task a");
    await w.spawn("task b");
    const c = await w.spawn("task c");
    await w.started(a.conversation_id, 1);
    await killConversation(w.ctx, OWNER as any, { conversation_id: a.conversation_id as any, mark_completed: true });
    expect((await w.db.get(a.conversation_id)).merge_back.state).toBe("kept");
    expect(await w.slot(c.conversation_id)).toBe("running");
  });

  test("without merge back, or without a worktree, nothing is merged", async () => {
    const w = world();
    const a = await w.spawn("task a", { merge_back: undefined });
    await w.started(a.conversation_id, 1);
    await performSetThreadState(w.ctx as any, await w.db.get(a.conversation_id), "done", "done");
    expect(w.commands("merge_back")).toHaveLength(0);
    expect((await w.db.get(a.conversation_id)).merge_back).toBeUndefined();
  });

  // Every running worker's conversation row changes with each transcript sync
  // and its session row with each heartbeat. A spawn that read them lost its
  // commit to the next message of any of them: in a fan-out of ~450 workers on
  // 2026-12-08, one spawn in five failed after its retries.
  test("a spawn reads no running worker's conversation or session row", async () => {
    for (const caps of [undefined, { per_session: 50, per_machine: 50 }]) {
      const w = world();
      const workers: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await w.spawn(`worker ${i}`, { subagent_caps: caps ?? {} });
        await w.started(r.conversation_id, i);
        await w.db.insert("managed_sessions", { conversation_id: r.conversation_id, agent_status: "working", agent_status_updated_at: Date.now() });
        workers.push(String(r.conversation_id));
      }
      const read = new Set<string>();
      const sessionsRead: string[] = [];
      const get = w.db.get.bind(w.db);
      w.db.get = async (id: any) => { read.add(String(id)); return get(id); };
      const query = w.db.query.bind(w.db);
      w.db.query = (table: string) => {
        const builder = query(table);
        for (const m of ["first", "unique", "collect", "take"]) {
          const orig = builder[m].bind(builder);
          builder[m] = async (...a: any[]) => {
            const out = await orig(...a);
            for (const row of Array.isArray(out) ? out : out ? [out] : []) {
              if (table === "conversations") read.add(String(row._id));
              if (table === "managed_sessions") sessionsRead.push(String(row.conversation_id));
            }
            return out;
          };
        }
        return builder;
      };
      const next = await w.spawn("one more", { subagent_caps: caps ?? {} });
      expect(next.queued).toBeUndefined();
      expect(workers.filter((id) => read.has(id))).toEqual([]);
      expect(sessionsRead.filter((id) => workers.includes(id))).toEqual([]);
    }
  });

  test("a worker spawned onto another machine counts against that machine's own limit, never the spawner's", async () => {
    const w = world();
    const device = (device_id: string, per_machine?: number) => w.db.insert("devices", {
      user_id: OWNER, device_id, label: device_id, last_seen: Date.now(), ...(per_machine !== undefined ? { settings: { subagents_per_machine: per_machine } } : {}),
    });
    await device("mac", 6);
    const laptop = await device("laptop", 0);
    const toLaptop = (prompt: string) => w.spawn(prompt, { device: "laptop", subagent_caps: { per_session: 0, per_machine: 6 }, merge_back: undefined, isolated: undefined });
    // The laptop runs 10 workers; the mac's limit of 6 belongs to the mac alone.
    for (let i = 0; i < 10; i++) expect((await toLaptop(`busy ${i}`)).queued).toBeUndefined();
    const eleventh = await toLaptop("one more");
    expect(eleventh.queued).toBeUndefined();
    expect((await w.db.get(eleventh.conversation_id)).subagent_caps).toEqual({ per_session: 0, per_machine: 0 });

    // The laptop configures a limit of 2: the next spawn waits on it, and cast queue says so.
    await w.db.patch(laptop, { settings: { subagents_per_machine: 2 } });
    const waits = await toLaptop("waits");
    expect(waits.queued).toBe(true);
    await w.db.insert("api_tokens", { user_id: OWNER, token_hash: await hashToken("fleet-token"), name: "cli", created_at: 1, last_used_at: 1 });
    const status = await (queueStatus as any)._handler(w.ctx, { api_token: "fleet-token" });
    const row = status.find((r: any) => r.id === String(waits.conversation_id));
    expect(row).toMatchObject({ machine_limit: 2, held: { full: "machine", limit: 2, running: 11 } });
  });

  test("a row queued under the spawner's limit on another machine is cleared and started by the re-judge", async () => {
    const w = world();
    await w.db.insert("devices", { user_id: OWNER, device_id: "laptop", label: "laptop", last_seen: Date.now() });
    // As filed before the fix: on the laptop, under the mac's limit of 6, with 10 running there.
    for (let i = 0; i < 10; i++) await w.db.insert("conversations", { user_id: OWNER, parent_conversation_id: `p${i}`, subagent_slot: "running", subagent_slot_at: Date.now(), subagent_slot_device: "laptop", subagent_caps: { per_session: 0, per_machine: 0 } });
    const stuck = await w.db.insert("conversations", { user_id: OWNER, parent_conversation_id: PARENT._id, subagent_slot: "queued", subagent_slot_at: Date.now(), subagent_slot_device: "laptop", subagent_caps: { per_session: 0, per_machine: 6 } });
    await drainFleet(w.ctx, OWNER as any);
    expect(await w.slot(stuck)).toBe("queued");

    const dry = await (rejudgeForeignLimits as any)._handler(w.ctx, {});
    expect(dry).toMatchObject({ dryRun: true, cleared: 1, started: 0 });
    expect(await w.slot(stuck)).toBe("queued");
    const real = await (rejudgeForeignLimits as any)._handler(w.ctx, { dryRun: false });
    expect(real).toMatchObject({ cleared: 1, started: 1 });
    expect(await w.slot(stuck)).toBe("running");
    // Idempotent: nothing left to clear.
    expect(await (rejudgeForeignLimits as any)._handler(w.ctx, { dryRun: false })).toMatchObject({ cleared: 0 });
  });

  test("a plain spawn is not counted", async () => {
    const w = world();
    const r = await (createSessionFromCli as any)._handler(w.ctx, { prompt: "x", agent_type: "claude_code", subagent_caps: { per_session: 1 } });
    expect(await w.slot(r.conversation_id)).toBeNull();
  });
});
