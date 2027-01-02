// Fix round 9. A machine that wakes holds its session until its sessions have had time to say so, a comment or a log entry on a
// teammate's plan names the session, a verdict names it, every id it held is tombstoned, and the account delete takes its row.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { RETURN_WAIT_MS, reapableRows } from "./lib/temporaryHold";
import { MARK_CHECK_BUDGET } from "./lib/temporarySessions";
import { HOUR, convOf, leftIds, live, phase, row, rowOf, setup, sleep, sweep, temporary, due, type World, deleteNow } from "./temporarySessions.testkit";

const kills = (w: World) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session"));
const reap = async (w: World) => { await w.t.mutation(internal.managedSessions.reapStaleManagedSessions, {}); };
const managed = (w: World) => w.t.run((ctx: any) => ctx.db.query("managed_sessions").collect());
const bare = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));
const mark = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const token = async (w: World) => {
  const t = "9".repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(t), name: "cli", created_at: 1, last_used_at: 1 }));
  return t;
};
const device = (w: World, lastSeen: number) => w.t.run((ctx: any) => row(ctx, "devices", { user_id: w.me, device_id: "laptop", last_seen: lastSeen }));
const setDevice = (w: World, id: any, lastSeen: number) => w.t.run((ctx: any) => ctx.db.patch(id, { last_seen: lastSeen }));
const backAt = async (w: World, conv: any) => (await rowOf(w.t, conv)).device_back_at;
const setBackAt = (w: World, conv: any, at: number | undefined) =>
  w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first())._id, { device_back_at: at }));

describe("item 1: a machine that wakes mid-turn keeps its session until its sessions have had time to report", () => {
  test("the device beat lands first: the session stays active and unkilled, and is released only after the wait with no beat on the row", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    const laptop = await device(w, Date.now() - 2 * HOUR);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    // The laptop wakes: its device beat is the first sign, a session flush has not landed yet.
    await setDevice(w, laptop, Date.now() - 1000);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    expect(await kills(w)).toHaveLength(0);
    expect(await backAt(w, conv)).toBeGreaterThan(Date.now() - 60_000);
    // Still inside the wait a moment later, and the device keeps beating.
    await setBackAt(w, conv, Date.now() - RETURN_WAIT_MS + 60_000);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    // The wait is over and the row never beat: the process is gone.
    await setBackAt(w, conv, Date.now() - RETURN_WAIT_MS - 1000);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("a row that beats again after the device is back clears the record and holds the session as a live one", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    const managedId = await live(w, conv, "working", 2 * HOUR);
    await device(w, Date.now() - 1000);
    await sweep(w.t);
    expect(await backAt(w, conv)).toBeDefined();
    await w.t.run((ctx: any) => ctx.db.patch(managedId, { last_heartbeat: Date.now() - 1000 }));
    await sweep(w.t);
    expect(await backAt(w, conv)).toBeUndefined();
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a machine that goes quiet again starts the wait over", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    const laptop = await device(w, Date.now() - 1000);
    await sweep(w.t);
    expect(await backAt(w, conv)).toBeDefined();
    await setBackAt(w, conv, Date.now() - RETURN_WAIT_MS - 1000);
    await setDevice(w, laptop, Date.now() - HOUR);
    await sweep(w.t);
    expect(await backAt(w, conv)).toBeUndefined();
    expect(await phase(w.t, conv)).toBe("active");
    await setDevice(w, laptop, Date.now() - 1000);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("Delete now uses the same rule", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    await device(w, Date.now() - 1000);
    expect(await deleteNow(w, conv)).toMatchObject({ status: "busy" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("the reaper keeps the row until the wait is over", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    await device(w, Date.now() - 1000);
    await reap(w);
    expect(await managed(w)).toHaveLength(1);
    // The pass has gone by it (the reaper's watermark), so the rule is read directly: the wait over, the row may go.
    await setBackAt(w, conv, Date.now() - RETURN_WAIT_MS - 1000);
    const [held] = await managed(w);
    expect(await w.t.run((ctx: any) => reapableRows(ctx, [held]))).toHaveLength(1);
  });
});

describe("item 2: a comment or a log entry on a teammate's plan names the session", () => {
  const plan = (w: World, extra: Record<string, unknown> = {}) =>
    w.t.run((ctx: any) => row(ctx, "plans", { user_id: w.mate, team_id: w.team, workspace: `team:${w.team}`, short_id: `pl-${Math.random().toString(36).slice(2, 8)}`, title: "Plan", updated_at: Date.now(), ...extra }));
  const shortOf = (w: World, id: any) => w.t.run(async (ctx: any) => (await ctx.db.get(id)).short_id);

  test("plan comment and plan log entry from a temporary session make it permanent", async () => {
    const w = await setup();
    const t = await token(w);
    const p = await plan(w);
    const a = await temporary(w, 60_000, { session_id: "sess-pc" });
    await w.t.mutation(api.plans.addComment, { api_token: t, short_id: await shortOf(w, p), content: "a note", session_id: "sess-pc" } as any);
    expect(await rowOf(w.t, a)).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    const b = await temporary(w, 60_000, { session_id: "sess-pl" });
    await w.t.mutation(api.plans.addLogEntry, { api_token: t, short_id: await shortOf(w, p), entry: "did a thing", session_id: "sess-pl" } as any);
    expect(await rowOf(w.t, b)).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
  });

  test("an entry written before the mark refuses the mark, and one the hooks never saw is found by the delete's check", async () => {
    const w = await setup();
    const before = await bare(w, { team_visibility: "private", session_id: "sess-old" });
    await Bun.sleep(5);
    await plan(w, { entries: [{ type: "progress", timestamp: Date.now(), content: "x", session_id: "sess-old" }] });
    await expect(mark(w, before)).rejects.toThrow(/Something already points at this session \(plan\)/);
    // Written straight into the row after the mark, so no hook ran (a path that was missed): the delete's last check is the net.
    const conv = await temporary(w, 3 * HOUR, { session_id: "sess-late" });
    await sweep(w.t);
    await plan(w, { entries: [{ type: "progress", timestamp: Date.now(), content: "x", session_id: "sess-late" }], progress_log: [] });
    await due(w.t);
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(await convOf(w.t, conv)).not.toBeNull();
  });

  test("a teammate's plan last written before the session began costs nothing to read", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 40; i++) await row(ctx, "plans", { user_id: w.mate, team_id: w.team, short_id: `pl-old${i}`, title: "Old", updated_at: 1 }); });
    await Bun.sleep(5);
    const conv = await temporary(w, 3 * HOUR);
    await plan(w);
    const budget = { left: 3000 };
    await w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], budget, undefined));
    expect(3000 - budget.left).toBeLessThan(200);
  });

  test("associating a session with a plan writes the association row beside the list", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await bare(w, { team_visibility: "private", session_id: "sess-assoc" });
    const p = await w.t.run((ctx: any) => row(ctx, "plans", { user_id: w.me, workspace: `user:${w.me}`, short_id: "pl-assoc", title: "Mine", updated_at: 1, session_ids: [] }));
    await w.t.mutation(api.plans.associatePlan, { api_token: t, plan_id: "pl-assoc", conversation_id: String(conv) } as any);
    const links = await w.t.run((ctx: any) => ctx.db.query("entity_conversations").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).collect());
    expect(links.map((l: any) => [l.entity_type, l.entity_id])).toEqual([["plan", String(p)]]);
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(plan\)/);
  });
});

describe("should fix: a review verdict names the session even when the link is skipped", () => {
  test("a private session's verdict on a team task makes it permanent", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await temporary(w, 60_000, { session_id: "sess-verdict" });
    const task = await w.t.run((ctx: any) => row(ctx, "tasks", { user_id: w.mate, team_id: w.team, workspace: `team:${w.team}`, short_id: "ct-verdict", title: "T", status: "in_review", updated_at: 1, created_at: 1 }));
    await w.t.mutation(api.tasks.update, { api_token: t, short_id: "ct-verdict", conversation_id: String(conv), review_verdict: "approve" } as any);
    const after = await w.t.run((ctx: any) => ctx.db.get(task));
    expect(after.review_verdict).toMatchObject({ verdict: "approve", by_conversation_id: conv });
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
  });
});

describe("should fix: every id the session held is tombstoned", () => {
  test("stub, then A, then B: all three are listed once it is deleted", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-1" });
    for (const id of ["real-a", "real-b"]) await w.t.mutation(api.conversations.updateSessionId, { api_token: t, conversation_id: conv, session_id: id } as any);
    expect(await leftIds(w.t, conv)).toEqual(["real-a", "stub-1"]);
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const tombs = await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect());
    expect(tombs.map((r: any) => r.session_id).sort()).toEqual(["real-a", "real-b", "stub-1"]);
  });

  test("the managed session rebind takes no id away, so none is missing for the tombstones", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-2" });
    // stub, then A by the session id update: a rebind to B would leave A, a middle id, with nobody to remember it.
    await w.t.mutation(api.conversations.updateSessionId, { api_token: t, conversation_id: conv, session_id: "real-c" } as any);
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "real-c", conversation_id: conv, user_id: w.me, pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status: "idle" }));
    await expect(w.t.mutation(api.managedSessions.updateManagedSessionId, { api_token: t, old_session_id: "real-c", new_session_id: "real-d" } as any)).rejects.toThrow("already has a conversation");
    expect((await convOf(w.t, conv)).session_id).toBe("real-c");
    await w.t.mutation(api.conversations.updateSessionId, { api_token: t, conversation_id: conv, session_id: "real-d" } as any);
    expect(await leftIds(w.t, conv)).toEqual(["real-c", "stub-2"]);
  });
});

describe("nits", () => {
  test("marking reads no more than one purge pass, and a session whose check ran out is marked and still made permanent by the delete", async () => {
    expect(MARK_CHECK_BUDGET).toBeLessThanOrEqual(1000);
    const w = await setup();
    const conv = await bare(w, { team_visibility: "private" });
    // More owner docs than the mark's budget reads at the heavy weight (10 a row), one of them naming the session at the very end.
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 110; i++) await row(ctx, "docs", { user_id: w.me, team_id: w.team, updated_at: 1 }); });
    await w.t.run((ctx: any) => ctx.db.patch(conv, { updated_at: Date.now() - 3 * HOUR }));
    const session = (await convOf(w.t, conv)).session_id;
    await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.me, team_id: w.team, related_conversation_ids: [conv], entries: [{ type: "note", timestamp: 1, content: "x", session_id: session }] }));
    await mark(w, conv);
    expect(await phase(w.t, conv)).toBe("active");
    // The idle clock starts at the mark, so the mark is made three hours old for the sweep to find the session idle.
    const marked = await rowOf(w.t, conv);
    await w.t.run((ctx: any) => ctx.db.patch(marked._id, { created_at: Date.now() - 3 * HOUR }));
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
    expect(await convOf(w.t, conv)).not.toBeNull();
  });

  test("deleting the account takes a temporary session's row with its conversation", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    expect(await rowOf(w.t, conv)).not.toBeNull();
    await w.as(w.me).mutation(api.users.deleteAccount, {});
    for (let i = 0; i < 40; i++) { await sleep(15); await w.t.finishInProgressScheduledFunctions(); }
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await w.t.run((ctx: any) => ctx.db.query("temporary_sessions").collect())).toHaveLength(0);
  });
});
