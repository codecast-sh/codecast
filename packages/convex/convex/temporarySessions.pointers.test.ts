// Review item 3: a session something already points at is never temporary. Four pointers the first passes missed, each
// checked both when the session is marked and in the delete's last check, plus the logs and writers beside them.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { HOUR, convOf, phase, row, rowOf, setup, sweep, temporary, due, type World } from "./temporarySessions.testkit";

const exists = (w: World, id: any) => w.t.run(async (ctx: any) => !!(await ctx.db.get(id)));
const bare = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));
const mark = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const refused = (reason: string) => new RegExp(`Something already points at this session \\(${reason}\\)`);

describe("item 3: an error group whose fix session it is", () => {
  test("a group that went quiet before the session began still refuses the mark (indexed by fix_conversation_id, not by last_seen)", async () => {
    const w = await setup();
    const conv = await bare(w, { started_at: 1000 });
    await w.t.run((ctx: any) => row(ctx, "event_groups", { fix_conversation_id: conv, last_seen: 5, first_seen: 1 }));
    await expect(mark(w, conv)).rejects.toThrow(refused("task"));
  });
  test("the sweep finds it by index on an active session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run((ctx: any) => row(ctx, "event_groups", { fix_conversation_id: conv, last_seen: 5, first_seen: 1 }));
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
  });
});

describe("item 3: a session that handed off to this one", () => {
  test("a session with handed_off_from_conversation_id refuses the mark", async () => {
    const w = await setup();
    const source = await bare(w);
    const conv = await bare(w, { handed_off_from_conversation_id: source });
    await expect(mark(w, conv)).rejects.toThrow(refused("child_session"));
  });
  test("the delete's last check keeps it and deletes nothing", async () => {
    const w = await setup();
    const source = await bare(w);
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run((ctx: any) => ctx.db.patch(conv, { handed_off_from_conversation_id: source }));
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "child_session" });
  });
});

describe("item 3: a workflow run whose primary session it is", () => {
  test("a session with workflow_run_id refuses the mark", async () => {
    const w = await setup();
    const run = await w.t.run((ctx: any) => row(ctx, "workflow_runs", { user_id: w.me }));
    const conv = await bare(w, { workflow_run_id: run });
    await expect(mark(w, conv)).rejects.toThrow(refused("workflow"));
  });
  test("the sweep keeps one that gained it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const run = await w.t.run((ctx: any) => row(ctx, "workflow_runs", { user_id: w.me }));
    await w.t.run((ctx: any) => ctx.db.patch(conv, { workflow_run_id: run }));
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "workflow" });
  });
});

describe("item 3: a commit trailer stamped before marking", () => {
  test("markSessionCommitted on a session that was never temporary records a permanent row, so marking is refused", async () => {
    const w = await setup();
    const conv = await bare(w);
    const r = await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) });
    expect(r.permanent).toBe(false);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "commit", user_id: w.me });
    await expect(mark(w, conv)).rejects.toThrow(/commit/);
  });
  test("it is idempotent, and a session of someone else's is not recorded", async () => {
    const w = await setup();
    const conv = await bare(w);
    await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) });
    await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) });
    expect(await w.t.run((ctx: any) => ctx.db.query("temporary_sessions").collect())).toHaveLength(1);
    const other = await bare(w);
    await w.as(w.mate).mutation(api.commits.markSessionCommitted, { conversation_id: String(other) });
    expect(await rowOf(w.t, other)).toBeNull();
  });
});

describe("item 3: a chat thread bound to the session", () => {
  test("a thread older than the session, bound to its id, is found by index and refuses the mark", async () => {
    const w = await setup();
    await w.t.run((ctx: any) => row(ctx, "chat_messages", { team_id: w.team, user_id: w.me, bound_session_id: "sess-bound", created_at: 1 }));
    const conv = await bare(w, { session_id: "sess-bound" });
    await expect(mark(w, conv)).rejects.toThrow(refused("chat"));
  });
});

describe("item 3: a plan or doc that names the session only in a log", () => {
  test("a plan's progress log entry keeps the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "sess-log" });
    await sweep(w.t);
    const plan = await w.t.run((ctx: any) => row(ctx, "plans", { user_id: w.me, progress_log: [{ timestamp: 1, entry: "did it", session_id: "sess-log" }] }));
    await due(w.t);
    await sweep(w.t);
    expect(await exists(w, plan)).toBe(true);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
  });
  test("a doc's content writer keeps the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "sess-writer" });
    await sweep(w.t);
    await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.me, content_writer: { name: "claude", session: "sess-writer", at: 1 } }));
    await due(w.t);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("permanent");
  });
});

describe("item 3: a session forked from a comment", () => {
  test("a session with comment_fork_parent refuses the mark", async () => {
    const w = await setup();
    const parent = await bare(w);
    const comment = await w.t.run((ctx: any) => row(ctx, "comments", { conversation_id: parent, user_id: w.me }));
    const conv = await bare(w, { comment_fork_parent: comment });
    await expect(mark(w, conv)).rejects.toThrow(refused("fork"));
  });
});
