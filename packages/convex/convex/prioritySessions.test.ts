// Priority sessions through the CLI (prioritySessions.ts, priorities.ts
// cliTell / cliSet / cliLink / cliDone / cliShow): a note from the owner's own
// session, stamped by the server, spawns or respawns the priority's session,
// and wakes it only when asked. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { PRIORITY_SESSION_BRIEF } from "./lib/prioritySessionBrief";
import { settleStatus } from "./lib/priorityLinks";
import { placeConversationRow } from "./conversations";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);

const pri = (api as any).priorities;
const ADA = "cc_test_prisess_ada";
const BEA = "cc_test_prisess_bea";
const NOW = Date.now();
const DAY = 86_400_000;

/**
 * Ada (priority_sessions on) and Bea share team Acme (priorities on). Ada owns
 * pri-1 (active, with a team-listed session on it, so Bea can read it) and an
 * always-on Linux host; she typed in her session jx7ada1. Bea has her own session.
 */
async function world(opts: { flag?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", ...(opts.flag === false ? {} : { experiments: ["priority_sessions"] }) });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
    for (const [u, token] of [[ada, ADA], [bea, BEA]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW });
    }
    await ctx.db.insert("devices", { user_id: ada, device_id: "dev-host", label: "host", platform: "linux", is_remote: true, last_seen: NOW, created_at: NOW } as any);
    const ws = `team:${acme}`;
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-1", title: "Ship the beta", summary: "", status: "active", refs: [], ai_rank: 1,
      first_seen_at: NOW - 10 * DAY, last_active_at: NOW - DAY, written_at: NOW, created_at: NOW, updated_at: NOW,
    });
    const conv = (user_id: Id<"users">, short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id, team_id: acme, agent_type: "claude_code", session_id: `uuid-${short_id}`, short_id, title: `Session ${short_id}`,
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
    });
    const adaConv = await conv(ada, "jx7ada1", { priority_id: p1 });
    const beaConv = await conv(bea, "jx7bea1");
    const message_id = await ctx.db.insert("messages", { conversation_id: adaConv, role: "user", content: "x", timestamp: NOW - 60_000 });
    await ctx.db.insert("user_sends", { user_id: ada, team_id: acme, conversation_id: adaConv, message_id, timestamp: NOW - 60_000, words: 6, text: "beta is done when ten people use it", clipped: false });
    return { ada, bea, acme, ws, p1, adaConv, beaConv };
  });
  const row = (): Promise<any> => t.run((ctx: any) => ctx.db.get(ids.p1));
  const notes = (): Promise<any[]> => t.run((ctx: any) => ctx.db.query("priority_notes").collect());
  const pendingTo = (c: Id<"conversations">): Promise<any[]> => t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), c)).collect());
  const tell = (token: string, args: Record<string, unknown>): Promise<any> => t.mutation(pri.cliTell, { api_token: token, short_id: "pri-1", text: "ten people is the bar", conversation_id: "uuid-jx7ada1", ...args });
  /** A running session of pri-1, as if one were spawned before. */
  const seatSession = async (fields: Record<string, unknown> = {}) => t.run(async (ctx: any) => {
    const c = await ctx.db.insert("conversations", {
      user_id: ids.ada, team_id: ids.acme, agent_type: "claude_code", session_id: "uuid-jx7pri1", short_id: "jx7pri1", title: "pri-1",
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: true, team_visibility: "private", status: "active", persistent: true,
      priority_id: ids.p1, priority_set_by: "person", owner_device_id: "dev-host", ...fields,
    });
    await ctx.db.patch(ids.p1, { session_id: c });
    return c as Id<"conversations">;
  });
  return { t, ...ids, row, notes, pendingTo, tell, seatSession };
}

describe("cast priorities tell", () => {
  test("appends a note stamped on the server with the calling session and its latest line from the owner", async () => {
    const w = await world();
    await w.seatSession();
    const res = await w.tell(ADA, {});
    expect(res.error).toBeUndefined();
    const [n] = await w.notes();
    expect(n).toMatchObject({ owner: w.ada, text: "ten people is the bar", wake: false, source_kind: "session", source_conversation_id: w.adaConv, source_line: "beta is done when ten people use it" });
  });

  test("a caller who is not the owner, or the owner from no session of theirs, is refused and nothing is written", async () => {
    const w = await world();
    expect((await w.tell(BEA, { conversation_id: "uuid-jx7bea1" })).error).toContain("only they can change it");
    expect((await w.tell(ADA, { conversation_id: undefined })).error).toContain("from one of your own sessions");
    // Bea's session id, named by Ada: not a session of hers.
    expect((await w.tell(ADA, { conversation_id: "uuid-jx7bea1" })).error).toContain("from one of your own sessions");
    expect(await w.notes()).toEqual([]);
    expect((await w.row()).session_id).toBeUndefined();
  });

  test("a teammate driving the turn in the owner's session cannot tell, so the owner's line is never stamped on their words", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.adaConv, { last_turn_origin: "person", last_turn_by: w.bea }));
    expect((await w.tell(ADA, {})).error).toContain("someone else is driving this session's turn");
    expect(await w.notes()).toEqual([]);
    // The owner's own turn again: allowed.
    await w.t.run((ctx: any) => ctx.db.patch(w.adaConv, { last_turn_by: w.ada }));
    expect((await w.tell(ADA, {})).error).toBeUndefined();
  });

  test("without --wake nothing is delivered; with --wake the note reaches the running session as a message", async () => {
    const w = await world();
    const session = await w.seatSession();
    expect(await w.tell(ADA, {})).toMatchObject({ delivered: false, session: { state: "running" } });
    expect(await w.pendingTo(session)).toEqual([]);
    expect(await w.tell(ADA, { wake: true, text: "it shipped" })).toMatchObject({ delivered: true });
    const [m] = await w.pendingTo(session);
    expect(m.content).toContain("<session-message from=\"jx7ada1\"");
    expect(m.content).toContain("A note on pri-1: it shipped");
    expect(m.content).toContain("beta is done when ten people use it");
  });

  test("a machine the owner named takes the session, even one reserved; unnamed again, the always-on pick does", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.insert("devices", { user_id: w.ada, device_id: "dev-home", label: "home", platform: "darwin", reserved_for: "home server", last_seen: NOW, created_at: NOW } as any));
    const setHost = (internal as any).prioritySessions.setHost;
    expect(await w.t.mutation(setHost, { userId: w.ada, device: "home" })).toEqual({ device_id: "dev-home", dry_run: true });
    expect((await w.t.run((ctx: any) => ctx.db.get(w.ada))).priority_session_device_id).toBeUndefined();
    await w.t.mutation(setHost, { userId: w.ada, device: "home", apply: true });
    const res = await w.tell(ADA, {});
    const conv: any = await w.t.run((ctx: any) => ctx.db.get(res.session.conversation_id));
    expect(conv.owner_device_id).toBe("dev-home");
    await w.t.mutation(setHost, { userId: w.ada, device: null, apply: true });
    expect((await w.t.run((ctx: any) => ctx.db.get(w.ada))).priority_session_device_id).toBeUndefined();
    await expect(w.t.mutation(setHost, { userId: w.ada, device: "nowhere" })).rejects.toThrow(/Unknown device/);
  });

  test("with no session, it spawns one: persistent, private, Opus on the always-on host, filed under it at person strength, its brief first", async () => {
    const w = await world();
    const res = await w.tell(ADA, {});
    expect(res.session.state).toBe("spawned");
    const p = await w.row();
    expect(p.session_id).toBe(res.session.conversation_id);
    const conv: any = await w.t.run((ctx: any) => ctx.db.get(p.session_id));
    expect(conv).toMatchObject({ user_id: w.ada, persistent: true, is_private: true, team_visibility: "private", team_id: w.acme, priority_id: w.p1, priority_set_by: "person", owner_device_id: "dev-host" });
    const start: any[] = await w.t.run((ctx: any) => ctx.db.query("daemon_commands").filter((q: any) => q.eq(q.field("command"), "start_session")).collect());
    expect(start.map((c: any) => JSON.parse(c.args ?? "{}").model)).toContain("opus");
    // It names no folder, so it carries home_ok: a remote host (an intern box) starts it in its home instead of dropping it.
    expect(start.map((c: any) => JSON.parse(c.args ?? "{}").home_ok)).toContain(true);
    const [brief] = await w.pendingTo(p.session_id);
    expect(brief.content.startsWith("# You are the session for Ada's priority \"Ship the beta\"")).toBe(true);
    expect(brief.content).toContain("Why it was started: Ada created it.");
    expect(brief.content).toContain("cast priorities show pri-1");
    expect(brief.content).not.toMatch(/\{(person|title|id|origin)\}/);
    // A second tell finds it running and starts nothing more.
    expect((await w.tell(ADA, {})).session.state).toBe("running");
    expect(PRIORITY_SESSION_BRIEF.length).toBeGreaterThan(1000);
  });

  test("a session that was killed, ended or deleted is replaced, from its plan's body", async () => {
    for (const end of ["killed", "ended", "deleted"] as const) {
      const w = await world();
      const old = await w.seatSession();
      // Its session bound its spine plan while it ran (`cast plan bind`), then ended.
      await w.t.run(async (ctx: any) => {
        const doc = await ctx.db.insert("docs", { user_id: w.ada, title: "Beta plan", content: "Done when ten people use it. Decided: invite-only.", created_at: NOW, updated_at: NOW } as any);
        await ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-9", title: "Beta", status: "active", source: "agent", doc_id: doc, created_at: NOW, updated_at: NOW } as any);
      });
      await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-9", conversation_id: "uuid-jx7pri1" });
      await w.t.run((ctx: any) => (end === "deleted" ? ctx.db.delete(old) : ctx.db.patch(old, end === "killed" ? { inbox_killed_at: NOW } : { ended_at: NOW })));
      const res = await w.tell(ADA, {});
      expect(res.session.state).toBe("spawned");
      expect(String((await w.row()).session_id)).not.toBe(String(old));
      const [brief] = await w.pendingTo((await w.row()).session_id);
      expect(brief.content).toContain("its earlier session ended");
      expect(brief.content).toContain("# Your memory: the body of its plan pl-9");
      expect(brief.content).toContain("Decided: invite-only.");
    }
  });

  test("a set-aside, sleeping or done priority gets no session: the note waits", async () => {
    for (const patch of [{ status: "set_aside" }, { snoozed_until: NOW + DAY }, { status: "done", done_at: NOW }]) {
      const w = await world();
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, patch));
      const res = await w.tell(ADA, { wake: true });
      expect(res).toMatchObject({ session: { state: "waits" }, delivered: false });
      expect(await w.notes()).toHaveLength(1);
      expect((await w.row()).session_id).toBeUndefined();
    }
  });

  test("an owner outside the rollout: tell is refused and nothing changes", async () => {
    const w = await world({ flag: false });
    const before: any[] = await w.t.run((ctx: any) => ctx.db.query("conversations").collect());
    expect((await w.tell(ADA, { wake: true })).error).toContain("priority sessions are not on");
    expect(await w.notes()).toEqual([]);
    expect((await w.row()).session_id).toBeUndefined();
    expect(((await w.t.run((ctx: any) => ctx.db.query("conversations").collect())) as any[]).length).toBe(before.length);
    // The other new verbs refuse too.
    expect((await w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", done_when: "x" })).error).toContain("not on");
    expect((await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-1" })).error).toContain("not on");
  });

  test("the listener's and settle's entry point stamps its own source kind", async () => {
    const w = await world();
    const session = await w.seatSession();
    await w.t.mutation((internal as any).prioritySessions.tellFromServer, { priority_id: w.p1, text: "Ada said ship it", wake: false, source_kind: "listener", call_line: "cl-280:14" });
    await w.t.mutation((internal as any).prioritySessions.tellFromServer, { priority_id: w.p1, text: "the critical path is complete", wake: true, source_kind: "settle" });
    expect((await w.notes()).map((n: any) => [n.source_kind, n.source_line ?? null, n.wake])).toEqual([["listener", "cl-280:14", false], ["settle", null, true]]);
    const [m] = await w.pendingTo(session);
    expect(m.content).toContain('name="critical path"');
  });
});

describe("cast priorities done --at, set --done-when, link and unlink", () => {
  test("done --at from the priority's own session writes the date and stamps it the session's; from another session, the person's", async () => {
    const w = await world();
    await w.seatSession();
    const at = NOW - 3 * DAY;
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1, status: "evaluating" }));
    await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", at, conversation_id: "uuid-jx7pri1" });
    const p = await w.row();
    expect([p.status, p.status_set_by, p.done_at]).toEqual(["done", "session", at]);
    expect(p.written_at).toBeGreaterThanOrEqual(NOW);
    // From another session of the owner's: the person's done, and written_at stays where its session left it.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 2 }));
    await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", at: at + DAY, conversation_id: "uuid-jx7ada1" });
    expect(((r) => [r.status_set_by, r.done_at, r.written_at])(await w.row())).toEqual(["person", at + DAY, 2]);
  });

  test("set --done-when writes the done condition, and its own session's write bumps written_at", async () => {
    const w = await world();
    await w.seatSession();
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    await w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", done_when: "ten people use the beta weekly", conversation_id: "uuid-jx7pri1" });
    const p = await w.row();
    expect(p.done_when).toBe("ten people use the beta weekly");
    expect(p.written_at).toBeGreaterThan(1);
    expect((await w.t.mutation(pri.cliSet, { api_token: BEA, short_id: "pri-1", done_when: "x" })).error).toContain("only they can change it");
  });

  test("set --progress records an estimate against the done condition; a goal change resets it; show reads every event, a list the current estimate", async () => {
    const w = await world();
    await w.seatSession();
    const set = (args: Record<string, unknown>) => w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7pri1", ...args });
    const show = (token = ADA) => w.t.query(pri.cliShow, { api_token: token, short_id: "pri-1" });
    const listed = async () => (await w.t.query(pri.cliList, { api_token: ADA, open: true })).priorities.find((r: any) => r.short_id === "pri-1");
    const events = () => w.t.run((ctx: any) => ctx.db.query("priority_progress").collect());

    // Nothing to measure against yet.
    expect((await set({ progress: 10, confidence: "low", basis: "x" })).error).toContain("set --done-when first");
    // Setting the first done condition resets nothing: no estimate held.
    expect(await set({ done_when: "ten people use the beta weekly" })).toEqual({ short_id: "pri-1", done_when: "ten people use the beta weekly", goal_changed: true });
    for (const [args, says] of [
      [{ progress: 40, basis: "spec agreed" }, "--confidence"],
      [{ progress: 40, confidence: "medium" }, "--basis"],
      [{ progress: 140, confidence: "medium", basis: "x" }, "0 to 100"],
      [{ progress: 40, confidence: "sure", basis: "x" }, "--confidence"],
      [{ progress: 40, confidence: "low", basis: "x".repeat(201) }, "at most 200"],
    ] as const) expect((await set(args)).error).toContain(says);

    const first = await set({ progress: 20.4, confidence: "low", basis: "  research read;\n  nothing built  " });
    expect(first.progress).toMatchObject({ pct: 20, confidence: "low", basis: "research read; nothing built" });
    await set({ progress: 45, confidence: "medium", basis: "prototype in use; rollout left" });
    expect((await listed()).progress).toMatchObject({ pct: 45, confidence: "medium", basis: "prototype in use; rollout left" });
    expect((await listed()).progress_history).toBeUndefined();

    // A rewording of spacing or case, or a new goal brief, is no goal change.
    expect((await set({ done_when: "Ten people  use the beta weekly", goal_brief: "Ten on the beta" })).goal_changed).toBeUndefined();
    expect((await listed()).progress.pct).toBe(45);
    // A real change resets the estimate until the next one.
    expect(await set({ done_when: "three teams use the beta weekly" })).toMatchObject({ goal_changed: true, progress_reset: true });
    expect((await listed()).progress).toBeUndefined();
    const both = await set({ done_when: "three teams use it daily", progress: 30, confidence: "medium", basis: "one team daily" });
    expect([both.goal_changed, both.progress_reset, both.progress.pct]).toEqual([true, undefined, 30]);

    const detail = await show();
    expect(detail.progress.pct).toBe(30);
    expect(detail.progress_history.map((e: any) => (e.kind === "goal" ? `goal:${e.done_when}` : `${e.pct}:${e.basis}`))).toEqual([
      "goal:ten people use the beta weekly",
      "20:research read; nothing built",
      "45:prototype in use; rollout left",
      "goal:three teams use the beta weekly",
      "goal:three teams use it daily",
      "30:one team daily",
    ]);
    // The estimate a goal change came with is after it, whatever the clock.
    expect(detail.progress_history.at(-1).at).toBeGreaterThan(detail.progress_history.at(-2).at);
    // A teammate reads it where they read the done condition.
    expect((await show(BEA)).progress.pct).toBe(30);
    expect((await w.t.mutation(pri.cliSet, { api_token: BEA, short_id: "pri-1", progress: 90, confidence: "high", basis: "x" })).error).toContain("only they can change it");
    // Clearing the done condition is a goal change too.
    await set({ done_when: "" });
    const cleared = (await events()).at(-1);
    expect([cleared.kind, "done_when" in cleared]).toEqual(["goal", false]);
    expect((await events()).every((e: any) => String(e.owner) === String(w.ada))).toBe(true);
  });

  test("link adds a task or plan of its workspace, held from the pass; unlink takes it off", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("tasks", { user_id: w.ada, team_id: w.acme, workspace: w.ws, short_id: "ct-5", title: "invite flow", task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1 } as any);
    });
    await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-5", conversation_id: "uuid-jx7ada1" });
    const linked = await w.row();
    expect(linked.refs).toEqual([{ kind: "task", id: "ct-5", by: "person" }]);
    expect([linked.critical_done, linked.critical_total]).toEqual([0, 1]);
    expect((await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-99" })).error).toContain("no task ct-99");
    await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-5", unlink: true });
    expect((await w.row()).refs).toEqual([]);
    expect((await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-5", unlink: true })).error).toContain("does not link ct-5");
  });
});

describe("cast priorities show", () => {
  test("its owner reads its session, done condition and only the notes its session has not read; a teammate reads none of it", async () => {
    const w = await world();
    const session = await w.seatSession({ thread_state_status: "dormant" });
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.p1, { done_when: "ten people use it" });
      for (const [text, at] of [["old", NOW - 2 * DAY], ["new", NOW - 60_000]] as const) {
        await ctx.db.insert("priority_notes", { priority_id: w.p1, owner: w.ada, text, wake: false, source_kind: "session", source_conversation_id: w.adaConv, source_line: "a line", created_at: at });
      }
      await ctx.db.patch(w.p1, { notes_seen_at: NOW - DAY });
    });
    const mine = await w.t.query(pri.cliShow, { api_token: ADA, short_id: "pri-1" });
    expect(mine.priority_session).toEqual({ short_id: "jx7pri1", state: "dormant", host_offline: false });
    expect(mine.done_when).toBe("ten people use it");
    expect(mine.notes_since).toEqual([{ source_kind: "session", source_session: "jx7ada1", source_line: "a line", text: "new", wake: false, created_at: NOW - 60_000 }]);
    const theirs = await w.t.query(pri.cliShow, { api_token: BEA, short_id: "pri-1" });
    expect(theirs.short_id).toBe("pri-1");
    // Its done condition is on the row, which a teammate reads (done conditions are teammate-visible); the rest is the owner's.
    expect([theirs.priority_session, theirs.done_when, theirs.notes_since]).toEqual([undefined, "ten people use it", undefined]);
  });

  test("a note told mid-turn, after the session's show but before it pins its state, is listed at its next show", async () => {
    const w = await world();
    const session = await w.seatSession({ thread_state_status: "working" });
    const note = (text: string, at: number) => w.t.run((ctx: any) => ctx.db.insert("priority_notes", { priority_id: w.p1, owner: w.ada, text, wake: false, source_kind: "settle", created_at: at }));
    const show = async () => ((await w.t.query(pri.cliShow, { api_token: ADA, short_id: "pri-1" })).notes_since as any[]).map((n) => n.text);
    await note("before", NOW - 3_000);
    expect(await show()).toEqual(["before"]);
    // Its own session read them.
    expect(await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: NOW - 3_000, conversation_id: "uuid-jx7pri1" })).toMatchObject({ marked: true });
    await note("mid-turn", NOW - 2_000);
    // The turn ends with a pin, later than the note.
    await w.t.run((ctx: any) => ctx.db.patch(session, { thread_state_status: "dormant", thread_state_at: NOW - 1_000 }));
    expect(await show()).toEqual(["mid-turn"]);
  });

  test("only the priority's own session marks notes read; another session of the owner's changes nothing", async () => {
    const w = await world();
    await w.seatSession();
    expect(await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: NOW, conversation_id: "uuid-jx7ada1" })).toMatchObject({ marked: false });
    expect((await w.row()).notes_seen_at).toBeUndefined();
    // Never moves back.
    await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: NOW, conversation_id: "uuid-jx7pri1" });
    await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: NOW - DAY, conversation_id: "uuid-jx7pri1" });
    expect((await w.row()).notes_seen_at).toBe(NOW);
  });

  test("a session whose host has gone quiet shows host offline", async () => {
    const w = await world();
    await w.seatSession();
    await w.t.run(async (ctx: any) => {
      const host = await ctx.db.query("devices").first();
      await ctx.db.patch(host._id, { last_seen: NOW - DAY });
    });
    expect((await w.t.query(pri.cliShow, { api_token: ADA, short_id: "pri-1" })).priority_session).toMatchObject({ host_offline: true });
  });
});

describe("the done rule: settleStatus for a priority its session runs", () => {
  /** pri-1 links ct-5 (Bea's) and ct-6 (Ada's), both in progress; `close` marks one done (or another status) and runs the settle a task write schedules. */
  async function pathWorld(opts: { flag?: boolean; seat?: boolean } = {}) {
    const w = await world({ flag: opts.flag });
    if (opts.seat !== false) await w.seatSession();
    const tasks = await w.t.run(async (ctx: any) => {
      const mk = (user_id: Id<"users">, short_id: string) => ctx.db.insert("tasks", { user_id, team_id: w.acme, workspace: w.ws, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status: "in_progress", created_at: 1, updated_at: 1 } as any);
      const t5 = await mk(w.bea, "ct-5");
      const t6 = await mk(w.ada, "ct-6");
      await ctx.db.patch(w.p1, { refs: [{ kind: "task", id: "ct-5", by: "person" }, { kind: "task", id: "ct-6", by: "person" }], critical_done: 0, critical_total: 2 });
      return { t5, t6 };
    });
    const close = async (task: Id<"tasks">, status = "done") => {
      await w.t.run((ctx: any) => ctx.db.patch(task, { status, closed_at: status === "done" ? NOW : undefined, updated_at: NOW }));
      await w.t.mutation((internal as any).priorityTaskSettle.settleLinkedTask, { taskId: task, planIds: [] });
    };
    const tells = (): Promise<any[]> => w.t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes("tellFromServer")));
    return { ...w, ...tasks, close, tells };
  }

  test("a teammate closing the last task in flight on a rollout owner's priority moves it to evaluating, never done, and wakes its session once", async () => {
    const w = await pathWorld();
    await w.close(w.t6);
    expect(await w.tells()).toEqual([]);
    expect((await w.row()).status).toBe("active");
    // Bea, outside the rollout, closes the last one: the owner's flag decides.
    await w.close(w.t5);
    const p = await w.row();
    expect([p.status, p.done_at, p.critical_done, p.critical_total]).toEqual(["evaluating", undefined, 2, 2]);
    // It keeps its place, so it comes back to active where it was.
    expect(p.ai_rank).toBe(1);
    const [job] = await w.tells();
    expect(job.args[0]).toMatchObject({ priority_id: w.p1, wake: true, source_kind: "settle" });
    await w.t.mutation((internal as any).prioritySessions.tellFromServer, job.args[0]);
    const [m] = await w.pendingTo(p.session_id);
    expect(m.content).toContain("Its work has stopped");
    expect(m.content).toContain("cast priorities check");
    // Later settles of work still stopped tell nothing more.
    await w.t.mutation((internal as any).priorityTaskSettle.settleLinkedTask, { taskId: w.t5, planIds: [] });
    await w.t.run((ctx: any) => settleStatus(ctx, w.p1));
    expect(await w.tells()).toHaveLength(1);
    // Back in flight: active again, its check cleared; stopped again: evaluating, a new wake.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { check_at: NOW + DAY }));
    await w.close(w.t5, "in_progress");
    expect(((r) => [r.status, r.check_at, r.ai_rank])(await w.row())).toEqual(["active", undefined, 1]);
    await w.close(w.t5);
    expect(await w.tells()).toHaveLength(2);
    expect((await w.row()).status).toBe("evaluating");
  });

  test("a task in flight linked to an evaluating priority sends it back to active; one with nothing finished never moves", async () => {
    const w = await pathWorld();
    await w.close(w.t6);
    await w.close(w.t5);
    expect((await w.row()).status).toBe("evaluating");
    await w.t.run((ctx: any) => ctx.db.insert("tasks", { user_id: w.ada, team_id: w.acme, workspace: w.ws, short_id: "ct-9", title: "the missing piece", task_type: "task", priority: "high", source: "human", status: "in_progress", created_at: 1, updated_at: 1 } as any));
    expect((await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-9" })).error).toBeUndefined();
    expect(((r) => [r.status, r.critical_done, r.critical_total])(await w.row())).toEqual(["active", 2, 3]);
    // Nothing linked, so nothing finished: it stays active.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { refs: [], critical_done: 0, critical_total: 0 }));
    await w.t.run((ctx: any) => settleStatus(ctx, w.p1));
    expect((await w.row()).status).toBe("active");
  });

  test("a critical task done but not yet closed counts as done", async () => {
    const w = await pathWorld();
    await w.close(w.t6);
    await w.t.run((ctx: any) => ctx.db.patch(w.t5, { status: "done", closed_at: undefined, updated_at: NOW }));
    await w.t.mutation((internal as any).priorityTaskSettle.settleLinkedTask, { taskId: w.t5, planIds: [] });
    expect((await w.row()).status).toBe("evaluating");
  });

  test("an owner outside the rollout: the path still finishes it exactly as before, and nothing is told", async () => {
    const w = await pathWorld({ flag: false });
    // A session id left on it does not make it session-run: the owner's flag decides.
    await w.close(w.t6);
    await w.close(w.t5);
    const p = await w.row();
    expect([p.status, p.done_at, p.critical_done, p.critical_total]).toEqual(["done", NOW, 2, 2]);
    expect(await w.tells()).toEqual([]);
  });

  test("a rollout owner's priority with no session yet is the path's, as before", async () => {
    const w = await pathWorld({ seat: false });
    await w.close(w.t6);
    await w.close(w.t5);
    expect((await w.row()).status).toBe("done");
  });

  test("its row tells every reader the session judges done and its done condition; only its owner which session", async () => {
    const w = await pathWorld();
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { done_when: "ten people use the beta" }));
    const session = String((await w.row()).session_id);
    for (const token of [ADA, BEA]) {
      const shown = await w.t.query(pri.cliShow, { api_token: token, short_id: "pri-1" });
      expect([shown.session_run, shown.done_when]).toEqual([true, "ten people use the beta"]);
    }
    // The list the web draws from: the owner's row names the session its title opens.
    const own = (await w.t.query(pri.cliList, { api_token: ADA, team_id: w.acme })).priorities.find((r: any) => r.short_id === "pri-1");
    expect([own.session_id, own.done_when]).toEqual([session, "ten people use the beta"]);
    const theirs = await w.t.query(pri.cliShow, { api_token: BEA, short_id: "pri-1" });
    const theirList = (await w.t.query(pri.cliList, { api_token: BEA, team_id: w.acme, all: true })).priorities.find((r: any) => r.short_id === "pri-1");
    expect(theirList?.done_when).toBe("ten people use the beta");
    for (const view of [theirs, theirList]) {
      expect(JSON.stringify(view)).not.toContain("jx7pri1");
      expect(JSON.stringify(view)).not.toContain(session);
      expect(JSON.stringify(view)).not.toContain("session_id");
    }
  });

  test("a priority no session runs sends neither its session nor its done condition on the row", async () => {
    const w = await pathWorld({ flag: false });
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { done_when: "ten people use the beta" }));
    const own = (await w.t.query(pri.cliList, { api_token: ADA, team_id: w.acme })).priorities.find((r: any) => r.short_id === "pri-1");
    expect([own.session_run, own.session_id, own.done_when]).toEqual([undefined, undefined, undefined]);
  });
});

describe("every write by a priority session bumps written_at", () => {
  /** Each verb any caller may make, from `from` (a session id the CLI sends). */
  const VERBS: Array<[string, (w: any, from: string) => Promise<any>]> = [
    ["rename", (w, from) => w.t.mutation(pri.cliRename, { api_token: ADA, short_id: "pri-1", title: "Ship the beta to ten people", conversation_id: from })],
    ["done", (w, from) => w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: from })],
    ["session move", (w, from) => w.t.mutation(pri.cliMoveSession, { api_token: ADA, session: "jx7oth1", short_id: "pri-1", conversation_id: from })],
    ["not-this", (w, from) => w.t.mutation(pri.cliSessionNotThis, { api_token: ADA, session: "jx7ada1", conversation_id: from })],
    ["set", (w, from) => w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", done_when: "ten people use it", conversation_id: from })],
    ["link", (w, from) => w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "ct-5", conversation_id: from })],
  ];

  for (const [verb, run] of VERBS) {
    test(`${verb}: from its own session written_at bumps; from another session of the owner's it stays`, async () => {
      for (const [from, bumps] of [["uuid-jx7ada1", false], ["uuid-jx7pri1", true]] as const) {
        const w = await world();
        await w.seatSession();
        await w.t.run(async (ctx: any) => {
          // Its session marks done only from evaluating.
          await ctx.db.patch(w.p1, { written_at: 1, ...(verb === "done" ? { status: "evaluating" } : {}) });
          await ctx.db.insert("conversations", { user_id: w.ada, team_id: w.acme, agent_type: "claude_code", session_id: "uuid-jx7oth1", short_id: "jx7oth1", title: "other", started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active" });
          await ctx.db.insert("tasks", { user_id: w.ada, team_id: w.acme, workspace: w.ws, short_id: "ct-5", title: "invite flow", task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1 } as any);
        });
        const res = await run(w, from);
        expect(res?.error).toBeUndefined();
        const p = await w.row();
        if (bumps) expect(p.written_at).toBeGreaterThanOrEqual(NOW);
        else expect(p.written_at).toBe(1);
        if (verb === "done") expect(p.status_set_by).toBe(bumps ? "session" : "person");
      }
    });
  }

  test("a teammate driving the turn in the priority's session: the write is the person's, and written_at stays", async () => {
    const w = await world();
    const session = await w.seatSession();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.p1, { written_at: 1 });
      await ctx.db.patch(session, { last_turn_origin: "person", last_turn_by: w.bea });
    });
    await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7pri1" });
    expect(((r) => [r.status_set_by, r.written_at])(await w.row())).toEqual(["person", 1]);
  });
});

describe("teammates read a priority its session runs by its team work", () => {
  /** pri-1 run by its private session; Ada's other session on it private too, so no session lists it to Bea. */
  async function privateWorld(opts: { flag?: boolean } = {}) {
    const w = await world(opts);
    await w.seatSession();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.adaConv, { is_private: true, team_visibility: "private" });
      const task = (short_id: string, workspace: string) => ctx.db.insert("tasks", { user_id: w.ada, team_id: w.acme, workspace, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1 } as any);
      await task("ct-7", `user:${w.ada}`);
      await task("ct-8", w.ws);
    });
    const link = (...ids: string[]) => w.t.run((ctx: any) => ctx.db.patch(w.p1, { refs: ids.map((id) => ({ kind: "task", id, by: "person" })) }));
    const beaSees = async () => !(await w.t.query(pri.cliShow, { api_token: BEA, short_id: "pri-1" })).error;
    return { ...w, link, beaSees };
  }

  test("a team-workspace task it links lists it to a teammate; with only private work, it stays hidden", async () => {
    const w = await privateWorld();
    expect(await w.beaSees()).toBe(false);
    // Ada's personal task is no evidence.
    await w.link("ct-7");
    expect(await w.beaSees()).toBe(false);
    await w.link("ct-7", "ct-8");
    expect(await w.beaSees()).toBe(true);
    const list = await w.t.query(pri.cliList, { api_token: BEA, team_id: w.acme });
    expect((list.priorities as any[]).map((r) => r.short_id)).toContain("pri-1");
  });

  test("an owner outside the rollout: team work is no evidence, as before", async () => {
    const w = await privateWorld({ flag: false });
    await w.link("ct-8");
    expect(await w.beaSees()).toBe(false);
  });
});

describe("its session, its notes and what the session read are its owner's alone", () => {
  /** Every read of a priority: the web and phone queries, the CLI's, and the pin line, as `who` reads them. */
  const SURFACES: Array<[string, (w: any, who: "ada" | "bea") => Promise<unknown>]> = [
    ["priorities.list", (w, who) => w.t.withIdentity({ subject: `${w[who]}|s` }).query(pri.list, {})],
    ["priorities.show", (w, who) => w.t.withIdentity({ subject: `${w[who]}|s` }).query(pri.show, { short_id: "pri-1" })],
    ["priorities.pinLine", (w, who) => w.t.withIdentity({ subject: `${w[who]}|s` }).query(pri.pinLine, { conversation_id: w.adaConv })],
    ["cast priorities ls", (w, who) => w.t.query(pri.cliList, { api_token: who === "ada" ? ADA : BEA, all: true })],
    ["cast priorities show", (w, who) => w.t.query(pri.cliShow, { api_token: who === "ada" ? ADA : BEA, short_id: "pri-1" })],
  ];

  for (const [surface, read] of SURFACES) {
    test(`${surface}: a teammate who reads the priority reads none of them`, async () => {
      const w = await world();
      const session = await w.seatSession();
      await w.t.run(async (ctx: any) => {
        await ctx.db.insert("priority_notes", { priority_id: w.p1, owner: w.ada, text: "secret note words", wake: false, source_kind: "session", source_conversation_id: w.adaConv, source_line: "secret line", created_at: NOW - 1_000 });
        await ctx.db.patch(w.p1, { notes_seen_at: 1234567, done_when: "ten people use it" });
      });
      const theirs = JSON.stringify(await read(w, "bea"));
      expect(theirs).toContain("pri-1");
      for (const secret of [String(session), "jx7pri1", "session_id", "notes_seen_at", "1234567", "secret note words", "secret line", "notes_since", "priority_session"]) expect(theirs).not.toContain(secret);
      // No surface hands even the owner the notes' raw fields; the owner's row names its session (the list's title opens it), and their `show` tells of the session and its notes.
      const mine = JSON.stringify(await read(w, "ada"));
      for (const raw of ["notes_seen_at", "1234567"]) expect(mine).not.toContain(raw);
      if (surface === "cast priorities show") for (const said of ["jx7pri1", "secret note words", "secret line"]) expect(mine).toContain(said);
    });
  }
});

describe("a priority the person creates by typing", () => {
  const create = (w: any, args: Record<string, unknown> = {}) => w.t.mutation(pri.cliCreate, { api_token: ADA, title: "Launch day", workspace: "team", team_id: w.acme, ...args });
  const briefOf = async (w: any, title: string): Promise<string> => {
    // By title: the fixture's pri-1 was inserted by hand, so the new one's short id can repeat it.
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), title)).first());
    const [brief] = await w.pendingTo(p.session_id);
    return brief.content;
  };

  test("its session's brief gives the person's latest typed line in the session they created it from", async () => {
    const w = await world();
    const res = await create(w, { conversation_id: "uuid-jx7ada1" });
    expect(res.error).toBeUndefined();
    expect(await briefOf(w, "Launch day")).toContain('Why it was started: Ada created it from session jx7ada1, after typing: "beta is done when ten people use it".');
  });

  test("from no session of theirs, or a turn a teammate drives, the brief says only that they created it", async () => {
    const w = await world();
    const bare = await create(w);
    expect(await briefOf(w, "Launch day")).toContain("Why it was started: Ada created it.\n");
    await w.t.run((ctx: any) => ctx.db.patch(w.adaConv, { last_turn_origin: "person", last_turn_by: w.bea }));
    const driven = await create(w, { title: "Launch night", conversation_id: "uuid-jx7ada1" });
    const brief = await briefOf(w, "Launch night");
    expect(brief).toContain("Why it was started: Ada created it.\n");
    expect(brief).not.toContain("ten people");
  });
});

describe("adoptPrioritySession", () => {
  const adopt = (w: any, args: Record<string, unknown>) => w.t.mutation((internal as any).prioritySessions.adoptPrioritySession, { priority: "pri-1", conversation: "jx7ada1", ...args });

  test("a dry run changes nothing; applied, the hand-started session becomes the priority's own, at person strength, and nothing is sent", async () => {
    const w = await world();
    expect(await adopt(w, {})).toMatchObject({ priority: "pri-1", conversation: "jx7ada1", adopted: false, dry_run: true });
    expect((await w.row()).session_id).toBeUndefined();
    expect(await adopt(w, { apply: true })).toMatchObject({ adopted: true, dry_run: false });
    expect((await w.row()).session_id).toBe(w.adaConv);
    const conv: any = await w.t.run((ctx: any) => ctx.db.get(w.adaConv));
    expect(conv).toMatchObject({ priority_id: w.p1, priority_set_by: "person" });
    expect(await w.pendingTo(w.adaConv)).toEqual([]);
    const starts: any[] = await w.t.run((ctx: any) => ctx.db.query("daemon_commands").collect());
    expect(starts).toEqual([]);
    // Idempotent: a second run finds it adopted.
    expect(await adopt(w, { apply: true })).toMatchObject({ adopted: false, already: true });
    // And a tell finds it running rather than starting another.
    expect((await w.tell(ADA, {})).session.state).toBe("running");
  });

  test("refuses a session the owner does not own, a dead one, a priority with another live session, and an owner outside the rollout", async () => {
    const w = await world();
    expect((await adopt(w, { conversation: "jx7bea1", apply: true })).error).toContain("not a session");
    await w.seatSession();
    expect((await adopt(w, { apply: true })).error).toContain("already has a live session");
    await w.t.run((ctx: any) => ctx.db.patch(w.adaConv, { ended_at: NOW }));
    expect((await adopt(w, { apply: true })).error).toContain("has ended");
    const off = await world({ flag: false });
    expect((await adopt(off, { apply: true })).error).toContain("not on");
    expect((await off.row()).session_id).toBeUndefined();
    expect((await w.row()).session_id).not.toBe(w.adaConv);
  });
});

describe("evaluating: the check and the done", () => {
  /** pri-1 run by its session, evaluating; a worker jx7wrk1 nested under the session. */
  async function evalWorld() {
    const w = await world();
    const session = await w.seatSession();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.p1, { status: "evaluating" });
      await ctx.db.insert("conversations", {
        user_id: w.ada, team_id: w.acme, agent_type: "claude_code", session_id: "uuid-jx7wrk1", short_id: "jx7wrk1", title: "worker",
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, team_visibility: "private", status: "active", parent_conversation_id: session, is_subagent: true,
      });
    });
    const checks = (): Promise<any[]> => w.t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes("wakeForCheck")));
    const check = (at: number, from = "uuid-jx7pri1") => w.t.mutation(pri.cliCheck, { api_token: ADA, short_id: "pri-1", at, conversation_id: from });
    const fire = (job: any) => w.t.mutation((internal as any).prioritySessions.wakeForCheck, job.args[0]);
    return { ...w, session, checks, check, fire };
  }

  test("check sets check_at, schedules the session's wake then, and a reschedule makes the earlier one a no-op", async () => {
    const w = await evalWorld();
    const first = NOW + 2 * DAY;
    const res = await w.check(first);
    expect(res.error).toBeUndefined();
    expect(res.check_at).toBe(first);
    const [job] = await w.checks();
    expect([job.scheduledTime, job.args[0].check_at]).toEqual([first, first]);
    await w.check(NOW + 3 * DAY);
    expect((await w.row()).check_at).toBe(NOW + 3 * DAY);
    expect(await w.fire(job)).toEqual({ woke: false });
    const [, later] = await w.checks();
    expect(await w.fire(later)).toEqual({ woke: true });
    const [m] = (await w.pendingTo(w.session)).filter((r) => r.content.includes("time to check"));
    expect(m.content).toContain("It is time to check whether its done condition is met");
  });

  test("a done or a return to active since makes a pending check a no-op; check is refused off evaluating and in the past", async () => {
    for (const leave of [{ status: "done" }, { status: "active", check_at: undefined }]) {
      const w = await evalWorld();
      await w.check(NOW + DAY);
      const [job] = await w.checks();
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, leave));
      expect(await w.fire(job)).toEqual({ woke: false });
      expect((await w.check(NOW + 2 * DAY)).error).toContain("only an evaluating priority");
    }
    const w = await evalWorld();
    expect((await w.check(NOW - DAY)).error).toContain("in the future");
  });

  test("a check ahead is its session's wake: setting it stamps the priority's hold, and its firing after the priority left evaluating takes it off", async () => {
    const w = await evalWorld();
    const kind = async () => (await w.t.run((ctx: any) => ctx.db.get(w.session))).parked_wake_kind ?? "none";
    expect(await kind()).toBe("none");
    await w.check(NOW + 2 * DAY);
    expect(await kind()).toBe("priority");
    const [job] = await w.checks();
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { status: "active", check_at: undefined }));
    expect(await w.fire(job)).toEqual({ woke: false });
    expect(await kind()).toBe("none");
  });

  test("done clears check_at", async () => {
    const w = await evalWorld();
    await w.check(NOW + DAY);
    await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7pri1" });
    expect(((r) => [r.status, r.status_set_by, r.check_at])(await w.row())).toEqual(["done", "session", undefined]);
  });

  test("its own session and a worker under it are refused done off evaluating; the person, and the session from evaluating, are not", async () => {
    for (const from of ["uuid-jx7pri1", "uuid-jx7wrk1"]) {
      const w = await evalWorld();
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { status: "active" }));
      const res = await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: from });
      expect(res.error).toBe("pri-1 isn't evaluating yet: its work is still in flight, or none of it has finished. A priority's session marks it done only from evaluating.");
      expect((await w.row()).status).toBe("active");
      // done --at goes the same way.
      expect((await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", at: NOW - DAY, conversation_id: from })).error).toContain("isn't evaluating yet");
    }
    // The person: from another session of theirs, from no session, and from the web, at any time.
    for (const done of [
      (w: any) => w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7ada1" }),
      (w: any) => w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1" }),
      (w: any) => w.t.withIdentity({ subject: w.ada }).mutation(pri.markDone, { short_id: "pri-1" }),
    ]) {
      const w = await evalWorld();
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { status: "active" }));
      await done(w);
      expect(((r) => [r.status, r.status_set_by])(await w.row())).toEqual(["done", "person"]);
    }
    // The person typing "it's done" in the priority's own session: that turn is theirs.
    {
      const w = await evalWorld();
      await w.t.run(async (ctx: any) => {
        await ctx.db.patch(w.p1, { status: "active" });
        const conv = await ctx.db.query("conversations").filter((q: any) => q.eq(q.field("session_id"), "uuid-jx7pri1")).first();
        await ctx.db.patch(conv._id, { last_turn_origin: "person" });
      });
      expect((await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7pri1" })).error).toBeUndefined();
      expect((await w.row()).status).toBe("done");
    }
    // Evaluating: its session may.
    const w = await evalWorld();
    expect((await w.t.mutation(pri.cliDone, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7wrk1" })).error).toBeUndefined();
    expect((await w.row()).status).toBe("done");
  });

  test("an evaluating priority is open: a note wakes its session, and restore says it is already open", async () => {
    const w = await evalWorld();
    expect((await w.tell(ADA, { wake: true })).delivered).toBe(true);
    expect((await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" })).error).toBe("pri-1 is already evaluating");
  });

  test("lists return it with its check, out of the ranking; cast priorities ls's open list includes it", async () => {
    const w = await evalWorld();
    await w.check(NOW + DAY);
    for (const args of [{ open: true }, {}]) {
      const row = (await w.t.query(pri.cliList, { api_token: ADA, team_id: w.acme, ...args })).priorities.find((r: any) => r.short_id === "pri-1");
      expect([row.status, row.rank, row.check_at]).toEqual(["evaluating", null, NOW + DAY]);
    }
    expect((await w.t.query(pri.cliList, { api_token: ADA, team_id: w.acme, status: "active" })).priorities.map((r: any) => r.short_id)).toEqual([]);
  });
});

describe("cast priorities set --goal", () => {
  test("stores the brief beside the done condition, refuses one over 100 characters, clears on empty, and the row carries it", async () => {
    const w = await world();
    await w.seatSession();
    const set = (args: Record<string, unknown>) => w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7pri1", ...args });
    expect(await set({ goal_brief: "  Ten teams use the beta weekly  ", done_when: "ten teams use the beta weekly for a month" })).toEqual({ short_id: "pri-1", goal_brief: "Ten teams use the beta weekly", done_when: "ten teams use the beta weekly for a month", goal_changed: true });
    expect((await set({ goal_brief: "x".repeat(101) })).error).toContain("at most 100 characters");
    expect((await w.row()).goal_brief).toBe("Ten teams use the beta weekly");
    for (const token of [ADA, BEA]) expect((await w.t.query(pri.cliShow, { api_token: token, short_id: "pri-1" })).goal_brief).toBe("Ten teams use the beta weekly");
    const own = (await w.t.query(pri.cliList, { api_token: ADA, team_id: w.acme })).priorities.find((r: any) => r.short_id === "pri-1");
    expect([own.goal_brief, own.done_when]).toEqual(["Ten teams use the beta weekly", "ten teams use the beta weekly for a month"]);
    // Only the brief: the done condition stays.
    expect(await set({ goal_brief: "" })).toEqual({ short_id: "pri-1", goal_brief: null });
    expect(((r) => [r.goal_brief, r.done_when])(await w.row())).toEqual([undefined, "ten teams use the beta weekly for a month"]);
    expect((await set({})).error).toContain("nothing to set");
  });
});

describe("a priority asleep holds its session asleep", () => {
  // Review of ct-112911: a snoozed or set-aside priority cancels its session's
  // looks, and its wake (the snooze's end, a restore) is a scheduled job or a
  // person's act that no row field showed, so the session's dormant pin fell
  // into Needs You after two hours.
  const HOUR = 3_600_000;
  async function asleepWorld() {
    const w = await world();
    const pinnedAt = NOW - 3 * HOUR;
    const session = await w.seatSession({ thread_state_status: "dormant", thread_state_at: pinnedAt, updated_at: pinnedAt, last_turn_origin: "machine" });
    const conv = (): Promise<any> => w.t.run((ctx: any) => ctx.db.get(session));
    const files = async () => placeConversationRow(await conv(), { agent_status: "dormant", is_idle: true }, false, null, NOW).bucket;
    const cli = (fn: any, args: Record<string, unknown> = {}) => w.t.mutation(fn, { api_token: ADA, short_id: "pri-1", ...args });
    return { ...w, session, conv, files, cli };
  }

  test("set aside files its dormant session under Sleeping, and a restore lets it fall back to its own pin", async () => {
    const w = await asleepWorld();
    expect(await w.files()).toBe("needs_input");
    expect((await w.cli(pri.cliSetAside)).error).toBeUndefined();
    expect((await w.conv()).parked_wake_kind).toBe("priority");
    expect(await w.files()).toBe("dormant");
    expect((await w.cli(pri.cliRestore)).error).toBeUndefined();
    expect((await w.conv()).parked_wake_kind ?? "none").toBe("none");
  });

  test("a snooze holds it until the snooze ends, and the end's wake takes the hold off", async () => {
    const w = await asleepWorld();
    const until = NOW + 2 * DAY;
    expect((await w.cli(pri.cliSnooze, { until })).error).toBeUndefined();
    expect((await w.conv()).parked_wake_kind).toBe("priority");
    expect(await w.files()).toBe("dormant");
    await w.t.mutation((internal as any).prioritySessions.wakeFromSnooze, { priority_id: w.p1, snoozed_until: until });
    expect((await w.conv()).parked_wake_kind ?? "none").toBe("none");
  });
});
