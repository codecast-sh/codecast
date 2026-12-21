// Priorities API writes (priorities.ts, priorityWrite.ts): the owner's
// controls (a move, set aside, merge, corrections) that the pass
// must never override. The reads are priorities.test.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { PRIORITY_PASS_DAILY_USD } from "./priorityPassRun";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { teamFeatureOffMessage } from "./lib/teamFeatureGuard";
import { MILESTONES_GONE } from "@codecast/shared/contracts/priorities";
import type { Id } from "./_generated/dataModel";
import { addRefs, settleStatus } from "./lib/priorityLinks";
import { countSessionSend } from "./lib/sessionSendDaily";

setDefaultTimeout(60_000);

const pri = (api as any).priorities;
const TOKEN = "cc_test_priorities_ada";
const CY_TOKEN = "cc_test_priorities_cy";
const DAY = 86_400_000;
const NOW = Date.now();

/** A list answer's rows. */
const rowsOf = async (asUser: any, args: Record<string, unknown>) => (await asUser.query(pri.list, args)).priorities;

/**
 * Ada and Bea share team Acme (priorities on); Cy is in team Other. Ada is
 * also in team Off, where the feature is off. Ada owns every priority.
 */
async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    const cy = await ctx.db.insert("users", { name: "Cy" } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } } as any);
    const other = await ctx.db.insert("teams", { name: "Other", created_at: NOW, features: { priorities: true } } as any);
    const off = await ctx.db.insert("teams", { name: "Off", created_at: NOW } as any);
    for (const [u, team] of [[ada, acme], [bea, acme], [cy, other], [ada, off]] as const) {
      await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    }
    for (const [u, token] of [[ada, TOKEN], [cy, CY_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    }

    const ws = `team:${acme}`;
    const insertPriority = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id, title: `Priority ${short_id}`, summary: "", status: "active",
      refs: [], first_seen_at: NOW - 10 * DAY, last_active_at: NOW - DAY, pass_at: NOW, created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const p1 = await insertPriority("pri-1", { ai_rank: 1 });
    const p2 = await insertPriority("pri-2", { ai_rank: 2 });
    const p3 = await insertPriority("pri-3", { last_active_at: NOW - 2 * DAY });
    const p4 = await insertPriority("pri-4", { status: "done", done_at: NOW - DAY });
    const personal = await insertPriority("pri-5", { workspace: `user:${ada}`, ai_rank: 1 });
    const dark = await insertPriority("pri-6", { workspace: `team:${off}`, ai_rank: 1 });

    const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
    } as any);
    const c1 = await conv("jx7one1", { priority_id: p1 });
    const c2 = await conv("jx7two2", {});
    const c3 = await conv("jx7pvt3", { priority_id: p1, is_private: true, team_visibility: "private" });
    const c4 = await conv("jx7per4", { priority_id: personal });
    // A teammate reads a priority only through a session of it listed to the team: one each for pri-2..4.
    for (const [short_id, priority_id] of [["jx7two5", p2], ["jx7thr6", p3], ["jx7fou7", p4]] as const) await conv(short_id, { priority_id, updated_at: NOW - 2 * DAY });

    const send = async (user: Id<"users">, c: Id<"conversations">, timestamp: number, extra: Record<string, unknown> = {}) => {
      const message = await ctx.db.insert("messages", { conversation_id: c, role: "user", content: "x", timestamp } as any);
      await ctx.db.insert("user_sends", { user_id: user, team_id: acme, conversation_id: c, message_id: message, timestamp, words: 1, text: "x", clipped: false, ...extra } as any);
      if (!(extra.decision as any)?.picked) await countSessionSend(ctx, { user_id: user, conversation_id: c, timestamp });
    };
    await send(ada, c1, NOW - 60_000);
    await send(ada, c1, NOW - DAY);
    await send(ada, c2, NOW - 60_000);
    await send(ada, c1, NOW - 60_000, { decision: { question: "q", picked: true } });
    for (let i = 0; i < 3; i++) await send(bea, c1, NOW - 60_000);
    return { ada, bea, cy, acme, off, ws, p1, p2, p3, p4, personal, dark, c1, c2, c3, c4 };
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

describe("writes", () => {
  /** What each row stores of its rank: [short id, person_pos, ai_rank]. */
  const places = (t: any, ids: Id<"priorities">[]) => t.run(async (ctx: any) => Promise.all(ids.map(async (id) => {
    const p = await ctx.db.get(id);
    return [p.short_id, p.person_pos ?? null, p.ai_rank ?? null];
  })));

  const positions = async (as: any) => (await rowsOf(as, { status: "active" })).filter((r: any) => r.workspace.startsWith("team:")).map((r: any) => `${r.rank}:${r.short_id}`);

  test("a move places one priority between its neighbours and moves nothing else; the list and the pin line show the effective positions", async () => {
    const { t, as, ada, acme, p1, p2, p3, c1 } = await world();
    expect(await as(ada).mutation(pri.moveTo, { short_id: "pri-3", to: 1 })).toMatchObject({ short_id: "pri-3", rank: 1, rank_source: "person", person_pos: 0 });
    expect(await places(t, [p1, p2, p3])).toEqual([["pri-1", null, 1], ["pri-2", null, 2], ["pri-3", 0, null]]);
    expect(await positions(as(ada))).toEqual(["1:pri-3", "2:pri-1", "3:pri-2"]);
    expect((await rowsOf(as(ada), { workspace: `team:${acme}`, status: "active" })).map((r: any) => r.rank_source)).toEqual(["person", "ai", "ai"]);
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toMatchObject({ short_id: "pri-1", rank: 2 });
    // Past the end is the last position.
    expect(await t.mutation(pri.cliMove, { api_token: TOKEN, short_id: "pri-1", to: 99 })).toMatchObject({ short_id: "pri-1", rank: 3, person_pos: 3 });
    expect(await positions(as(ada))).toEqual(["1:pri-3", "2:pri-2", "3:pri-1"]);
    expect(await t.mutation(pri.cliMove, { api_token: TOKEN, short_id: "pri-4", to: 1 })).toEqual({ error: expect.stringContaining("only active priorities are ranked") });
    expect(await t.mutation(pri.cliMove, { api_token: TOKEN, short_id: "pri-2", to: 1.5 })).toEqual({ error: "a rank is a whole number from 1" });
  });

  test("in a group of 250, the list, the page, the pin line and a move read one order", async () => {
    const { t, as, ada, ws, c1 } = await world();
    // pri-1..pri-4 leave; 250 active ones, the pass's #1 the least recently active, so outside the newest 200.
    const ids = await t.run(async (ctx) => {
      for (const p of await ctx.db.query("priorities").collect()) await ctx.db.patch(p._id, { status: "quiet" } as any);
      const out: Id<"priorities">[] = [];
      for (let i = 0; i < 250; i++) {
        out.push(await ctx.db.insert("priorities", {
          user_id: ada, workspace: ws, short_id: `pri-${100 + i}`, title: `P${i}`, summary: "", status: "active", ai_rank: i + 1, refs: [],
          first_seen_at: 1, last_active_at: NOW - (250 - i) * 60_000, pass_at: 1, created_at: 1, updated_at: 1,
        } as any));
      }
      await ctx.db.patch(c1, { priority_id: out[249] });
      return out;
    });
    const listed = (await rowsOf(as(ada), { workspace: ws, status: "active" })) as any[];
    const last = listed.find((r) => r.short_id === "pri-349")!;
    expect(last.rank).toBe(250);
    expect((await as(ada).query(pri.show, { short_id: "pri-349" })).rank).toBe(250);
    expect((await as(ada).query(pri.pinLine, { conversation_id: c1 })).rank).toBe(250);
    // The pass's #1 is not listed (the newest 200 are), and still ranks first on its page.
    expect(listed.some((r) => r.short_id === "pri-100")).toBe(false);
    expect((await as(ada).query(pri.show, { short_id: "pri-100" })).rank).toBe(1);
    await as(ada).mutation(pri.moveTo, { short_id: "pri-349", to: 1 });
    expect((await as(ada).query(pri.show, { short_id: "pri-349" })).rank).toBe(1);
    expect((await as(ada).query(pri.show, { short_id: "pri-100" })).rank).toBe(2);
    void ids;
  });

  test("a merge, the person's or the pass's, moves every correction of the absorbed priority, however many", async () => {
    const { t, as, ada, ws, p1, p2, p3 } = await world();
    const correct = (priority_id: Id<"priorities">, n: number) => t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("priority_corrections", {
          user_id: ada, workspace: ws, priority_id, text: `fix ${i}`, status: "pending", created_at: NOW + i,
          snapshot: { short_id: "x", title: "x", summary: "", status: "active", refs: [] },
        } as any);
      }
    });
    const on = (id: Id<"priorities">) => t.run(async (ctx) => (await ctx.db.query("priority_corrections").withIndex("by_priority_created", (q) => q.eq("priority_id", id)).collect()).length);
    await correct(p2, 120);
    await as(ada).mutation(pri.merge, { short_id: "pri-2", into: "pri-1" });
    expect([await on(p2), await on(p1)]).toEqual([0, 120]);
    await correct(p3, 250);
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: ws, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [{ short_id: "pri-3", merged_into: "pri-1" }], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    expect([await on(p3), await on(p1)]).toEqual([0, 370]);
  });

  test("move up and move down step one place, renumbering only when a neighbour has no place; at the top it stays first", async () => {
    const { t, as, ada, p1, p2, p3 } = await world();
    await as(ada).mutation(pri.moveUp, { short_id: "pri-2" });
    expect(await positions(as(ada))).toEqual(["1:pri-2", "2:pri-1", "3:pri-3"]);
    expect(await places(t, [p1, p2, p3])).toEqual([["pri-1", null, 1], ["pri-2", 0, 2], ["pri-3", null, null]]);
    // Below pri-1 sits pri-3, which neither the person nor the pass placed: every place is renumbered in order.
    await as(ada).mutation(pri.moveDown, { short_id: "pri-2" });
    expect(await positions(as(ada))).toEqual(["1:pri-1", "2:pri-2", "3:pri-3"]);
    expect(await places(t, [p1, p2, p3])).toEqual([["pri-1", null, 1], ["pri-2", 2, 2], ["pri-3", null, 3]]);
    await as(ada).mutation(pri.moveUp, { short_id: "pri-1" });
    expect(await positions(as(ada))).toEqual(["1:pri-1", "2:pri-2", "3:pri-3"]);
  });

  test("a merge adds the absorbed priority's links to the survivor, once each, and moves its sessions there", async () => {
    const { t, as, ada, ws, p1, p2 } = await world();
    const two5 = await t.run(async (ctx) => {
      await ctx.db.patch(p1, { refs: [{ kind: "task", id: "ct-1", by: "pass" }] });
      await ctx.db.patch(p2, { refs: [{ kind: "task", id: "ct-1", by: "person" }, { kind: "task", id: "ct-2", by: "pass" }, { kind: "plan", id: "pl-1", by: "link" }] });
      return (await ctx.db.query("conversations").withIndex("by_short_id", (q) => q.eq("short_id", "jx7two5")).first())!._id;
    });
    await as(ada).mutation(pri.merge, { short_id: "pri-2", into: "pri-1" });
    const [into, from, session] = await t.run(async (ctx) => [await ctx.db.get(p1), await ctx.db.get(p2), await ctx.db.get(two5)] as const);
    expect(into!.refs).toEqual([{ kind: "task", id: "ct-1", by: "pass" }, { kind: "task", id: "ct-2", by: "pass" }, { kind: "plan", id: "pl-1", by: "link" }]);
    expect(from).toMatchObject({ status: "merged", merged_into: p1, status_set_by: "person" });
    expect(session!.priority_id).toBe(p1);
    expect((await rowsOf(as(ada), { workspace: ws })).map((r: any) => r.short_id)).not.toContain("pri-2");
  });

  test("before the backfill, a row that still holds milestones: its page lists their tasks, and a merge carries them", async () => {
    const { t, as, ada, acme, ws, p1, p2 } = await world();
    await t.run(async (ctx) => {
      for (const short_id of ["ct-2", "ct-3"]) await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1 } as any);
      await ctx.db.patch(p1, { refs: [] });
      await ctx.db.patch(p2, {
        refs: undefined,
        steps: [{ key: "s1", title: "Ship", tier: "critical", tier_set_by: "person", refs: [{ kind: "task", id: "ct-2" }, { kind: "task", id: "ct-3" }], done: false }],
        step_key_max: 1,
      } as any);
    });
    const page = await as(ada).query(pri.show, { short_id: "pri-2" });
    expect(page.items.filter((i: any) => i.kind === "task").map((i: any) => i.short_id).sort()).toEqual(["ct-2", "ct-3"]);
    await as(ada).mutation(pri.merge, { short_id: "pri-2", into: "pri-1" });
    expect((await t.run((ctx) => ctx.db.get(p1)))!.refs).toEqual([{ kind: "task", id: "ct-2", by: "person" }, { kind: "task", id: "ct-3", by: "person" }]);
  });

  test("a CLI released before milestones went is told they are gone, and nothing changes", async () => {
    const { t, p1 } = await world();
    const before = await t.run(async (ctx) => ctx.db.get(p1));
    expect(await t.mutation(pri.cliSetStepTier, { api_token: TOKEN, short_id: "pri-1", step_key: "s1", tier: "polish" })).toEqual({ error: MILESTONES_GONE });
    expect(await t.mutation(pri.cliMilestone, { api_token: TOKEN, short_id: "pri-1", step_key: "s1", done: true })).toEqual({ error: MILESTONES_GONE });
    expect(await t.run(async (ctx) => ctx.db.get(p1))).toEqual(before);
  });

  test("set aside leaves the ranking; restore brings it back as the pass's, after every ranked one", async () => {
    const { t, as, ada, p1, p2, p3 } = await world();
    await as(ada).mutation(pri.moveTo, { short_id: "pri-1", to: 1 });
    await as(ada).mutation(pri.setAside, { short_id: "pri-1" });
    expect(await places(t, [p1, p2, p3])).toEqual([["pri-1", null, null], ["pri-2", null, 2], ["pri-3", null, null]]);
    expect((await t.run(async (ctx) => ctx.db.get(p1)))!.status).toBe("set_aside");
    expect(await positions(as(ada))).toEqual(["1:pri-2", "2:pri-3"]);
    expect(await t.mutation(pri.cliRestore, { api_token: TOKEN, short_id: "pri-1" })).toMatchObject({ short_id: "pri-1", status: "active", rank: 2, rank_source: "ai", ai_rank: 3 });
    expect(await positions(as(ada))).toEqual(["1:pri-2", "2:pri-1", "3:pri-3"]);
    await expect(as(ada).mutation(pri.restore, { short_id: "pri-1" })).rejects.toThrow("pri-1 is already active");
    // Reopening one the pass marked done is the person's call: the pass keeps it open.
    expect(await t.mutation(pri.cliRestore, { api_token: TOKEN, short_id: "pri-4" })).toMatchObject({ short_id: "pri-4", status: "active", status_set_by: "person", done_at: null });
  });

  test("a quiet priority the person placed comes back to its place after other moves and a restore", async () => {
    const { t, as, ada, ws, p1, p2, p3 } = await world();
    // A, Q (quiet), B, C as the person placed them; R (done) restored last.
    await t.run(async (ctx) => {
      await ctx.db.patch(p1, { person_pos: 1, ai_rank: undefined });
      await ctx.db.patch(p2, { person_pos: 1.5, ai_rank: undefined, status: "quiet" });
      await ctx.db.patch(p3, { person_pos: 2 });
      await ctx.db.insert("priorities", {
        user_id: ada, workspace: ws, short_id: "pri-8", title: "C", summary: "", status: "active", person_pos: 3,
        refs: [], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
      } as any);
    });
    await t.mutation(pri.cliRestore, { api_token: TOKEN, short_id: "pri-4" });
    await as(ada).mutation(pri.moveTo, { short_id: "pri-8", to: 1 });
    await as(ada).mutation(pri.moveTo, { short_id: "pri-3", to: 4 });
    expect(await positions(as(ada))).toEqual(["1:pri-8", "2:pri-1", "3:pri-4", "4:pri-3"]);
    await t.run(async (ctx) => ctx.db.patch(p2, { status: "active" }));
    expect(await positions(as(ada))).toEqual(["1:pri-8", "2:pri-1", "3:pri-2", "4:pri-4", "5:pri-3"]);
  });

  test("snooze keeps the rank and the pass's status off it until it wakes; restore wakes it early", async () => {
    const { t, as, ada, p2 } = await world();
    const until = Date.now() + 2 * DAY;
    expect(await as(ada).mutation(pri.snooze, { short_id: "pri-2", until })).toMatchObject({ short_id: "pri-2", status: "active", snoozed_until: until });
    expect((await t.run(async (ctx) => ctx.db.get(p2)))!.ai_rank).toBe(2);
    await expect(as(ada).mutation(pri.snooze, { short_id: "pri-4", until })).rejects.toThrow("pri-4 is done; only an active priority sleeps");
    await expect(as(ada).mutation(pri.snooze, { short_id: "pri-2", until: Date.now() - 1 })).rejects.toThrow("a snooze ends in the future");
    const woke = await as(ada).mutation(pri.restore, { short_id: "pri-2" });
    expect(woke.snoozed_until).toBeUndefined();
    expect((await t.run(async (ctx) => ctx.db.get(p2)))!.ai_rank).toBe(2);
    // Stash ends a snooze; so does the CLI's null.
    await t.mutation(pri.cliSnooze, { api_token: TOKEN, short_id: "pri-2", until });
    await as(ada).mutation(pri.setAside, { short_id: "pri-2" });
    expect((await t.run(async (ctx) => ctx.db.get(p2)))!.snoozed_until).toBeUndefined();
  });

  test("close is done, unfinished; mark done clears it; restore and hide work on both", async () => {
    const { t, as, ada, p1 } = await world();
    expect(await as(ada).mutation(pri.close, { short_id: "pri-1" })).toMatchObject({ status: "done", status_set_by: "person", abandoned: true, rank: null });
    expect((await as(ada).mutation(pri.markDone, { short_id: "pri-1" })).abandoned).toBeUndefined();
    await t.mutation(pri.cliClose, { api_token: TOKEN, short_id: "pri-1" });
    expect(await as(ada).mutation(pri.archive, { short_id: "pri-1", archived: true })).toMatchObject({ archived: true, abandoned: true });
    // Hide leaves who holds the status alone: a done the pass set stays the pass's.
    expect(await as(ada).mutation(pri.archive, { short_id: "pri-4", archived: true })).toMatchObject({ archived: true, status_set_by: "pass" });
    await expect(as(ada).mutation(pri.archive, { short_id: "pri-2", archived: true })).rejects.toThrow("pri-2 is active; only a done priority is hidden from the timeline");
    const back = await as(ada).mutation(pri.restore, { short_id: "pri-1" });
    expect(back).toMatchObject({ status: "active" });
    expect(back.abandoned).toBeUndefined();
    expect(back.archived).toBeUndefined();
    expect((await t.run(async (ctx) => ctx.db.get(p1)))!.abandoned).toBeUndefined();
    // A restore restarts the quiet clock.
    expect((await t.run(async (ctx) => ctx.db.get(p1)))!.last_active_at).toBeGreaterThan(Date.now() - 60_000);
  });

  test("undo of a Close on a sleeping priority puts it back asleep, in its place", async () => {
    const { as, ada } = await world();
    const until = Date.now() + 2 * DAY;
    await as(ada).mutation(pri.snooze, { short_id: "pri-2", until });
    expect((await as(ada).mutation(pri.close, { short_id: "pri-2" })).snoozed_until).toBeUndefined();
    const back = await as(ada).mutation(pri.undoDone, { short_id: "pri-2", prior: { status: "active", ai_rank: 2, snoozed_until: until } });
    expect(back).toMatchObject({ status: "active", ai_rank: 2, snoozed_until: until });
    expect(back.abandoned).toBeUndefined();
  });

  test("a restore from set aside resumes it on its tasks, done when they are; the undo of the person's done settles it on its tasks", async () => {
    const { t, as, ada, acme, ws, p1, p2 } = await world();
    // Each priority's one critical task finished while the person held its status.
    await t.run(async (ctx) => {
      for (const [short_id, p] of [["ct-1", p1], ["ct-2", p2]] as const) {
        await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status: "done", closed_at: 42, created_at: 1, updated_at: 1 } as any);
        await ctx.db.patch(p, { refs: [{ kind: "task", id: short_id, by: "pass" }] });
      }
      await ctx.db.patch(p1, { status: "set_aside" });
    });
    expect(await as(ada).mutation(pri.restore, { short_id: "pri-1" })).toMatchObject({ status: "done", status_set_by: "pass", done_at: 42 });
    await as(ada).mutation(pri.markDone, { short_id: "pri-2" });
    expect(await as(ada).mutation(pri.undoDone, { short_id: "pri-2", prior: { status: "active", ai_rank: 2 } })).toMatchObject({ status: "done", done_at: 42 });
  });

  test("the undo of a Mark done on a status its priority session held gives it back to the session: its finished tasks do not settle it", async () => {
    const { t, as, ada, acme, ws, p2 } = await world();
    await t.run(async (ctx) => {
      await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id: "ct-2", title: "ct-2", task_type: "task", priority: "high", source: "human", status: "done", closed_at: 42, created_at: 1, updated_at: 1 } as any);
      await ctx.db.patch(p2, { refs: [{ kind: "task", id: "ct-2", by: "pass" }], status_set_by: "session" });
    });
    await as(ada).mutation(pri.markDone, { short_id: "pri-2" });
    const back = await as(ada).mutation(pri.undoDone, { short_id: "pri-2", prior: { status: "active", status_set_by: "session", ai_rank: 2 } });
    expect(back).toMatchObject({ status: "active", status_set_by: "session" });
  });

  test("a quiet priority restores in its own place, still the path's, its quiet clock started again", async () => {
    const { t, as, ada, p2 } = await world();
    await t.run(async (ctx) => ctx.db.patch(p2, { status: "quiet" }));
    const before = Date.now();
    expect(await as(ada).mutation(pri.restore, { short_id: "pri-2" })).toMatchObject({ status: "active", status_set_by: "pass", ai_rank: 2 });
    expect((await t.run((ctx) => ctx.db.get(p2)))!.last_active_at).toBeGreaterThanOrEqual(before);
  });

  test("a restored priority whose work was all done stays active until work linked since finishes it; a restored quiet one finishes when its last critical task closes", async () => {
    const { t, as, ada, acme, ws, p1, p2 } = await world();
    const ids = await t.run(async (ctx) => {
      const task = (short_id: string, status: string) => ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status, created_at: 1, updated_at: 1, ...(status === "done" ? { closed_at: 42 } : {}) } as any);
      const ids = { ct1: await task("ct-1", "done"), ct2: await task("ct-2", "open"), ct3: await task("ct-3", "open") };
      await ctx.db.patch(p1, { refs: [{ kind: "task", id: "ct-1", by: "pass" }] });
      await ctx.db.patch(p2, { refs: [{ kind: "task", id: "ct-3", by: "pass" }], status: "quiet" });
      return ids;
    });
    await as(ada).mutation(pri.markDone, { short_id: "pri-1" });
    // Its one critical task is done: restored, it stays active, and settling again changes nothing.
    expect(await as(ada).mutation(pri.restore, { short_id: "pri-1" })).toMatchObject({ status: "active", status_set_by: "person" });
    await t.run((ctx) => settleStatus(ctx, p1));
    expect((await t.run((ctx) => ctx.db.get(p1)))!.status).toBe("active");
    // A critical task linked since, then closed: that work finished it, as the path's.
    await t.run((ctx) => addRefs(ctx, p1, [{ kind: "task", id: "ct-2", by: "link" }]));
    expect((await t.run((ctx) => ctx.db.get(p1)))!.status).toBe("active");
    await t.run(async (ctx) => {
      await ctx.db.patch(ids.ct2, { status: "done", closed_at: 50 });
      await settleStatus(ctx, p1);
    });
    const finished = (await t.run((ctx) => ctx.db.get(p1)))!;
    expect([finished.status, finished.done_at, finished.status_set_by, finished.reopened_total]).toEqual(["done", 50, undefined, undefined]);

    // The quiet one comes back as the path's: its last critical task closing finishes it.
    await as(ada).mutation(pri.restore, { short_id: "pri-2" });
    await t.run(async (ctx) => {
      await ctx.db.patch(ids.ct3, { status: "done", closed_at: 60 });
      await settleStatus(ctx, p2);
    });
    expect(await t.run((ctx) => ctx.db.get(p2))).toMatchObject({ status: "done", done_at: 60 });
  });

  test("a set-aside priority restored with its critical work open finishes when that work closes; so does a person's active one restored before restores kept a baseline", async () => {
    const { t, as, ada, acme, ws, p1, p2 } = await world();
    const ids = await t.run(async (ctx) => {
      const ids: Id<"tasks">[] = [];
      for (const short_id of ["ct-1", "ct-2", "ct-3", "ct-4"]) ids.push(await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1 } as any));
      await ctx.db.patch(p1, { status: "set_aside", refs: ["ct-1", "ct-2", "ct-3"].map((id) => ({ kind: "task" as const, id, by: "pass" as const })), critical_done: 0, critical_total: 3 });
      // As main's restore of a quiet or pass-done priority left it: the person's, with no baseline.
      await ctx.db.patch(p2, { status_set_by: "person", refs: [{ kind: "task", id: "ct-4", by: "pass" }], critical_done: 0, critical_total: 1 });
      return ids;
    });
    expect(await as(ada).mutation(pri.restore, { short_id: "pri-1" })).toMatchObject({ status: "active", status_set_by: "pass" });
    await t.run(async (ctx) => {
      for (const [i, id] of ids.entries()) await ctx.db.patch(id, { status: "done", closed_at: 50 + i });
      await settleStatus(ctx, p1);
      await settleStatus(ctx, p2);
    });
    const [one, two] = await t.run(async (ctx) => [await ctx.db.get(p1), await ctx.db.get(p2)]);
    expect([one!.status, one!.done_at, two!.status, two!.done_at, two!.status_set_by]).toEqual(["done", 52, "done", 53, undefined]);
  });

  test("only the owner changes a priority", async () => {
    const { t, as, bea, p1 } = await world();
    await expect(as(bea).mutation(pri.moveTo, { short_id: "pri-1", to: 2 })).rejects.toThrow("pri-1 is Ada's priority; only they can change it");
    await expect(as(bea).mutation(pri.setAside, { short_id: "pri-1" })).rejects.toThrow("only they can change it");
    expect((await t.run(async (ctx) => ctx.db.get(p1)))!).toMatchObject({ status: "active", ai_rank: 1 });
  });

  test("with the feature off, writes and runs are refused", async () => {
    const { t, as, ada, off } = await world();
    const offMessage = teamFeatureOffMessage("priorities");
    await expect(as(ada).mutation(pri.moveTo, { short_id: "pri-6", to: 1 })).rejects.toThrow(offMessage);
    expect(await t.mutation(pri.cliSetAside, { api_token: TOKEN, short_id: "pri-6" })).toEqual({ error: offMessage });
    expect(await t.mutation(pri.cliRun, { api_token: TOKEN, team_id: off })).toEqual({ error: offMessage });
  });

  test("run refuses a team the caller is not in, and schedules nothing", async () => {
    const { t, acme } = await world();
    expect(await t.mutation(pri.cliRun, { api_token: CY_TOKEN, team_id: acme })).toEqual({ error: "you are not a member of that team" });
    expect(await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  test("run says why runNow would refuse, and schedules nothing", async () => {
    const { t, ada, acme, ws } = await world();
    await t.run(async (ctx) => ctx.db.insert("priority_pass_runs", {
      user_id: ada, workspace: ws, started_at: Date.now() - 90_000, finished_at: Date.now(), status: "ok", cursor_at: 0, model: "m", cost_usd: 0.1,
      counts: { created: 0, updated: 0, merged: 0, mapped_sessions: 0 },
    }));
    expect(await t.mutation(pri.cliRun, { api_token: TOKEN, team_id: acme })).toEqual({ error: "A pass ran here 2 minutes ago; run it again in 9 minutes." });
    await t.run(async (ctx) => ctx.db.insert("priority_pass_runs", {
      user_id: ada, workspace: ws, started_at: Date.now() - 60 * 60_000, finished_at: Date.now(), status: "ok", cursor_at: 0, model: "m", cost_usd: PRIORITY_PASS_DAILY_USD + 0.5,
      counts: { created: 0, updated: 0, merged: 0, mapped_sessions: 0 },
    }));
    await t.run(async (ctx) => { for (const r of await ctx.db.query("priority_pass_runs").collect()) if (r.cost_usd === 0.1) await ctx.db.delete(r._id); });
    expect(await t.mutation(pri.cliRun, { api_token: TOKEN, team_id: acme })).toEqual({ error: `Passes here spent today's $${PRIORITY_PASS_DAILY_USD.toFixed(2)}; the next one can run tomorrow.` });
    expect(await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  test("run schedules one pass for the caller in the workspace", async () => {
    const { t, ada, acme, ws } = await world();
    const res = await t.mutation(pri.cliRun, { api_token: TOKEN, team_id: acme });
    expect(res.scheduled).toEqual([ws]);
    // Ada has no pass yet: the note says the first catch-up reads oldest work first, over a few minutes.
    expect(res.note).toContain("results land in a few minutes");
    expect(res.note).toContain("oldest work first");
    const jobs = await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const run = jobs.filter((j: any) => j.name.includes("priorityPassRun"));
    expect(run.map((j: any) => [j.name, j.args[0]])).toEqual([["priorityPassRun:runNow", { user_id: ada, workspace: ws }]]);
    // The pass itself is priorityPassRun's to test; never let it reach a model from here.
    await t.run(async (ctx) => { for (const j of run) await ctx.scheduler.cancel(j._id); });
  });
});
