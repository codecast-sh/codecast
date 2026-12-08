// Priorities API reads (priorities.ts, priorityRead.ts, priorityHistory.ts):
// who reads a priority, what history counts and the pin line. A teammate's
// reads (order, caps, Start on their milestones, refs) are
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
import { CY_TOKEN, DAY, NOW, TOKEN, pri, rowsOf, world } from "./prioritiesWorld.testkit";

setDefaultTimeout(60_000);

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
        user_id: ada, workspace: ws, short_id: "pri-7", title: "Long done", summary: "", status: "done", steps: [],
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
    expect(shown.other_sessions).toHaveLength(50);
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

  test("show groups the mapped sessions under their steps", async () => {
    const { as, ada } = await world();
    const p = await as(ada).query(pri.show, { short_id: "PRI-1" });
    expect(p.steps.map((s: any) => [s.key, s.sessions.map((c: any) => c.short_id)])).toEqual([["s1", ["jx7pvt3"]], ["s2", ["jx7one1"]], ["s3", []]]);
    expect(p.other_sessions).toEqual([]);
  });

  test("every readable active row carries each step's sessions (state, mine, workflow, why), its plans, Looks done and pending corrections; a past one does not", async () => {
    const { t, as, ada, bea, acme, ws, p1, c1 } = await world();
    await t.run(async (ctx) => {
      const plan = (short_id: string, size: number, status = "active") => ctx.db.insert("plans", {
        user_id: ada, team_id: acme, workspace: ws, short_id, title: `Plan ${short_id}`, status, source: "human", created_at: NOW, updated_at: NOW,
        task_ids: [], progress: { total: size, done: 2, in_progress: 0, open: size - 2 },
      } as any);
      const small = await plan("pl-1075", 37);
      const big = await plan("pl-619", 140);
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW - 3_600_000, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
      } as any);
      const blocked = { thread_state_status: "blocked", thread_state_at: NOW, last_turn_at: NOW - 1000 };
      const hidden = await conv("jx7hid1", { is_private: true, team_visibility: "private" });
      const asks = await conv("jx7ask1", blocked);
      const run = await conv("jx7run1", { title: "Review · ct-901 tidy", is_subagent: true, parent_conversation_id: c1, inbox_killed_at: NOW });
      await conv("jx7prk1", { thread_state_status: "dormant", thread_state_at: NOW, last_turn_at: NOW - 1000 });
      // Bea's session works Ada's task and asks Bea something: it reads needs-you to Ada too, though it is not hers.
      const beas = await conv("jx7bea1", { ...blocked, user_id: bea });
      const task = (short_id: string, plan_id: Id<"plans"> | undefined, conversation_ids: Id<"conversations">[], status = "open") => ctx.db.insert("tasks", {
        user_id: ada, team_id: acme, workspace: ws, short_id, title: `Task ${short_id}`, status, plan_id, conversation_ids, created_at: NOW, updated_at: NOW,
      } as any);
      // A task's newest two sessions only: the private one is older.
      await task("ct-901", small, [hidden, asks, run]);
      await task("ct-902", small, [beas]);
      await task("ct-903", big, [], "done");
      const p = await ctx.db.get(p1);
      await ctx.db.patch(p1, { steps: [
        { ...p!.steps[0], refs: [{ kind: "task", id: "ct-901" }] },
        { ...p!.steps[1], refs: [{ kind: "task", id: "ct-902" }, { kind: "session", id: "jx7prk1" }] },
        { ...p!.steps[2], refs: [{ kind: "task", id: "ct-903" }] },
      ] } as any);
      await ctx.db.insert("priority_corrections", {
        user_id: ada, workspace: ws, priority_id: p1, step_key: "s2", text: "Session mapping is wrong", status: "pending", created_at: NOW,
        snapshot: { short_id: "pri-1", title: "Priority pri-1", summary: "", status: "active", steps: [] },
      } as any);
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const links = Object.fromEntries(row.links.map((l: any) => [l.key, l]));
    // s1: the session asking via its task first, the mapped one, the closed workflow run last.
    expect(links.s1.sessions.map((s: any) => [s.short_id, s.state, s.mine, s.workflow, s.why])).toEqual([
      ["jx7ask1", "needs_you", true, false, ["via ct-901"]],
      ["jx7pvt3", "idle", true, false, ["mapped"]],
      ["jx7run1", "killed", true, true, ["via ct-901"]],
    ]);
    // s2: Bea's blocked session reports needs-you, not Ada's, and ranks first: a teammate's ask reads as the viewer's own would.
    expect(links.s2.sessions.map((s: any) => [s.short_id, s.state, s.mine, s.why])).toEqual([
      ["jx7bea1", "needs_you", false, ["via ct-902"]],
      ["jx7prk1", "dormant", true, ["linked"]],
      ["jx7one1", "idle", true, ["mapped"]],
    ]);
    // Last activity to the 10 minutes, so a heartbeat leaves the answer as it was.
    for (const l of row.links) for (const s of l.sessions) expect(s.last_active_at % 600_000).toBe(0);
    // pl-1075 holds tasks from two of three task-bearing steps: the priority's plan; the 140-task pl-619 only "part of".
    expect(row.plan).toMatchObject({ short_id: "pl-1075", done: 2, total: 37 });
    expect(links.s1.plan).toBeNull();
    expect(links.s3.plan).toBeNull();
    expect(links.s3.part_of.map((p: any) => p.short_id)).toEqual(["pl-619"]);
    // s3 is open with its one task done; s1's task is open.
    expect([links.s1.looks_done, links.s3.looks_done]).toEqual([false, true]);
    expect([links.s1.correction_pending, links.s2.correction_pending]).toEqual([false, true]);
    expect(row.correction_pending).toBe(true);
    // A teammate's active row carries links as the owner's does, each session only if listed to them; a past row carries none.
    const [theirs] = await rowsOf(as(bea), { workspace: ws });
    const theirLinks = Object.fromEntries(theirs.links.map((l: any) => [l.key, l]));
    expect(theirLinks.s1.sessions.map((s: any) => [s.short_id, s.state, s.mine])).toEqual([["jx7ask1", "needs_you", false], ["jx7run1", "killed", false]]);
    expect(theirLinks.s2.sessions.map((s: any) => [s.short_id, s.state, s.mine])).toEqual([["jx7bea1", "needs_you", true], ["jx7prk1", "dormant", false], ["jx7one1", "idle", false]]);
    expect(theirs.plan).toMatchObject({ short_id: "pl-1075" });
    const past = (await rowsOf(as(ada), { workspace: ws })).find((r: any) => r.short_id === "pri-4");
    expect(past.links).toBeUndefined();
    // `show` (the page and the reference card) carries the same links and plan, on any priority the viewer can read.
    const shown = await as(ada).query(pri.show, { short_id: "pri-1" });
    expect(shown.links).toEqual(row.links);
    expect(shown.plan).toEqual(row.plan);
    expect(Array.isArray((await as(ada).query(pri.show, { short_id: "pri-4" })).links)).toBe(true);
    // A teammate reading the page learns of no correction waiting: corrections are the owner's alone.
    const beaShown = await as(bea).query(pri.show, { short_id: "pri-1" });
    expect(beaShown.links.map((l: any) => l.correction_pending)).toEqual([false, false, false]);
    expect(beaShown.correction_pending).toBe(false);
  });

  test("a milestone's capped sessions keep every live one: closed sessions are cut first, never a live workflow run", async () => {
    const { t, as, ada, acme, ws, p1, c1 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, priority_step_key: "s2", ...fields,
      } as any);
      // Six of the person's sessions, all closed and newer than the run.
      for (let i = 0; i < 6; i++) await conv(`jx7cl${i}`, { inbox_killed_at: NOW, updated_at: NOW - i * 1000 });
      // One live review a workflow ran, older than all of them.
      await conv("jx7rvw1", { title: "Review · ct-901 tidy", is_subagent: true, parent_conversation_id: c1, updated_at: NOW - DAY });
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const s2 = row.links.find((l: any) => l.key === "s2");
    const shown = s2.sessions.map((s: any) => s.short_id);
    // The live ones lead (the person's mapped session, then the run); the closed fill the rest, and the cut takes only closed ones.
    expect(shown.slice(0, 2)).toEqual(["jx7one1", "jx7rvw1"]);
    expect(shown).toHaveLength(6);
    expect(s2.sessions.slice(2).every((s: any) => s.state === "killed" || s.state === "done")).toBe(true);
    expect(s2.sessions_more).toBe(2);
  });

  test("the cap never cuts a live session: six old sleeping ones and the newest idle one are all sent", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, priority_step_key: "s2", ...fields,
      } as any);
      for (let i = 0; i < 6; i++) await conv(`jx7sl${i}`, { thread_state_status: "dormant", thread_state_at: NOW - (3 + i) * DAY, last_turn_at: NOW - (3 + i) * DAY, updated_at: NOW - (3 + i) * DAY });
      await conv("jx7new1", { updated_at: NOW });
      await conv("jx7cls1", { inbox_killed_at: NOW, updated_at: NOW - 1000 });
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const s2 = row.links.find((l: any) => l.key === "s2");
    const shown = s2.sessions.map((s: any) => s.short_id);
    for (const id of ["jx7new1", "jx7one1", ...Array.from({ length: 6 }, (_, i) => `jx7sl${i}`)]) expect(shown).toContain(id);
    // Eight live sessions fill past the six: the closed one is the only cut, and the only one counted as more.
    expect(shown).not.toContain("jx7cls1");
    expect(s2.sessions_more).toBe(1);
  });

  test("a session settled done reads closed only while the verdict is current: once it works again it is live", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, priority_step_key: "s2", ...fields,
      } as any);
      // Settled done, nothing since; and settled done a day ago, working again now.
      await conv("jx7setl", { settle_verdict: "done", settle_verdict_at: NOW, updated_at: NOW - 1000 });
      await conv("jx7agan", { settle_verdict: "done", settle_verdict_at: NOW - DAY, updated_at: NOW });
    });
    const [row] = await rowsOf(as(ada), { workspace: ws });
    const states = Object.fromEntries(row.links.find((l: any) => l.key === "s2").sessions.map((s: any) => [s.short_id, s.state]));
    expect(states.jx7setl).toBe("done");
    expect(states.jx7agan).toBe("idle");
  });

  test("show names the closed sessions one of whose commits reached main; not a closed one whose commits never did, nor a live one; the list never says", async () => {
    const { t, as, ada, acme, ws, p1 } = await world();
    const ids = await t.run(async (ctx) => {
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`,
        started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active",
        priority_id: p1, priority_step_key: "s2", ...fields,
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
    const sent = shown.links.find((l: any) => l.key === "s2").sessions.map((s: any) => s.conversation_id);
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

  test("history: a session no priority holds counts on the one priority whose milestones reach it, through a task or by name", async () => {
    const { t, as, ada, bea, acme, ws, p2, p3, c1, c2 } = await world();
    const lanesOf = async () => Object.fromEntries((await as(ada).query(pri.history, { days: 15, workspace: ws })).lanes.map((l: any) => [l.key, l.total]));
    const refs = (p: Id<"priorities">, r: Array<{ kind: string; id: string }>) => t.run((ctx) => ctx.db.patch(p, { steps: [{ key: "s1", title: "Step s1", tier: "critical", tier_set_by: "pass", refs: r, done: false }] } as any));
    await t.run(async (ctx) => {
      for (const [short_id, conversation_ids] of [["ct-1", [c2]], ["ct-2", [c1]]] as const) {
        await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, status: "done", conversation_ids, created_at: NOW, updated_at: NOW } as any);
      }
    });

    // jx7two2 worked ct-1, a task of pri-2's milestone: its typing leaves unassigned for pri-2.
    await refs(p2, [{ kind: "task", id: "ct-1" }]);
    expect(await lanesOf()).toEqual({ "pri-1": 2, "pri-2": 1 });
    // A teammate reading pri-2 counts it the same.
    const beasLanes = Object.fromEntries((await as(bea).query(pri.history, { days: 15 })).lanes.map((l: any) => [l.key, l.total]));
    expect(beasLanes).toEqual({ "pri-1": 2, "pri-2": 1 });
    // A milestone naming the session reaches it the same way.
    await refs(p2, [{ kind: "session", id: "jx7two2" }]);
    expect(await lanesOf()).toEqual({ "pri-1": 2, "pri-2": 1 });
    // Reached by two priorities, it counts in neither.
    await refs(p3, [{ kind: "task", id: "ct-1" }]);
    expect(await lanesOf()).toEqual({ "pri-1": 2, unassigned: 1 });
    // A session a priority holds stays there, whatever else reaches it.
    await refs(p3, [{ kind: "task", id: "ct-2" }]);
    expect((await lanesOf())["pri-1"]).toBe(2);
    expect((await lanesOf())["pri-3"]).toBeUndefined();
  });

  test("history: the viewer's least recently active priority still reaches its session, past the list's 40 linked", async () => {
    const { t, as, ada, acme, ws, p2, c2 } = await world();
    await t.run(async (ctx) => {
      await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id: "ct-1", title: "ct-1", status: "done", conversation_ids: [c2], created_at: NOW, updated_at: NOW } as any);
      await ctx.db.patch(p2, { last_active_at: NOW - 3 * DAY, steps: [{ key: "s1", title: "Step s1", tier: "critical", tier_set_by: "pass", refs: [{ kind: "task", id: "ct-1" }], done: false }] } as any);
      // 41 priorities of hers more recently active than pri-2.
      for (let i = 0; i < OWN_LINKED + 1; i++) {
        await ctx.db.insert("priorities", {
          user_id: ada, workspace: ws, short_id: `pri-${100 + i}`, title: `p${i}`, summary: "", status: "active", steps: [],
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
    const { t, as, ada, ws, p2, personal } = await world();
    for (const p of [p2, personal]) await t.run((ctx) => ctx.db.patch(p, { steps: [{ key: "s1", title: "Step s1", tier: "critical", tier_set_by: "pass", refs: [{ kind: "session", id: "jx7two2" }], done: false }] } as any));
    const totals = async (args: Record<string, unknown>) => Object.fromEntries((await as(ada).query(pri.history, { days: 15, ...args })).lanes.map((l: any) => [l.key, l.total]));
    // pri-2 (Acme) and pri-5 (personal) both reach jx7two2: it stays unassigned, read from Acme or from everywhere.
    expect(await totals({})).toEqual({ "pri-1": 2, unassigned: 1 });
    expect(await totals({ workspace: ws })).toEqual({ "pri-1": 2, unassigned: 1 });
  });

  test("history: a session is reached as its milestone plan's current one", async () => {
    const { t, as, ada, bea, acme, ws, p2, c2 } = await world();
    await t.run(async (ctx) => {
      const plan = await ctx.db.insert("plans", { user_id: ada, team_id: acme, workspace: ws, short_id: "pl-1", title: "Plan", goal: "g", status: "active", current_session_id: c2, created_at: NOW, updated_at: NOW } as any);
      for (const short_id of ["ct-9", "ct-10", "ct-11"]) {
        await ctx.db.insert("tasks", { user_id: ada, team_id: acme, workspace: ws, short_id, title: short_id, status: "open", ...(short_id === "ct-9" ? { plan_id: plan } : {}), created_at: NOW, updated_at: NOW } as any);
      }
      // The plan holds one milestone's tasks of three: that milestone's own plan, not the priority's.
      const step = (key: string, id: string) => ({ key, title: `Step ${key}`, tier: "critical", tier_set_by: "pass", refs: [{ kind: "task", id }], done: false });
      await ctx.db.patch(p2, { steps: [step("s1", "ct-9"), step("s2", "ct-10"), step("s3", "ct-11")] } as any);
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
          steps: [], first_seen_at: 1, last_active_at: NOW - 100 * DAY + i, done_at: NOW - 100 * DAY + i, pass_at: 1, created_at: 1, updated_at: 1,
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
      steps: [], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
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
    expect((await as(bea).query(pri.show, { short_id: "pri-1" })).steps.find((s: any) => s.key === "s2").sessions.map((s: any) => s.short_id)).toEqual(["jx7one1"]);
  });

  test("the pin line names the priority, its critical path and the session's step; null where the viewer cannot see the priority", async () => {
    const { as, ada, bea, cy, c1, c2, c4 } = await world();
    expect(await as(ada).query(pri.pinLine, { conversation_id: c1 })).toEqual({
      short_id: "pri-1", title: "Priority pri-1", rank: 1, critical_done: 1, critical_total: 2, step_title: "Step s2",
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
