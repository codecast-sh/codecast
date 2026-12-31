// Priorities API reads (priorities.ts, priorityRead.ts, priorityHistory.ts):
// who reads a priority, what history counts and the pin line. A teammate's
// reads (order, caps, Start on their priorities, linked tasks and plans) are
// priorities.teammates.test.ts; the owner's controls are priorities.writes.test.ts.
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import { teamFeatureOffMessage } from "./lib/teamFeatureGuard";
import { HISTORY_SESSION_DAYS_CAP, OWN_LINKED } from "./priorityRead";
import { nextDailyPass } from "./priorityPassSweep";
import { countSessionSend } from "./lib/sessionSendDaily";
import { sessionListedToTeam, sessionSharedWithTeam } from "./lib/prioritySessionVisibility";
import type { Id } from "./_generated/dataModel";
import { orderItems } from "@codecast/shared/contracts/priorityDerive";
import { CY_TOKEN, DAY, NOW, TOKEN, holdClock, pri, rowsOf, world } from "./prioritiesWorld.testkit";

setDefaultTimeout(60_000);
holdClock();

describe("reads", () => {
  test("the owner and a teammate holding the workspace key see a priority; someone outside it does not", async () => {
    const { as, ada, bea, cy, ws } = await world();
    const mine = await rowsOf(as(ada), { workspace: ws });
    expect(mine.map((r: any) => r.short_id)).toEqual(["pri-1", "pri-2", "pri-3", "pri-4"]);
    expect(mine[0]).toMatchObject({ counts: { critical_done: 1, critical_total: 2 }, mine: true, owner: "Ada" });
    expect(mine[0].sessions.map((s: any) => s.short_id).sort()).toEqual(["jx7one1", "jx7pvt3"]);

    const teammate = await rowsOf(as(bea), { workspace: ws });
    expect(teammate.map((r: any) => r.short_id)).toEqual(["pri-1", "pri-2", "pri-3", "pri-4"]);
    expect(teammate[0].mine).toBe(false);
    // A private session stays its owner's, even when it serves a priority the teammate can read.
    expect(teammate[0].sessions.map((s: any) => s.short_id)).toEqual(["jx7one1"]);
    expect(await rowsOf(as(bea), {})).toHaveLength(4);

    expect(await rowsOf(as(cy), {})).toEqual([]);
    expect(await rowsOf(as(cy), { workspace: ws })).toEqual([]);
    expect(await as(cy).query(pri.show, { short_id: "pri-1" })).toBeNull();
    expect(await as(bea).query(pri.show, { short_id: "pri-5" })).toBeNull();
  });

  test("a list counts up to 50 of a priority's sessions and shows the three newest; old finished ones only with all or a status", async () => {
    const { t, as, ada, bea, ws, p1, acme } = await world();
    await t.run(async (ctx) => {
      for (let i = 0; i < 50; i++) {
        await ctx.db.insert("conversations", {
          user_id: ada, team_id: acme, agent_type: "claude_code", session_id: `more${i}`, short_id: `jx7mor${i}`, title: "more",
          started_at: NOW, updated_at: NOW - (i + 1) * DAY, message_count: 1, is_private: false, team_visibility: "full", status: "active", priority_id: p1,
        } as any);
      }
      await ctx.db.insert("priorities", {
        user_id: ada, workspace: ws, short_id: "pri-7", title: "Long done", summary: "", status: "done", refs: [],
        first_seen_at: NOW - 200 * DAY, last_active_at: NOW - 90 * DAY, done_at: NOW - 90 * DAY, pass_at: NOW, created_at: NOW, updated_at: NOW,
      } as any);
    });
    // 52 mapped: a list reads the newest 51, counts 50 of them and says there are more.
    const [first] = await rowsOf(as(ada), { workspace: ws });
    expect(first).toMatchObject({ session_count: 50, session_count_more: true });
    expect(first.sessions.map((s: any) => s.short_id)).toEqual(["jx7mor49", "jx7mor48", "jx7mor47"]);
    const shown = await as(ada).query(pri.show, { short_id: "pri-1" });
    // show reads every session but counts as the list does, so the two agree.
    expect(shown).toMatchObject({ session_count: 50, session_count_more: true });
    // A teammate counts among the newest four only: "4+", in the list and in show.
    const theirs = (await rowsOf(as(bea), { workspace: ws })).find((r: any) => r.short_id === "pri-1");
    expect(theirs).toMatchObject({ session_count: 4, session_count_more: true });
    expect(await as(bea).query(pri.show, { short_id: "pri-1" })).toMatchObject({ session_count: 4, session_count_more: true });
    // show lists every mapped session it read.
    expect(shown.sessions).toHaveLength(52);
    const ids = async (args: any) => (await rowsOf(as(ada), { workspace: ws, ...args })).map((r: any) => r.short_id);
    expect(await ids({})).not.toContain("pri-7");
    expect(await ids({ all: true })).toContain("pri-7");
    expect(await ids({ status: "done" })).toEqual(["pri-4", "pri-7"]);
  });

  test("the owner reads the pass's stored session count; a teammate, the sessions they can open; list and show agree", async () => {
    const { t, as, ada, bea, ws, p1 } = await world();
    await t.run(async (ctx) => ctx.db.patch(p1, { session_count: 120 }));
    const counts = async (who: Id<"users">) => {
      const [row] = await rowsOf(as(who), { workspace: ws });
      const shown = await as(who).query(pri.show, { short_id: "pri-1" });
      return [row.session_count, shown.session_count, row.sessions.map((s: any) => s.short_id)];
    };
    expect(await counts(ada)).toEqual([120, 120, ["jx7pvt3", "jx7one1"]]);
    // Bea cannot open Ada's private session: she counts the one she can.
    expect(await counts(bea)).toEqual([1, 1, ["jx7one1"]]);
  });

  test("a list says how far the viewer's pass lags and when the next one runs", async () => {
    const { t, as, ada, ws } = await world();
    const meta = async () => {
      const { behind_by_ms, next_pass_at } = await as(ada).query(pri.list, { workspace: ws });
      return { behind_by_ms, next_pass_at };
    };
    const before = await meta();
    expect(before.behind_by_ms).toBeNull();
    // Nothing asked for a pass: the next is the daily one.
    expect(before.next_pass_at).toBe(nextDailyPass(Date.now()));
    await t.run((ctx) => ctx.db.insert("priority_pass_runs", { user_id: ada, workspace: ws, started_at: NOW - 9 * 3_600_000, finished_at: NOW - 9 * 3_600_000, status: "ok", cursor_at: NOW - 8 * 3_600_000, model: "m", counts: { created: 0, updated: 0, merged: 0, mapped_sessions: 0 } }));
    expect(Math.floor((await meta()).behind_by_ms! / 3_600_000)).toBe(8);
    // A correction schedules one: the list says when it runs.
    const due = await t.mutation((internal as any).priorityPassSchedule.request, { user_id: ada, workspace: ws });
    expect(due).toBeGreaterThan(Date.now());
    expect((await meta()).next_pass_at).toBe(due);
    await t.run((ctx) => ctx.db.insert("priority_pass_runs", { user_id: ada, workspace: ws, started_at: Date.now(), finished_at: Date.now(), status: "running", cursor_at: NOW - 8 * 3_600_000, model: "m", counts: { created: 0, updated: 0, merged: 0, mapped_sessions: 0 } }));
    expect((await meta()).next_pass_at!).toBeLessThanOrEqual(Date.now());
    await t.run(async (ctx) => { for (const j of await ctx.db.system.query("_scheduled_functions").collect()) if (j.state.kind === "pending") await ctx.scheduler.cancel(j._id); });
  });

  test("turning the feature on starts that team's sweep at once", async () => {
    const { t, off } = await world();
    await t.mutation((internal as any).teamFeatures.setTeamFeatureInternal, { team_id: off, feature: "priorities", enabled: true });
    const jobs = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes("priorityPass")));
    expect(jobs.map((j: any) => [j.name, j.args[0]])).toEqual([["priorityPassSweep:sweepTeam", { team_id: off }]]);
    await t.run(async (ctx) => { for (const j of jobs) await ctx.scheduler.cancel(j._id); });
  });

  test("show carries every mapped session it reads", async () => {
    const { as, ada } = await world();
    const p = await as(ada).query(pri.show, { short_id: "PRI-1" });
    expect(p.sessions.map((c: any) => c.short_id).sort()).toEqual(["jx7one1", "jx7pvt3"]);
    expect(p.items.filter((i: any) => i.kind === "session").map((i: any) => i.short_id).sort()).toEqual(["jx7one1", "jx7pvt3"]);
  });

  test("a ref whose task or plan is outside the priority's workspace never shows to its owner, nor reaches a session for history: a task in a team they left, a plan of their personal workspace", async () => {
    const { t, as, ada, ws, p1, c2 } = await world();
    await t.run(async (ctx) => {
      const gone = await ctx.db.insert("teams", { name: "Gone", created_at: NOW, features: { priorities: true } } as any);
      await ctx.db.insert("tasks", { user_id: ada, team_id: gone, workspace: `team:${gone}`, short_id: "ct-gone", title: "Secret task", status: "open", priority: "high", task_type: "task", source: "human", conversation_ids: [c2], created_at: NOW, updated_at: NOW } as any);
      await ctx.db.insert("plans", { user_id: ada, workspace: `user:${ada}`, short_id: "pl-mine", title: "Private plan", status: "active", source: "human", task_ids: [], created_at: NOW, updated_at: NOW } as any);
      const row = await ctx.db.get(p1);
      await ctx.db.patch(p1, { refs: [...(row!.refs ?? []), { kind: "task", id: "ct-gone", by: "pass" }, { kind: "plan", id: "pl-mine", by: "pass" }] });
    });
    const shown = (items: any[]) => items.map((i: any) => i.short_id);
    const page = await as(ada).query(pri.show, { short_id: "pri-1" });
    expect(shown(page.items)).not.toContain("ct-gone");
    expect(shown(page.items)).not.toContain("pl-mine");
    const [row] = await rowsOf(as(ada), { workspace: ws });
    expect(shown(row.items)).not.toContain("ct-gone");
    expect(shown(row.items)).not.toContain("pl-mine");
    // jx7two2 worked ct-gone: pri-1's links do not reach it, so its typing stays unassigned.
    const lanes = Object.fromEntries((await as(ada).query(pri.history, { days: 15, workspace: ws })).lanes.map((l: any) => [l.key, l.total]));
    expect(lanes).toEqual({ "pri-1": 2, unassigned: 1 });
  });

  test("a session item carries the checkout it ran in (a worktree or subfolder its repository; none for home), to who started it alone, never for one filed from another workspace", async () => {
    const { t, as, ada, bea, acme, ws, p1, c1, c3 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: short_id,
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", priority_id: p1, ...fields,
      } as any);
      await ctx.db.patch(c1, { project_path: "/code/app/.codecast/worktrees/fix-x/web", git_root: "/code/app/.codecast/worktrees/fix-x" } as any);
      await ctx.db.patch(c3, { project_path: "/Users/ada" } as any);
      await conv("jx7sub1", { project_path: "/code/site/packages/web", git_root: "/code/site" });
      await conv("jx7acr1", { project_path: "/code/other", priority_set_by: "person", priority_across: true });
    });
    const folders = (row: any) => Object.fromEntries(row.items.filter((i: any) => i.kind === "session").map((i: any) => [i.short_id, i.folder ?? null]));
    const [row] = await rowsOf(as(ada), { workspace: ws });
    expect(folders(row)).toMatchObject({ jx7one1: "/code/app", jx7sub1: "/code/site", jx7pvt3: null, jx7acr1: null });
    expect(folders(await as(ada).query(pri.show, { short_id: "pri-1" }))).toMatchObject({ jx7one1: "/code/app" });
    const [theirs] = await rowsOf(as(bea), { workspace: ws });
    expect(folders(theirs).jx7one1).toBeNull();
  });

  test("a priority's items: a live owning session filed here stands for its task or plan, once; one filed elsewhere or nowhere, or a worker, never stands; done tasks stay, marked done; needs you, idle, unstarted, done", async () => {
    const { t, as, ada, bea, acme, ws, p1, c1, c3 } = await world();
    await t.run(async (ctx) => {
      const taskId = async (short_id: string) => (await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", short_id)).first())!._id;
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW - 3_600_000, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
      } as any);
      const task = (short_id: string, priority: string, status: string, updated_at: number) => ctx.db.insert("tasks", {
        short_id, title: `Task ${short_id}`, status, priority, task_type: "task", source: "human", user_id: ada, team_id: acme, workspace: ws, created_at: NOW, updated_at,
      } as any);
      const plan = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("plans", {
        user_id: ada, team_id: acme, workspace: ws, short_id, title: `Plan ${short_id}`, status: "active", source: "human", created_at: NOW, updated_at: NOW - 2 * 3_600_000,
        task_ids: [], progress: { total: 37, done: 2, in_progress: 0, open: 35 }, ...fields,
      } as any);
      await task("ct-4", "high", "in_progress", NOW);
      await task("ct-5", "medium", "open", NOW - 6 * DAY);
      await ctx.db.patch(c3, { updated_at: NOW - 30 * 60_000 });
      // ct-2's owner (the session `cast task start` bound), filed here, asks Ada something: it stands for ct-2.
      await conv("jx7ask1", { thread_state_status: "blocked", thread_state_at: NOW, last_turn_at: NOW - 1000, active_task_id: await taskId("ct-2"), priority_id: p1 });
      // ct-3's owner is a worker: it never stands, so ct-3 shows as itself.
      await conv("jx7wrk1", { is_subagent: true, parent_conversation_id: c1, active_task_id: await taskId("ct-3") });
      // ct-4's owner is jx7one1, already mapped here: it appears once, carrying ct-4.
      await ctx.db.patch(c1, { active_task_id: await taskId("ct-4") } as any);
      // ct-5's owner is closed: only a live session stands for its task.
      await conv("jx7old1", { inbox_killed_at: NOW, active_task_id: await taskId("ct-5") });
      // A worker mapped straight onto the priority is left off; a closed mapped session is kept, done.
      await conv("jx7run1", { is_subagent: true, parent_conversation_id: c1, priority_id: p1 });
      await conv("jx7cls1", { inbox_killed_at: NOW, priority_id: p1 });
      // pl-2's current session is live (dormant) but filed on no priority (nothing says Ada typed in it): pl-2 shows as itself. pl-1 has none.
      await plan("pl-1", {});
      await plan("pl-2", { current_session_id: await conv("jx7pln1", { thread_state_status: "dormant", thread_state_at: NOW, last_turn_at: NOW - 1000 }) });
      await ctx.db.patch(p1, { refs: [...["ct-1", "ct-2", "ct-3", "ct-4", "ct-5"].map((id) => ({ kind: "task", id, by: "pass" })), { kind: "plan", id: "pl-1", by: "person" }, { kind: "plan", id: "pl-2", by: "pass" }] } as any);
      await ctx.db.insert("priority_corrections", {
        user_id: ada, workspace: ws, priority_id: p1, text: "Session mapping is wrong", status: "pending", created_at: NOW,
        snapshot: { short_id: "pri-1", title: "Priority pri-1", summary: "", status: "active", refs: [] },
      } as any);
    });
    const shape = (i: any) => [i.kind, i.short_id, i.state, i.task ?? i.plan ?? null];
    const [row] = await rowsOf(as(ada), { workspace: ws });
    expect(row.items.map(shape)).toEqual([
      ["session", "jx7ask1", "needs_you", "ct-2"],
      ["session", "jx7one1", "idle", "ct-4"],
      ["session", "jx7pvt3", "idle", null],
      ["plan", "pl-1", "idle", null],
      ["plan", "pl-2", "idle", null],
      // Newest made first: ct-5 today, ct-3 five days ago (orderItems).
      ["task", "ct-5", "unstarted", null],
      ["task", "ct-3", "unstarted", null],
      ["session", "jx7cls1", "done", null],
      ["task", "ct-1", "done", null],
    ]);
    const item = (short_id: string) => row.items.find((i: any) => i.short_id === short_id);
    expect(item("jx7ask1")).toMatchObject({ session_state: "needs_you", mine: true, started_by_viewer: true });
    expect(item("jx7pln1")).toBeUndefined();
    expect(item("jx7cls1")).toMatchObject({ session_state: "killed" });
    expect(item("ct-1")).toMatchObject({ status: "done", priority: "high", critical: true, by: "pass" });
    expect(item("ct-3")).toMatchObject({ status: "open", priority: "low", critical: false });
    expect(item("pl-1")).toMatchObject({ status: "active", done: 2, total: 37, by: "person" });
    // Last activity to the 10 minutes, so a heartbeat leaves the answer as it was.
    for (const i of row.items) expect(i.last_active_at % 600_000).toBe(0);
    expect(row.counts).toEqual({ critical_done: 1, critical_total: 2 });
    expect(row.items_partial).toBeUndefined();
    expect(row.correction_pending).toBe(true);
    // `show` (the page and the reference card) carries the same items.
    const shown = await as(ada).query(pri.show, { short_id: "pri-1" });
    expect(shown.items).toEqual(row.items);
    // A teammate reads the same list, less what is not listed to them (the private session), none of it theirs, and no correction waiting.
    const [theirs] = await rowsOf(as(bea), { workspace: ws });
    expect(theirs.items.map(shape)).toEqual(row.items.map(shape).filter(([, id]: any) => id !== "jx7pvt3"));
    expect(theirs.items.filter((i: any) => i.kind === "session").every((i: any) => !i.mine && !i.started_by_viewer)).toBe(true);
    expect(theirs.correction_pending).toBe(false);
    expect((await as(bea).query(pri.show, { short_id: "pri-1" })).correction_pending).toBe(false);
    // A recently completed row carries its full items too: the Completed timeline opens it to its critical tasks.
    const past = (await rowsOf(as(ada), { workspace: ws })).find((r: any) => r.short_id === "pri-4");
    expect(past.status).toBe("done");
    expect(past.items_partial).toBeUndefined();
    expect(Array.isArray((await as(ada).query(pri.show, { short_id: "pri-4" })).items)).toBe(true);
    // Only a client's live verdict says working: it sorts between needs you and idle.
    const at = (state: string) => ({ state, last_active_at: 0 });
    expect(orderItems([at("done"), at("unstarted"), at("idle"), at("working"), at("needs_you")] as any).map((i: any) => i.state)).toEqual(["needs_you", "working", "idle", "unstarted", "done"]);
  });

  test("a plan whose current session is a worker shows as its lead: the session that made it or bound it, filed here and still bound to it, however many workers bound it since; one that moved on to another plan never stands", async () => {
    const { t, as, ada, acme, ws, p1, c1 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW - 3_600_000, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
      } as any);
      const plan = (short_id: string) => ctx.db.insert("plans", {
        user_id: ada, team_id: acme, workspace: ws, short_id, title: `Plan ${short_id}`, status: "active", source: "human", created_at: NOW, updated_at: NOW, task_ids: [],
      } as any);
      const pl3 = await plan("pl-3");
      const elsewhere = await plan("pl-4");
      const lead = await conv("jx7lead", { thread_state_status: "dormant", thread_state_at: NOW, last_turn_at: NOW - 1000, priority_id: p1, active_plan_id: pl3 });
      // A session filed here that bound pl-3 once, then moved to another plan: it no longer drives pl-3.
      const moved = await conv("jx7movd", { thread_state_status: "dormant", thread_state_at: NOW, last_turn_at: NOW - 1000, priority_id: p1, active_plan_id: elsewhere });
      // The newest bind, a worker building one of pl-3's tasks, took its current session over.
      const worker = await conv("jx7wrk2", { is_subagent: true, parent_conversation_id: c1, active_plan_id: pl3 });
      await ctx.db.patch(pl3, { created_from_conversation_id: lead, current_session_id: worker, session_ids: [lead, moved, worker] } as any);
      // pl-5 was made elsewhere; its lead (a handoff's successor) bound it before seven workers did, so only its filing here finds it.
      const pl5 = await plan("pl-5");
      const heir = await conv("jx7heir", { thread_state_status: "dormant", thread_state_at: NOW, last_turn_at: NOW - 1000, priority_id: p1, active_plan_id: pl5 });
      const workers = [];
      for (let i = 0; i < 7; i++) workers.push(await conv(`jx7w5x${i}`, { is_subagent: true, parent_conversation_id: c1, active_plan_id: pl5 }));
      await ctx.db.patch(pl5, { created_from_conversation_id: c1, current_session_id: workers[6], session_ids: [c1, heir, ...workers] } as any);
      await ctx.db.patch(p1, { refs: [{ kind: "plan", id: "pl-3", by: "pass" }, { kind: "plan", id: "pl-5", by: "pass" }] } as any);
    });
    const shown = await as(ada).query(pri.show, { short_id: "pri-1" });
    const ids = shown.items.map((i: any) => i.short_id);
    expect(ids).not.toContain("pl-3");
    expect(ids).not.toContain("jx7wrk2");
    expect(shown.items.find((i: any) => i.short_id === "jx7lead")).toMatchObject({ kind: "session", plan: "pl-3" });
    expect(shown.items.find((i: any) => i.short_id === "jx7movd")?.plan).toBeUndefined();
    expect(ids).not.toContain("pl-5");
    expect(shown.items.find((i: any) => i.short_id === "jx7heir")).toMatchObject({ kind: "session", plan: "pl-5" });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    expect(row.items.find((i: any) => i.short_id === "jx7lead")).toMatchObject({ kind: "session", plan: "pl-3" });
    expect(row.items.map((i: any) => i.short_id)).not.toContain("pl-3");
  });

  test("within a state, items sort by the age their row shows, newest first: a task by when it was made, a session by when it was last active", () => {
    const items = [
      { kind: "task", short_id: "ct-old", state: "unstarted", created_at: 1, last_active_at: 900 },
      { kind: "task", short_id: "ct-new", state: "unstarted", created_at: 500, last_active_at: 10 },
      { kind: "session", short_id: "jx7stale", state: "idle", last_active_at: 100 },
      { kind: "session", short_id: "jx7fresh", state: "idle", last_active_at: 800 },
      { kind: "plan", short_id: "pl-1", state: "idle", last_active_at: 400 },
    ];
    expect(orderItems(items as any).map((i: any) => i.short_id)).toEqual(["jx7fresh", "pl-1", "jx7stale", "ct-new", "ct-old"]);
  });

  test("a session settled done reads closed only while the verdict is current: once it works again it is live", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, ...fields,
      } as any);
      // Settled done, nothing since; and settled done a day ago, working again now.
      await conv("jx7setl", { settle_verdict: "done", settle_verdict_at: NOW, updated_at: NOW - 1000 });
      await conv("jx7agan", { settle_verdict: "done", settle_verdict_at: NOW - DAY, updated_at: NOW });
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const states = Object.fromEntries(row.items.map((i: any) => [i.short_id, i.state]));
    expect(states.jx7setl).toBe("done");
    expect(states.jx7agan).toBe("idle");
  });

  test("a closed session says it finished when its last word was done; one closed while blocked or mid-work does not", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW - 1000, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, ...fields,
      } as any);
      // Pinned done, then dismissed; settled done, then closed; pinned blocked, then dismissed; closed with no word.
      await conv("jx7pind", { thread_state_status: "done", thread_state_at: NOW - 1000, last_turn_at: NOW - 2000, inbox_dismissed_at: NOW });
      await conv("jx7setd", { settle_verdict: "done", settle_verdict_at: NOW, inbox_killed_at: NOW });
      await conv("jx7blkd", { thread_state_status: "blocked", thread_state_at: NOW - 1000, last_turn_at: NOW - 2000, inbox_dismissed_at: NOW });
      await conv("jx7bare", { inbox_killed_at: NOW });
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const of = (short_id: string) => row.items.find((i: any) => i.short_id === short_id);
    for (const id of ["jx7pind", "jx7setd"]) expect(of(id)).toMatchObject({ state: "done", session_state: "killed", finished: true });
    for (const id of ["jx7blkd", "jx7bare"]) {
      expect(of(id)).toMatchObject({ state: "done", session_state: "killed" });
      expect(of(id).finished).toBeUndefined();
    }
  });

  test("a closed session a machine woke out of sight stays closed; the person's own stash and a fire-and-forget birth hide do not read as closed", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    const closed = { inbox_closed_at: NOW, inbox_stashed_at: NOW, inbox_stash_hidden: true };
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW - 1000, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, ...fields,
      } as any);
      await conv("jx7wokn", { thread_state_status: "done", thread_state_at: NOW - 1000, last_turn_at: NOW - 2000, ...closed });
      await conv("jx7dorm", { parked_wake_kind: "wait", ...closed });
      await conv("jx7stsh", { ...closed, inbox_stashed_at: NOW + 1 });
      await conv("jx7born", { ...closed, fire_and_forget: true });
      await conv("jx7fclo", { ...closed, fire_and_forget: true, started_at: NOW - 1 });
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const of = (short_id: string) => row.items.find((i: any) => i.short_id === short_id);
    expect(of("jx7wokn")).toMatchObject({ state: "done", session_state: "killed", finished: true });
    // A fire-and-forget session the person closed even 1ms after its start is closed like any other.
    for (const id of ["jx7dorm", "jx7fclo"]) expect(of(id)).toMatchObject({ state: "done", session_state: "killed" });
    for (const id of ["jx7stsh", "jx7born"]) expect(of(id)).toMatchObject({ state: "idle", session_state: "idle" });
  });

  test("show names the closed sessions one of whose commits reached main; not a closed one whose commits never did, nor a live one; the list never says", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    const ids = await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, ...fields,
      } as any);
      const commit = (conversation_id: Id<"conversations">, sha: string, main_at?: number) => ctx.db.insert("commits", {
        conversation_id, sha, message: "m", author_name: "Ada", author_email: "a@x", timestamp: NOW, files_changed: 1, insertions: 1, deletions: 0, repository: "o/r",
        ...(main_at ? { main_at } : {}),
      } as any);
      const shipped = await conv("jx7ship", { inbox_killed_at: NOW });
      await commit(shipped, "aaa1", NOW - DAY);
      await commit(shipped, "aaa2");
      const kept = await conv("jx7kept", { inbox_killed_at: NOW });
      await commit(kept, "bbb1");
      const live = await conv("jx7live", {});
      await commit(live, "ccc1", NOW - DAY);
      return { shipped: String(shipped), kept: String(kept), live: String(live) };
    });
    const shown = await as(ada).query(pri.show, { short_id: "pri-1" });
    const sent = shown.items.filter((i: any) => i.kind === "session").map((i: any) => i.id);
    expect(sent).toEqual(expect.arrayContaining([ids.shipped, ids.kept, ids.live]));
    expect(shown.shipped_sessions).toEqual([ids.shipped]);
    const [row] = await rowsOf(as(ada), { workspace: ws });
    expect(row.shipped_sessions).toBeUndefined();
  });

  test("a message batch streaming into a mapped session leaves the list's answer as it was, teammate's view too", async () => {
    const { t, as, ada, bea, c1 } = await world();
    // Inside one 10-minute bucket, so the links' rounded last activity holds too.
    const bucket = Math.floor(NOW / 600_000) * 600_000;
    await t.run((ctx) => ctx.db.patch(c1, { updated_at: bucket + 1_000 }));
    const before = { ada: await as(ada).query(pri.list, {}), bea: await as(bea).query(pri.list, {}) };
    // What messages.ts addMessages patches on every batch.
    await t.run(async (ctx) => {
      const c = (await ctx.db.get(c1))!;
      await ctx.db.patch(c1, { updated_at: bucket + 2_000, message_count: c.message_count + 5 });
    });
    expect(await as(ada).query(pri.list, {})).toEqual(before.ada);
    expect(await as(bea).query(pri.list, {})).toEqual(before.bea);
    expect(before.ada.priorities.find((r: any) => r.short_id === "pri-1").sessions.map((s: any) => s.short_id)).toContain("jx7one1");
  });

  test("history names today's sessions no priority holds, for the No priority share", async () => {
    const { as, ada, ws } = await world();
    const res = await as(ada).query(pri.history, { days: 10, workspace: ws });
    expect(res.unassigned_today.map((s: any) => [s.short_id, s.title, s.count])).toEqual([["jx7two2", "Session jx7two2", 1]]);
  });

  test("history: the viewer's own priorities count their own typing, per priority and unassigned, never an option pick", async () => {
    const { as, ada, bea, ws } = await world();
    const res = await as(ada).query(pri.history, { days: 15, workspace: ws });
    expect(res.days).toHaveLength(15);
    const lanes = Object.fromEntries(res.lanes.map((l: any) => [l.key, l]));
    expect(lanes["pri-1"].total).toBe(2);
    expect(lanes["pri-1"].counts.at(-1) + lanes["pri-1"].counts.at(-2)).toBe(2);
    expect(lanes.unassigned.total).toBe(1);
    expect(res.lanes.map((l: any) => l.key)).toEqual(["pri-1", "unassigned"]);

    // Per session: the same counts, in sessions a lane holds (the unassigned session is not listed).
    const sum = (c: number[]) => c.reduce((a, b) => a + b, 0);
    expect(Object.keys(res.sessions)).toEqual(["jx7one1"]);
    expect(res.sessions.jx7one1).toHaveLength(15);
    expect(sum(res.sessions.jx7one1)).toBe(2);
    expect(res.lanes.some((l: any) => l.truncated)).toBe(false);
  });

  test("history: a session no priority holds counts on the one priority whose links reach it, through a task", async () => {
    const { t, as, ada, bea, acme, ws, p2, p3, c1, c2 } = await world();
    const lanesOf = async () => Object.fromEntries((await as(ada).query(pri.history, { days: 15, workspace: ws })).lanes.map((l: any) => [l.key, l.total]));
    const refs = (p: Id<"priorities">, ids: string[]) => t.run((ctx) => ctx.db.patch(p, { refs: ids.map((id) => ({ kind: "task" as const, id, by: "pass" as const })) }));
    await t.run(async (ctx) => {
      for (const [short_id, conversation_ids] of [["ct-11", [c2]], ["ct-12", [c1]]] as const) {
        await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, status: "done", conversation_ids, created_at: NOW, updated_at: NOW } as any);
      }
    });

    // jx7two2 worked ct-11, a task pri-2 links: its typing leaves unassigned for pri-2.
    await refs(p2, ["ct-11"]);
    expect(await lanesOf()).toEqual({ "pri-1": 2, "pri-2": 1 });
    // A teammate reading pri-2 counts it the same.
    const beasLanes = Object.fromEntries((await as(bea).query(pri.history, { days: 15 })).lanes.map((l: any) => [l.key, l.total]));
    expect(beasLanes).toEqual({ "pri-1": 2, "pri-2": 1 });
    // Reached by two priorities, it counts in neither.
    await refs(p3, ["ct-11"]);
    expect(await lanesOf()).toEqual({ "pri-1": 2, unassigned: 1 });
    // A session a priority holds stays there, whatever else reaches it.
    await refs(p3, ["ct-12"]);
    expect((await lanesOf())["pri-1"]).toBe(2);
    expect((await lanesOf())["pri-3"]).toBeUndefined();
  });

  test("history: the viewer's least recently active priority still reaches its session, past the list's 40 linked", async () => {
    const { t, as, ada, acme, ws, p2, c2 } = await world();
    await t.run(async (ctx) => {
      await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id: "ct-11", title: "ct-11", status: "done", conversation_ids: [c2], created_at: NOW, updated_at: NOW } as any);
      await ctx.db.patch(p2, { last_active_at: NOW - 3 * DAY, refs: [{ kind: "task", id: "ct-11", by: "pass" }] });
      // 41 priorities of hers more recently active than pri-2.
      for (let i = 0; i < OWN_LINKED + 1; i++) {
        await ctx.db.insert("priorities", {
          user_id: ada, workspace: ws, short_id: `pri-${100 + i}`, title: `p${i}`, summary: "", status: "active", refs: [],
          first_seen_at: NOW, last_active_at: NOW - i, pass_at: NOW, created_at: NOW, updated_at: NOW,
        } as any);
      }
    });
    for (const workspace of [ws, undefined]) {
      const lanes = Object.fromEntries((await as(ada).query(pri.history, { days: 15, ...(workspace ? { workspace } : {}) })).lanes.map((l: any) => [l.key, l.total]));
      expect([lanes["pri-2"], lanes.unassigned]).toEqual([1, undefined]);
    }
  });

  test("history: a priority in another workspace reaching the session counts in a workspace's read as in the all-workspace one", async () => {
    const { t, as, ada, acme, ws, p2, personal, c2 } = await world();
    // Each reaches it through a task of its own workspace: a priority reaches nothing through one outside it.
    await t.run(async (ctx) => {
      await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id: "ct-11", title: "ct-11", status: "open", conversation_ids: [c2], created_at: NOW, updated_at: NOW } as any);
      await ctx.db.insert("tasks", { user_id: ada, workspace: `user:${ada}`, short_id: "ct-12", title: "ct-12", status: "open", conversation_ids: [c2], created_at: NOW, updated_at: NOW } as any);
    });
    for (const [p, id] of [[p2, "ct-11"], [personal, "ct-12"]] as const) await t.run((ctx) => ctx.db.patch(p, { refs: [{ kind: "task", id, by: "pass" }] }));
    const totals = async (args: Record<string, unknown>) => Object.fromEntries((await as(ada).query(pri.history, { days: 15, ...args })).lanes.map((l: any) => [l.key, l.total]));
    // pri-2 (Acme) and pri-5 (personal) both reach jx7two2: it stays unassigned, read from Acme or from everywhere.
    expect(await totals({})).toEqual({ "pri-1": 2, unassigned: 1 });
    expect(await totals({ workspace: ws })).toEqual({ "pri-1": 2, unassigned: 1 });
  });

  test("history: a session is reached as a linked plan's current one", async () => {
    const { t, as, ada, bea, acme, ws, p2, c2 } = await world();
    await t.run(async (ctx) => {
      await ctx.db.insert("plans", { user_id: ada, team_id: acme, workspace: ws, short_id: "pl-1", title: "Plan", goal: "g", status: "active", current_session_id: c2, created_at: NOW, updated_at: NOW } as any);
      await ctx.db.patch(p2, { refs: [{ kind: "plan", id: "pl-1", by: "pass" }] });
    });
    for (const u of [ada, bea]) {
      expect(Object.fromEntries((await as(u).query(pri.history, { days: 15 })).lanes.map((l: any) => [l.key, l.total]))).toEqual({ "pri-1": 2, "pri-2": 1 });
    }
  });

  const membershipOf = (t: any, user: Id<"users">, team: Id<"teams">) =>
    t.run(async (ctx: any) => (await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", user)).collect()).find((m: any) => m.team_id === team)!._id);

  test("a teammate reads another's priorities only while the owner lists their sessions to the team", async () => {
    const { t, as, ada, bea, acme, c1 } = await world();
    const membership = await membershipOf(t, ada, acme);
    const seen = async () => ({
      list: (await rowsOf(as(bea), {})).map((r: any) => r.short_id),
      show: (await as(bea).query(pri.show, { short_id: "pri-1" }))?.short_id ?? null,
      pin: (await as(bea).query(pri.pinLine, { conversation_id: c1 }))?.short_id ?? null,
      history: (await as(bea).query(pri.history, {})).lanes.map((l: any) => l.key),
    });
    expect(await seen()).toEqual({ list: ["pri-1", "pri-2", "pri-3", "pri-4"], show: "pri-1", pin: "pri-1", history: ["pri-1"] });
    await t.run(async (ctx) => ctx.db.patch(membership, { visibility: "summary" }));
    expect((await seen()).show).toBe("pri-1");
    // Sharing only activity, or nothing, lists no session, so no priority either.
    for (const visibility of ["activity", "hidden"] as const) {
      await t.run(async (ctx) => ctx.db.patch(membership, { visibility }));
      expect(await seen()).toEqual({ list: [], show: null, pin: null, history: [] });
    }
    // The legacy account-wide setting hides them too.
    await t.run(async (ctx) => { await ctx.db.patch(membership, { visibility: "full" }); await ctx.db.patch(ada, { activity_visibility: "hidden" } as any); });
    expect(await seen()).toEqual({ list: [], show: null, pin: null, history: [] });
    // The owner always reads their own.
    expect((await rowsOf(as(ada), { workspace: `team:${acme}` })).map((r: any) => r.short_id)).toEqual(["pri-1", "pri-2", "pri-3", "pri-4"]);
  });

  test("history: a teammate's lane counts the owner's typing, each message only if they shared activity when they typed it", async () => {
    const { t, as, ada, bea, acme } = await world();
    // Bea typed 3 times in Ada's session; Ada's lane shows Ada's 2, never Bea's.
    const theirs = await as(bea).query(pri.history, { days: 15 });
    expect(theirs.lanes.map((l: any) => [l.key, l.total, l.owner])).toEqual([["pri-1", 2, "Ada"]]);
    expect(Object.keys(theirs.sessions)).toEqual(["jx7one1"]);
    // Ada was hidden until an hour ago: her message from a day ago is not counted.
    const membership = await membershipOf(t, ada, acme);
    await t.run(async (ctx) => ctx.db.patch(membership, { visibility: "full", visibility_history: [{ before: NOW - 3_600_000, visibility: "hidden" }] } as any));
    expect((await as(bea).query(pri.history, { days: 15 })).lanes.map((l: any) => [l.key, l.total])).toEqual([["pri-1", 1]]);
    // Hidden until a moment inside the quarter hour of her latest message: nothing counts, though she typed it after
    // the change and pri-1 still reads (counts are per quarter hour, so a change inside one fails closed).
    const quarter = Math.floor((NOW - 60_000) / (15 * 60_000)) * 15 * 60_000;
    await t.run(async (ctx) => ctx.db.patch(membership, { visibility_history: [{ before: quarter + 1, visibility: "hidden" }] } as any));
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).toContain("pri-1");
    expect((await as(bea).query(pri.history, { days: 15 })).lanes).toEqual([]);
    // Ada's own view is unchanged.
    expect((await as(ada).query(pri.history, { days: 15 })).lanes.find((l: any) => l.key === "pri-1").total).toBe(2);
    // Every session of her priorities began while she was hidden: none is listed, so Bea sees no priority of hers.
    await t.run(async (ctx) => ctx.db.patch(membership, { visibility_history: [{ before: Date.now() + 60_000, visibility: "hidden" }] } as any));
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).toEqual([]);
    expect((await as(bea).query(pri.history, { days: 15 })).lanes).toEqual([]);
  });

  test("an auto-shared session locked private: a teammate no longer lists it, counts it, or reads the priority through it", async () => {
    const { t, as, bea, c1 } = await world();
    await t.run(async (ctx) => ctx.db.patch(c1, { auto_shared: true }));
    const before = await rowsOf(as(bea), {});
    expect(before.find((r: any) => r.short_id === "pri-1").sessions.map((s: any) => s.short_id)).toEqual(["jx7one1"]);
    expect((await as(bea).query(pri.history, { days: 15 })).lanes.map((l: any) => [l.key, l.total])).toEqual([["pri-1", 2]]);
    // The policy team still names Acme (auto_shared), but the team may not read it now.
    await t.run(async (ctx) => ctx.db.patch(c1, { is_private: true, team_visibility: "private" }));
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).not.toContain("pri-1");
    expect((await as(bea).query(pri.history, { days: 15 })).lanes).toEqual([]);
    expect(await as(bea).query(pri.pinLine, { conversation_id: c1 })).toBeNull();
  });

  test("changing a mapped session's visibility flags its priority for a rewrite at once", async () => {
    const { t, as, bea, p1, c1 } = await world();
    await t.run(async (ctx) => {
      const conv = await ctx.db.get(c1);
      await patchConversationVisibility(ctx as any, conv as any, { is_private: true, team_visibility: "private" });
    });
    expect((await t.run((ctx) => ctx.db.get(p1)))?.needs_rewrite).toBe(true);
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).not.toContain("pri-1");
  });

  test("a priority that needs a rewrite is its owner's alone: no list row, show or pin line for a teammate", async () => {
    const { t, as, ada, bea, p1, c1 } = await world();
    await t.run(async (ctx) => ctx.db.patch(p1, { needs_rewrite: true }));
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).not.toContain("pri-1");
    expect(await as(bea).query(pri.show, { short_id: "pri-1" })).toBeNull();
    expect(await as(bea).query(pri.pinLine, { conversation_id: c1 })).toBeNull();
    expect((await rowsOf(as(ada), {})).map((r: any) => r.short_id)).toContain("pri-1");
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toMatchObject({ short_id: "pri-1" });
  });

  test("a member who left the team: their priorities there are read by nobody but them", async () => {
    const { t, as, ada, bea, acme } = await world();
    await t.run(async (ctx) => {
      const membership = (await ctx.db.query("team_memberships").withIndex("by_user_id", (q) => q.eq("user_id", ada)).collect()).find((m) => m.team_id === acme)!;
      await ctx.db.delete(membership._id);
    });
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).toEqual([]);
    expect((await as(bea).query(pri.history, { days: 15 })).lanes).toEqual([]);
  });

  test("the viewer's unassigned lane files a session by the workspace it counts in, not the team it was started under", async () => {
    const { t, as, ada, acme, c2 } = await world();
    const unassigned = async (workspace: string) => (await as(ada).query(pri.history, { days: 15, workspace })).lanes.find((l: any) => l.key === "unassigned")?.total ?? 0;
    expect([await unassigned(`team:${acme}`), await unassigned(`user:${ada}`)]).toEqual([1, 0]);
    await t.run(async (ctx) => ctx.db.patch(c2, { is_private: true, team_visibility: "private" }));
    expect([await unassigned(`team:${acme}`), await unassigned(`user:${ada}`)]).toEqual([0, 1]);
  });

  test("one history over every workspace splits as each workspace's own answer does: lanes name their workspace, unassigned is split by workspace", async () => {
    const { t, as, ada, acme, c2 } = await world();
    const check = async () => {
      const all = await as(ada).query(pri.history, { days: 15 });
      for (const workspace of [`team:${acme}`, `user:${ada}`]) {
        const one = await as(ada).query(pri.history, { days: 15, workspace });
        const own = (lanes: any[]) => lanes.filter((l) => l.short_id && l.owner === undefined).map((l) => [l.short_id, l.counts]);
        expect(own(all.lanes.filter((l: any) => l.workspace === workspace))).toEqual(own(one.lanes));
        expect(all.unassigned_by_workspace[workspace] ?? null).toEqual(one.lanes.find((l: any) => l.key === "unassigned")?.counts ?? null);
      }
      return all;
    };
    const all = await check();
    expect(all.lanes.find((l: any) => l.short_id === "pri-1").workspace).toBe(`team:${acme}`);
    expect(Object.keys(all.unassigned_by_workspace)).toEqual([`team:${acme}`]);
    // Locked private, the unassigned session counts in the personal workspace.
    await t.run(async (ctx) => ctx.db.patch(c2, { is_private: true, team_visibility: "private" }));
    expect(Object.keys((await check()).unassigned_by_workspace)).toEqual([`user:${ada}`]);
  });

  test("a workflow's run log counts in its team's workspace but is never listed to a teammate", () => {
    const conv = { user_id: "u1", team_id: "t1", is_private: false, team_visibility: "full", started_at: NOW } as any;
    const log = { ...conv, is_workflow_primary: true, workflow_run_id: "w1" };
    expect([sessionSharedWithTeam(conv, "t1", {}, { visibility: "full" }), sessionListedToTeam(conv, "t1", {}, { visibility: "full" })]).toEqual([true, true]);
    expect([sessionSharedWithTeam(log, "t1", {}, { visibility: "full" }), sessionListedToTeam(log, "t1", {}, { visibility: "full" })]).toEqual([true, false]);
  });

  test("the viewer's own are read newest first, at most 200 a status, and the list says when more were there", async () => {
    const { t, ada, ws, acme } = await world();
    await t.run(async (ctx) => {
      for (let i = 0; i < 201; i++) {
        await ctx.db.insert("priorities", {
          user_id: ada, workspace: ws, short_id: `pri-${300 + i}`, title: `Old ${i}`, summary: "", status: "done",
          refs: [], first_seen_at: 1, last_active_at: NOW - 100 * DAY + i, done_at: NOW - 100 * DAY + i, pass_at: 1, created_at: 1, updated_at: 1,
        } as any);
      }
    });
    const res = await t.query(pri.cliList, { api_token: TOKEN, status: "done", team_id: acme });
    const ids = res.priorities.map((r: any) => r.short_id);
    expect(res.own_truncated).toBe(true);
    expect(ids).toHaveLength(200);
    // pri-4 (done a day ago) and the newest old one are read; the oldest is the one left out.
    expect(ids).toContain("pri-4");
    expect(ids).toContain("pri-500");
    expect(ids).not.toContain("pri-300");
    expect((await t.query(pri.cliList, { api_token: TOKEN, status: "active", team_id: acme })).own_truncated).toBe(false);
  });

  test("a teammate's done priority shows for 60 days, older only with all or a status", async () => {
    const { t, as, bea, ws, p4 } = await world();
    await t.run(async (ctx) => ctx.db.patch(p4, { last_active_at: NOW - 90 * DAY, done_at: NOW - 90 * DAY }));
    const ids = async (args: any) => (await rowsOf(as(bea), { workspace: ws, ...args })).map((r: any) => r.short_id);
    expect(await ids({})).not.toContain("pri-4");
    expect(await ids({ all: true })).toContain("pri-4");
    expect(await ids({ status: "done" })).toEqual(["pri-4"]);
  });

  test("a co-owner of a session sees no pin line for a personal priority", async () => {
    const { t, as, ada, bea, c4 } = await world();
    await t.run(async (ctx) => ctx.db.insert("session_owners", { conversation_id: c4, user_id: bea, added_by: ada, added_at: NOW }));
    expect(await as(bea).query(pri.pinLine, { conversation_id: c4 })).toBeNull();
  });

  test("the pin line shows to a teammate the session is listed to at summary level", async () => {
    const { t, as, bea, c1 } = await world();
    await t.run(async (ctx) => ctx.db.patch(c1, { team_visibility: "summary" }));
    expect(await as(bea).query(pri.pinLine, { conversation_id: c1 })).toMatchObject({ short_id: "pri-1" });
  });

  test("the pin line names the priority's own plan, so a session bound to it shows the priority once", async () => {
    const { t, as, ada, acme, p1, c1 } = await world();
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toMatchObject({ short_id: "pri-1", plan_id: null });
    const plan = await t.run((ctx) => ctx.db.insert("plans", { short_id: "pl-1", title: "Spine", status: "active", user_id: ada, team_id: acme, workspace: `team:${acme}`, created_at: NOW, updated_at: NOW } as any));
    await t.run((ctx) => ctx.db.patch(p1, { plan_id: plan }));
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toMatchObject({ short_id: "pri-1", plan_id: String(plan) });
  });

  test("history: a teammate's lane skips messages in a session no longer visible to the team", async () => {
    const { t, as, bea, c1, p1, ada, acme } = await world();
    await t.run(async (ctx) => {
      await ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "s8", short_id: "jx7vis8", title: "still shared",
        started_at: NOW, updated_at: NOW - DAY, message_count: 1, is_private: false, team_visibility: "full", status: "active", priority_id: p1,
      } as any);
      await ctx.db.patch(c1, { is_private: true, team_visibility: "private" });
    });
    // pri-1 still reads (through the shared session), but Ada's typing in the now-private one is not counted.
    expect((await rowsOf(as(bea), {})).map((r: any) => r.short_id)).toContain("pri-1");
    expect((await as(bea).query(pri.history, { days: 15 })).lanes).toEqual([]);
  });

  /** `sessions` new sessions of `user`'s (on `priority`, when given), each typed in once on each of the last `days` days. */
  const typeDaily = (t: any, user: Id<"users">, acme: Id<"teams">, sessions: number, days: number, priority?: Id<"priorities">) => t.run(async (ctx: any) => {
    for (let s = 0; s < sessions; s++) {
      const sid = `jx7d${String(user).slice(-3)}${s}`;
      const conv = await ctx.db.insert("conversations", {
        user_id: user, team_id: acme, agent_type: "claude_code", session_id: sid, short_id: sid, title: sid,
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", ...(priority ? { priority_id: priority } : {}),
      } as any);
      for (let d = 0; d < days; d++) await countSessionSend(ctx, { user_id: user, conversation_id: conv, timestamp: NOW - 1_000 - d * DAY });
    }
  });

  test("history: with no teammates' lanes the viewer's read takes the whole budget, and a cut marks every visible lane of theirs", async () => {
    const { t, as, ada, bea, acme } = await world();
    // Ada typed in 80 more sessions every day: more session days than one history reads.
    await typeDaily(t, ada, acme, 80, 15);
    const res = await as(ada).query(pri.history, { days: 15, workspace: `team:${acme}` });
    // Newest first: the whole budget (nobody else's lanes share it), one typed message a session day, and the oldest days short.
    expect(res.lanes.map((l: any) => [l.key, l.truncated])).toEqual([["pri-1", true], ["pri-2", true], ["pri-3", true], ["pri-4", true], ["unassigned", true]]);
    expect(res.lanes.reduce((sum: number, l: any) => sum + l.total, 0)).toBe(HISTORY_SESSION_DAYS_CAP);
    const unassigned = res.lanes.find((l: any) => l.key === "unassigned").counts;
    expect(unassigned[0]).toBeLessThan(unassigned[14]);
    // Bea, who typed nothing, gives Ada's share the whole budget: still cut, and only Ada's lanes say so.
    const theirs = await as(bea).query(pri.history, { days: 15 });
    expect(theirs.lanes.map((l: any) => [l.key, l.total, l.truncated])).toEqual([["pri-1", 2, true], ["pri-2", 0, true], ["pri-3", 0, true], ["pri-4", 0, true]]);
  });

  test("history: many sharing teammates split what the viewer leaves, never past the budget", async () => {
    const { t, as, ada, bea, acme, ws, p1 } = await world();
    const dee = await t.run(async (ctx) => {
      const dee = await ctx.db.insert("users", { name: "Dee" } as any);
      await ctx.db.insert("team_memberships", { user_id: dee, team_id: acme, role: "member", joined_at: 1 } as any);
      return dee;
    });
    const p20 = await t.run((ctx) => ctx.db.insert("priorities", {
      user_id: dee, workspace: ws, short_id: "pri-20", title: "Dee's", summary: "", status: "active",
      refs: [], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
    } as any));
    // Ada and Dee each typed in 50 sessions of a priority every day: more than their share.
    await typeDaily(t, ada, acme, 50, 15, p1);
    await typeDaily(t, dee, acme, 50, 15, p20);
    const res = await as(bea).query(pri.history, { days: 15 });
    const lane = (key: string) => res.lanes.find((l: any) => l.key === key);
    // Bea's own read used 1 session day; the two teammates split the rest evenly. Ada's share holds today's
    // jx7two2, which no priority holds, so it counts nowhere Bea can see.
    const share = Math.floor((HISTORY_SESSION_DAYS_CAP - 1) / 2);
    expect([lane("pri-1").total, lane("pri-1").truncated, lane("pri-20").total, lane("pri-20").truncated]).toEqual([share - 1, true, share, true]);
    expect(res.lanes.reduce((sum: number, l: any) => sum + l.total, 0)).toBeLessThanOrEqual(HISTORY_SESSION_DAYS_CAP);
  });

  test("a priority someone cannot see answers the same whether or not its feature is on", async () => {
    const { t } = await world();
    expect(await t.query(pri.cliShow, { api_token: CY_TOKEN, short_id: "pri-6" })).toEqual({ error: "no priority pri-6 you can see" });
    expect(await t.query(pri.cliShow, { api_token: CY_TOKEN, short_id: "pri-1" })).toEqual({ error: "no priority pri-1 you can see" });
  });

  test("a teammate sharing summaries sees the sessions of a priority, its count and its chips", async () => {
    const { t, as, bea, c1 } = await world();
    await t.run(async (ctx) => ctx.db.patch(c1, { team_visibility: "summary" }));
    const [row] = await rowsOf(as(bea), {});
    expect(row).toMatchObject({ short_id: "pri-1", session_count: 1 });
    expect(row.sessions.map((s: any) => s.short_id)).toEqual(["jx7one1"]);
    expect((await as(bea).query(pri.show, { short_id: "pri-1" })).items.filter((i: any) => i.kind === "session").map((i: any) => i.short_id)).toEqual(["jx7one1"]);
  });

  test("the pin line names the priority and its critical path; null where the viewer cannot see the priority", async () => {
    const { as, ada, bea, cy, c1, c2, c4 } = await world();
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toEqual({
      short_id: "pri-1", title: "Priority pri-1", rank: 1, critical_done: 1, critical_total: 2, plan_id: null,
    });
    expect(await as(bea).query(pri.pinLine, { conversation_id: c1 })).toMatchObject({ short_id: "pri-1" });
    expect(await as(ada).query(pri.pinLine, { conversation_id: c2 })).toBeNull();
    // Bea can open the session, but its priority lives in Ada's personal workspace.
    expect(await as(ada).query(pri.pinLine, { conversation_id: c4 })).toMatchObject({ short_id: "pri-5" });
    expect(await as(bea).query(pri.pinLine, { conversation_id: c4 })).toBeNull();
    expect(await as(cy).query(pri.pinLine, { conversation_id: c1 })).toBeNull();
  });

  test("with the feature off for a workspace, nothing there reads", async () => {
    const { t, as, ada, off, dark, c1 } = await world();
    expect(await rowsOf(as(ada), { workspace: `team:${off}` })).toEqual([]);
    expect((await rowsOf(as(ada), {})).map((r: any) => r.short_id)).not.toContain("pri-6");
    expect(await as(ada).query(pri.show, { short_id: "pri-6" })).toBeNull();
    expect(await t.query(pri.cliShow, { api_token: TOKEN, short_id: "pri-6" })).toEqual({ error: teamFeatureOffMessage("priorities") });
    await t.run(async (ctx) => ctx.db.patch(c1, { priority_id: dark }));
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toBeNull();
    const offHistory = await as(ada).query(pri.history, {});
    expect(offHistory.lanes.map((l: any) => l.key)).toEqual(["unassigned"]);
    expect(offHistory.sessions).toEqual({});
  });
});
