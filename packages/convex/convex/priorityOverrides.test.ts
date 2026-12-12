// The person's overrides and corrections, end to end (priorities.ts writes
// them, priorityPassRun applyPlan holds them): each override is made, then a
// pass runs whose reply tries to undo it, and the override holds. A plan
// written straight to applyPlan shows the hold is in code, not in the prompt.
// A correction reaches the next pass's prompt and turns applied when it
// succeeds.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { H, pass, proposal, stubModel, world } from "./priorityPassRun.testkit";
import { PRIORITY_PASS_CAPS } from "./lib/priorityPass";

setDefaultTimeout(60_000);

const model = stubModel();
const pri = (api as any).priorities;

type World = Awaited<ReturnType<typeof world>>;
const as = (w: World, user: Id<"users">) => w.t.withIdentity({ subject: `${user}|session` });
const run = async (w: World) => {
  const r = await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
  expect(r.status).toBe("ok");
  return r;
};
/** Lands after the last pass, just under its cursor: the overlap reads it (LATE_MARGIN_MS, OVERLAP_MS). */
const late = () => Date.now() - 7 * 60_000;
const byShort = async (w: World, short_id: string) => (await w.priorities()).find((p: any) => p.short_id === short_id)!;
const plan = (over: Record<string, unknown>) => ({ creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [], ...over });
const apply = (w: World, over: Record<string, unknown>) =>
  w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan: plan(over) });

const steps = [
  { key: "s1", title: "Grader faults under 10%", tier: "critical", refs: [{ kind: "session", id: "jx7team" }] },
  { key: "s2", title: "Ship the grader", tier: "critical", refs: [] },
  { key: "s3", title: "Docs", tier: "polish", refs: [] },
];

/** Ana's first pass: pri-1, holding jx7team. */
async function seeded() {
  const w = await world();
  await w.send(w.ana, w.teamConv, w.now - 3 * H, "get grader faults under ten percent");
  model.reply = () => JSON.stringify({ priorities: [proposal({ steps })], unassigned: [] });
  await run(w);
  return w;
}

/** An open high task of Ana's in the team workspace (critical: it holds a priority that links it). */
const openTask = (w: World, short_id: string) => w.t.run((ctx) => ctx.db.insert("tasks", {
  user_id: w.ana, team_id: w.acme, workspace: w.team, short_id, title: short_id, task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1,
} as any));

/** pri-2 "Auth", inserted straight (no pass), linking ct-20. */
const insertAuth = (w: World, fields: Record<string, unknown> = {}) => w.t.run(async (ctx) => {
  await ctx.db.insert("tasks", {
    user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "ct-20", title: "Auth rewrite", task_type: "task", priority: "high", source: "human", status: "open", created_at: 1, updated_at: 1,
  } as any);
  return ctx.db.insert("priorities", {
    user_id: w.ana, workspace: w.team, short_id: "pri-2", title: "Auth", summary: "", status: "active", ai_rank: 2, refs: [{ kind: "task", id: "ct-20", by: "pass" }],
    first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0, ...fields,
  } as any);
});

describe("priority overrides survive the next pass", () => {
  test("a sleeping priority keeps its status when the reply says quiet or done, and the pass may move it again once it wakes", async () => {
    const w = await seeded();
    await as(w, w.ana).mutation(pri.snooze, { short_id: "pri-1", until: Date.now() + 2 * 24 * H });
    await w.send(w.ana, w.oldConv, late(), "unrelated work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", status: "quiet", steps })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-1")).toMatchObject({ status: "active" });
  });

  test("a sleeping priority is never merged away by the pass", async () => {
    const w = await seeded();
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Second", steps: [{ title: "Other", tier: "critical", refs: [] }], sessions: [{ session: "jx7old" }] })], unassigned: [] });
    await w.send(w.ana, w.oldConv, late(), "other work");
    await run(w);
    await as(w, w.ana).mutation(pri.snooze, { short_id: "pri-1", until: Date.now() + 2 * 24 * H });
    await w.send(w.ana, w.oldConv, late(), "more other work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-2", title: "Second", merges: ["pri-1"], steps: [], sessions: [] })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-1")).toMatchObject({ status: "active" });
  });

  test("done by the person stays done when the reply says active, and is never merged away", async () => {
    const w = await seeded();
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Second", steps: [{ title: "Other", tier: "critical", refs: [] }], sessions: [{ session: "jx7old" }] })], unassigned: [] });
    await w.send(w.ana, w.oldConv, late(), "other work");
    await run(w);
    const row = await as(w, w.ana).mutation(pri.markDone, { short_id: "pri-1" });
    expect(row).toMatchObject({ status: "done", status_set_by: "person", rank: null, person_pos: null, ai_rank: null });

    await w.send(w.ana, w.teamConv, late(), "more grader work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", status: "active" }), proposal({ short_id: "pri-2", title: "Second", merges: ["pri-1"], steps: [], sessions: [] })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-1")).toMatchObject({ status: "done", status_set_by: "person" });

    // Restoring a done the person set hands the status back to the pass.
    expect(await as(w, w.ana).mutation(pri.restore, { short_id: "pri-1" })).toMatchObject({ status: "active", status_set_by: "pass" });
  });

  test("a merge by the person carries its links, sessions and corrections, and the pass does not bring it back", async () => {
    const w = await seeded();
    await w.send(w.ana, w.oldConv, late(), "other work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Second", steps: [{ title: "Other", tier: "critical", refs: [] }], sessions: [{ session: "jx7old" }] })], unassigned: [] });
    await run(w);
    await openTask(w, "ct-9");
    await w.t.run(async (ctx) => {
      const p2 = (await ctx.db.query("priorities").collect()).find((p) => p.short_id === "pri-2")!;
      await ctx.db.patch(p2._id, { refs: [{ kind: "task", id: "ct-9", by: "pass" }] });
    });
    const me = as(w, w.ana);
    await me.mutation(pri.correct, { short_id: "pri-2", text: "This is part of the grader work" });
    const into = await me.mutation(pri.merge, { short_id: "pri-2", into: "pri-1" });
    // The absorbed priority's task is the survivor's now, and holds it open.
    expect(await byShort(w, "pri-1")).toMatchObject({ refs: [{ kind: "task", id: "ct-9", by: "pass" }], status: "active", critical_done: 0, critical_total: 1 });
    expect(await w.conversation(w.oldConv)).toMatchObject({ priority_id: into._id });
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "merged", status_set_by: "person", merged_into: into._id });
    const shown = await me.query(pri.show, { short_id: "pri-1" });
    expect(shown.items.filter((i: any) => i.kind === "task").map((i: any) => i.short_id)).toEqual(["ct-9"]);
    expect(shown.counts).toEqual({ critical_done: 0, critical_total: 1 });
    expect(shown.corrections).toMatchObject([{ text: "This is part of the grader work", status: "pending" }]);
    expect(await me.query(pri.show, { short_id: "pri-2" })).toBeNull();

    // A pass that read before the merge and still names pri-2 writes nothing to it.
    const counts = await apply(w, { updates: [{ short_id: "pri-2", patch: { status: "active", title: "Back" } }], sessions: [{ session: "jx7old", priority: "pri-2", step_key: null }] });
    expect(counts).toMatchObject({ updated: 0, mapped_sessions: 0 });
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "merged", title: "Second" });
    expect((await w.conversation(w.oldConv))?.priority_id).toBe(into._id);
  });
});

describe("a priority's title the person set", () => {
  test("the owner renames it, and a later pass proposing another title leaves theirs", async () => {
    const w = await seeded();
    const me = as(w, w.ana);
    expect(await me.mutation(pri.renameTitle, { short_id: "pri-1", title: "  Evals people trust  " })).toMatchObject({ short_id: "pri-1", title: "Evals people trust" });
    expect(await byShort(w, "pri-1")).toMatchObject({ title: "Evals people trust", title_set_by: "person" });

    await w.send(w.ana, w.teamConv, late(), "grader still flaky");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", title: "Grader reliability", summary: "Faults at 12%" })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-1")).toMatchObject({ title: "Evals people trust", title_set_by: "person", summary: "Faults at 12%" });

    // A plan written straight to applyPlan (one made before the rename) is held the same way.
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [{ short_id: "pri-1", patch: { title: "Theirs" } }], merges: [], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    expect((await byShort(w, "pri-1")).title).toBe("Evals people trust");
  });

  test("a renamed priority is never merged away by the pass", async () => {
    const w = await seeded();
    await w.send(w.ana, w.oldConv, late(), "other work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Second", steps: [{ title: "Other", tier: "critical", refs: [] }], sessions: [{ session: "jx7old", step: "Other" }] })], unassigned: [] });
    await run(w);
    await as(w, w.ana).mutation(pri.renameTitle, { short_id: "pri-2", title: "Mine to keep" });

    await w.send(w.ana, w.teamConv, late(), "more grader work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", merges: ["pri-2"] })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "active", title: "Mine to keep", title_set_by: "person" });
    expect((await byShort(w, "pri-2")).merged_into).toBeUndefined();
    expect((await w.conversation(w.oldConv))?.priority_id).toBe((await byShort(w, "pri-2"))._id);

    // A plan made before the rename that still merges it is held the same way.
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [{ short_id: "pri-2", merged_into: "pri-1", step_keys: {} }], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "active", title: "Mine to keep" });
  });

  test("only the owner renames it, and never to an empty title", async () => {
    const w = await seeded();
    await expect(as(w, w.ben).mutation(pri.renameTitle, { short_id: "pri-1", title: "Ben's now" })).rejects.toThrow();
    await expect(as(w, w.ana).mutation(pri.renameTitle, { short_id: "pri-1", title: "   " })).rejects.toThrow("a priority title is 1 to 200 characters");
    expect(await byShort(w, "pri-1")).toMatchObject({ title: "Trusted evals" });
    expect((await byShort(w, "pri-1")).title_set_by).toBeUndefined();
  });
});

describe("a pass merge", () => {
  test("the person places a session on pri-2; the pass merges pri-2 into pri-1 without naming it; the session lands on the survivor, still the person's", async () => {
    const w = await seeded();
    await w.send(w.ana, w.oldConv, late(), "auth rewrite");
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Auth", steps: [{ title: "Ship the auth rewrite", tier: "critical", refs: [] }], sessions: [] })], unassigned: [] });
    await run(w);
    await as(w, w.ana).mutation(pri.moveSession, { session: "jx7old", short_id: "pri-2" });

    await w.send(w.ana, w.teamConv, late(), "grader and auth together");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", steps, merges: ["pri-2"] })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "merged" });
    const survivor = await byShort(w, "pri-1");
    expect(await w.conversation(w.oldConv)).toMatchObject({ priority_id: survivor._id, priority_set_by: "person" });
    expect((await w.conversation(w.oldConv))?.priority_step_key).toBeUndefined();
  });

  test("a placed session older than the newest eight the plan saw goes to the survivor too, still the person's", async () => {
    const w = await seeded();
    await w.t.run(async (ctx) => {
      const id = await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: w.team, short_id: "pri-2", title: "Auth", summary: "", status: "active", ai_rank: 2, refs: [],
        first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1, session_count: 10,
      } as any);
      for (let i = 0; i < 10; i++) {
        await ctx.db.insert("conversations", {
          user_id: w.ana, agent_type: "claude_code", session_id: `jx7a${i}`, short_id: `jx7a${i}`, title: `a${i}`, team_id: w.acme, is_private: false, team_visibility: "full",
          started_at: 1, updated_at: 1 + i, message_count: 3, status: "active", priority_id: id, ...(i === 0 ? { priority_set_by: "person" } : {}),
        } as any);
      }
    });
    // The plan saw the newest eight and names none of them.
    await apply(w, { merges: [{ short_id: "pri-2", merged_into: "pri-1", step_keys: {} }] });
    const survivor = await byShort(w, "pri-1");
    const placed = await w.t.run(async (ctx) => (await ctx.db.query("conversations").withIndex("by_short_id", (q) => q.eq("short_id", "jx7a0")).first())!);
    expect(placed).toMatchObject({ priority_id: survivor._id, priority_set_by: "person" });
    expect(survivor.session_count).toBe(11);
  });

  test("the survivor takes the absorbed priority's task links, as a person's merge does", async () => {
    const w = await seeded();
    await insertAuth(w);
    await apply(w, { merges: [{ short_id: "pri-2", merged_into: "pri-1", step_keys: {} }] });
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "merged" });
    expect(await byShort(w, "pri-1")).toMatchObject({ refs: [{ kind: "task", id: "ct-20", by: "pass" }], critical_total: 1 });
  });
});

describe("session overrides survive the next pass", () => {
  test("a session the person moved stays; one they said is not this never goes back there", async () => {
    const w = await seeded();
    await w.send(w.ana, w.oldConv, late(), "other work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Second", steps: [{ title: "Other", tier: "critical", refs: [] }], sessions: [{ session: "jx7old" }] })], unassigned: [] });
    await run(w);
    const me = as(w, w.ana);
    const p1 = await byShort(w, "pri-1");
    const p2 = await byShort(w, "pri-2");

    // jx7team moves from pri-1 to pri-2; jx7old is "not this" for pri-2. A step key an older client still sends is ignored.
    await me.mutation(pri.moveSession, { session: "jx7team", short_id: "pri-2", step_key: "s1" });
    await me.mutation(pri.sessionNotThis, { session: "jx7old" });
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: p2._id, priority_set_by: "person" });
    expect((await w.conversation(w.teamConv))?.priority_step_key).toBeUndefined();
    const old = await w.conversation(w.oldConv);
    expect(old?.priority_id).toBeUndefined();
    expect(old?.priority_not).toEqual([p2._id]);
    expect(await byShort(w, "pri-1")).toMatchObject({ session_count: 0 });

    await w.send(w.ana, w.teamConv, late(), "grader again");
    await w.send(w.ana, w.oldConv, late(), "other again");
    model.reply = (prompt) => {
      expect(prompt).toContain("Placed by the person on pri-2: it stays there.");
      expect(prompt).toContain("Not part of pri-2 (the person said).");
      return JSON.stringify({
        priorities: [
          proposal({ short_id: "pri-1", sessions: [{ session: "jx7team", step: "s1" }] }),
          proposal({ short_id: "pri-2", title: "Second", steps: [{ key: "s1", title: "Other", tier: "critical", refs: [] }], sessions: [{ session: "jx7old", step: "s1" }] }),
        ],
        unassigned: [],
      });
    };
    await run(w);
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: p2._id, priority_set_by: "person" });
    expect((await w.conversation(w.oldConv))?.priority_id).toBeUndefined();

    // Another priority may still take the not-this session.
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", sessions: [{ session: "jx7old", step: "s1" }] })], unassigned: [{ session: "jx7team", kind: "one_off" }] });
    await w.send(w.ana, w.oldConv, late(), "now it is grader work");
    await run(w);
    expect((await w.conversation(w.oldConv))?.priority_id).toBe(p1._id);
    expect((await w.conversation(w.teamConv))?.priority_id).toBe(p2._id);

    // Someone else's session is refused.
    await expect(me.mutation(pri.moveSession, { session: "jx7ben", short_id: "pri-1" })).rejects.toThrow("no session jx7ben of yours");
  });

  test("the person moves a session from another of their workspaces onto a priority: it is marked across, and the next pass keeps it there", async () => {
    const w = await seeded();
    const me = as(w, w.ana);
    // jx7mine is a private, personal session; pri-1 is the team's.
    await me.mutation(pri.moveSession, { session: "jx7mine", short_id: "pri-1" });
    expect(await w.conversation(w.personalConv)).toMatchObject({ priority_set_by: "person", priority_across: true });
    await w.send(w.ana, w.teamConv, late(), "more grader work");
    await run(w);
    const p1 = await byShort(w, "pri-1");
    expect(await w.conversation(w.personalConv)).toMatchObject({ priority_id: p1._id, priority_set_by: "person", priority_across: true });
    // Moved back to a priority in its own workspace, it is no longer across.
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: `user:${w.ana}`, short_id: "pri-90", title: "Laptop", summary: "", status: "active", ai_rank: 1, refs: [],
        first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
      } as any);
    });
    await me.mutation(pri.moveSession, { session: "jx7mine", short_id: "pri-90" });
    expect((await w.conversation(w.personalConv))?.priority_across).toBeUndefined();
  });

  test("applyPlan refuses every change to what the person set, whatever the plan says", async () => {
    const w = await seeded();
    const me = as(w, w.ana);
    await me.mutation(pri.renameTitle, { short_id: "pri-1", title: "Mine" });
    await me.mutation(pri.moveSession, { session: "jx7team", short_id: "pri-1" });
    await me.mutation(pri.markDone, { short_id: "pri-1" });
    const before = await byShort(w, "pri-1");

    await apply(w, {
      updates: [{ short_id: "pri-1", patch: { status: "active", ai_rank: 1, title: "Theirs", done_at: null } }],
      sessions: [{ session: "jx7team", priority: "pri-1", step_key: "s1" }], unmap: ["jx7team"],
    });
    const after = await byShort(w, "pri-1");
    expect(after).toMatchObject({ status: "done", status_set_by: "person", title: "Mine", title_set_by: "person", done_at: before.done_at });
    expect(after.ai_rank).toBeUndefined();
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: after._id, priority_set_by: "person" });
  });
});

describe("corrections", () => {
  test("a correction shows pending, reaches the next pass's prompt, turns applied when it succeeds, and stays in every later prompt until deleted", async () => {
    const w = await seeded();
    const me = as(w, w.ana);
    // A step key an older client still sends is ignored: a correction is on the whole priority.
    const c = await me.mutation(pri.correct, { short_id: "pri-1", step_key: "s2", text: "The grader shipped last week; this is about the judge" });
    expect(c).toMatchObject({ status: "pending" });
    expect(c).not.toHaveProperty("step_key");
    const list = await me.query(pri.list, { workspace: w.team });
    expect(list.priorities[0].correction_pending).toBe(true);
    // A teammate never sees the owner's corrections.
    expect((await as(w, w.ben).query(pri.show, { short_id: "pri-1" }))?.corrections ?? []).toEqual([]);

    // Nothing touched since the last pass: the pending correction is work enough.
    const read = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(read.input.corrections).toMatchObject([{ priority: "pri-1", text: "The grader shipped last week; this is about the judge" }]);
    expect(read.corrections).toHaveLength(1);
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await run(w);
    expect(model.prompts.at(-1)).toContain("# Corrections the person wrote (follow every one)");
    expect(model.prompts.at(-1)).toContain("on pri-1: The grader shipped last week; this is about the judge");

    const shown = await me.query(pri.show, { short_id: "pri-1" });
    expect(shown.corrections).toMatchObject([{ _id: c._id, status: "applied" }]);
    expect(shown.correction_pending).toBe(false);
    // Applied, it no longer makes work on its own…
    expect((await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team })).status).toBe("skipped");
    // …but every later pass still reads it.
    await w.send(w.ana, w.teamConv, late(), "judge work");
    await run(w);
    expect(model.prompts.at(-1)).toContain("this is about the judge");

    await me.mutation(pri.deleteCorrection, { correction_id: c._id });
    await w.send(w.ana, w.teamConv, late(), "judge work again");
    await run(w);
    expect(model.prompts.at(-1)).not.toContain("this is about the judge");
  });

  test("a correction is frozen with the priority as the person saw it, and exported as an eval case once a pass applied it, with that pass's window", async () => {
    const w = await seeded();
    const exportCases = (internal as any).priorities.exportCases;
    const c = await as(w, w.ana).mutation(pri.correct, { short_id: "pri-1", text: "Two priorities in one" });
    expect((await w.t.query(exportCases, {})).cases).toEqual([]);
    const cursor = (await w.latestRun())!.cursor_at;
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", title: "Grader evals", steps })], unassigned: [] });
    await run(w);
    const { cases } = await w.t.query(exportCases, {});
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ id: c._id, text: "Two priorities in one", window: { from: cursor }, before: { short_id: "pri-1", title: "Trusted evals" }, after: { title: "Grader evals" } });
    expect(cases[0].window.to).toBeGreaterThanOrEqual(cursor);
    expect((await w.t.query(exportCases, { since: cases[0].applied_at })).cases).toEqual([]);
  });

  test("corrections past the newest the prompt holds turn applied too, superseded, and stop putting the pair in the sweep", async () => {
    const w = await seeded();
    const n = PRIORITY_PASS_CAPS.corrections + 5;
    const pri1 = (await w.priorities()).find((p: any) => p.short_id === "pri-1")!;
    await w.t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("priority_corrections", {
          user_id: w.ana, workspace: w.team, priority_id: pri1._id, text: `fix ${i}`, status: "pending", created_at: Date.now() - (n - i) * 1000,
          snapshot: { short_id: "pri-1", title: "Trusted evals", summary: "", status: "active", steps: [] },
        } as any);
      }
    });
    const read = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(read.input.corrections).toHaveLength(PRIORITY_PASS_CAPS.corrections);
    expect(read.input.corrections[0].text).toBe("fix 5");
    expect([read.corrections.length, read.superseded.length]).toEqual([PRIORITY_PASS_CAPS.corrections, 5]);
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await run(w);
    const rows = await w.t.run(async (ctx) => (await ctx.db.query("priority_corrections").collect()).sort((a, b) => a.created_at - b.created_at));
    expect(rows.filter((c) => c.status !== "applied")).toEqual([]);
    // The five no prompt held are marked superseded, and only the ones a pass read are eval cases.
    expect(rows.map((c) => !!c.superseded)).toEqual(rows.map((_, i) => i < 5));
    const cases = (await w.t.query((internal as any).priorities.exportCases, {})).cases;
    expect(cases.map((c: any) => c.text).sort()).toEqual(rows.slice(5).map((c) => c.text).sort());
    expect(await w.t.query(pass.sweepCandidates, { team_id: w.acme })).not.toContainEqual({ user_id: w.ana, workspace: w.team });
  });

  test("a delete sent before the server acknowledged the correction finds it by its client key and wins; another person's key finds nothing", async () => {
    const w = await seeded();
    const me = as(w, w.ana);
    // The outbox sends the create, then the delete with the id the web painted.
    await me.mutation(pri.correct, { short_id: "pri-1", text: "Wrong milestone", client_key: "ck-1" });
    await expect(as(w, w.ben).mutation(pri.deleteCorrection, { correction_id: "local-correction-ck-1" })).rejects.toThrow("no correction local-correction-ck-1 of yours");
    await me.mutation(pri.deleteCorrection, { correction_id: "local-correction-ck-1" });
    expect((await w.t.run((ctx) => ctx.db.query("priority_corrections").collect())).map((c) => !!c.deleted_at)).toEqual([true]);
    expect((await me.query(pri.show, { short_id: "pri-1" })).corrections).toEqual([]);
  });

  test("a deleted correction is gone from the page, the pending mark, the sweep, the pass and the eval export, applied or not", async () => {
    const w = await seeded();
    const me = as(w, w.ana);
    const exportCases = (internal as any).priorities.exportCases;
    const applied = await me.mutation(pri.correct, { short_id: "pri-1", text: "Two priorities in one" });
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await run(w);
    const waiting = await me.mutation(pri.correct, { short_id: "pri-1", step_key: "s2", text: "Not the grader" });
    for (const c of [applied, waiting]) await me.mutation(pri.deleteCorrection, { correction_id: c._id });
    const shown = await me.query(pri.show, { short_id: "pri-1" });
    expect([shown.corrections, shown.correction_pending]).toEqual([[], false]);
    expect((await me.query(pri.list, { workspace: w.team })).priorities[0].correction_pending).toBe(false);
    expect(await w.t.query(pass.sweepCandidates, { team_id: w.acme })).not.toContainEqual({ user_id: w.ana, workspace: w.team });
    const read = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect([read.input.corrections, read.corrections]).toEqual([[], []]);
    expect((await w.t.query(exportCases, {})).cases).toEqual([]);
  });

  test("a pending correction alone puts the pair in the sweep", async () => {
    const w = await seeded();
    expect(await w.t.query(pass.sweepCandidates, { team_id: w.acme })).not.toContainEqual({ user_id: w.ana, workspace: w.team });
    await as(w, w.ana).mutation(pri.correct, { short_id: "pri-1", text: "x" });
    expect(await w.t.query(pass.sweepCandidates, { team_id: w.acme })).toContainEqual({ user_id: w.ana, workspace: w.team });
  });

  test("a merge by the pass takes the absorbed priority's corrections to the survivor", async () => {
    const w = await seeded();
    await w.send(w.ana, w.oldConv, late(), "other work");
    model.reply = () => JSON.stringify({ priorities: [proposal({ title: "Second", steps: [{ title: "Judge rollout", tier: "critical", refs: [] }], sessions: [{ session: "jx7old", step: "Judge rollout" }] })], unassigned: [] });
    await run(w);
    const me = as(w, w.ana);
    await me.mutation(pri.correct, { short_id: "pri-2", text: "Rollout waits on the grader" });
    await me.mutation(pri.correct, { short_id: "pri-2", text: "Same thing as the grader work" });

    await w.send(w.ana, w.oldConv, late(), "one priority after all");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", merges: ["pri-2"], steps: [...steps, { key: "pri-2/s1", title: "Judge rollout", tier: "critical", refs: [] }] })], unassigned: [] });
    await run(w);
    expect(await byShort(w, "pri-2")).toMatchObject({ status: "merged" });
    const shown = await me.query(pri.show, { short_id: "pri-1" });
    expect(shown.corrections.map((c: any) => c.text).sort()).toEqual(["Rollout waits on the grader", "Same thing as the grader work"]);
  });

  test("calibration never reads the person's corrections or placements", async () => {
    const w = await seeded();
    await as(w, w.ana).mutation(pri.correct, { short_id: "pri-1", text: "a real correction" });
    await as(w, w.ana).mutation(pri.moveSession, { session: "jx7team", short_id: "pri-1" });
    model.prompts.length = 0;
    await w.t.action(pass.evalPass, { user_id: w.ana, workspace: w.team, window_start: w.now - 4 * H, window_end: w.now });
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).not.toContain("a real correction");
    expect(model.prompts[0]).not.toContain("Placed by the person");
  });

  test("only the owner corrects their priority or deletes a correction", async () => {
    const w = await seeded();
    const c = await as(w, w.ana).mutation(pri.correct, { short_id: "pri-1", text: "x" });
    await expect(as(w, w.ben).mutation(pri.correct, { short_id: "pri-1", text: "y" })).rejects.toThrow();
    await expect(as(w, w.ben).mutation(pri.deleteCorrection, { correction_id: c._id })).rejects.toThrow(`no correction ${c._id} of yours`);
    await expect(as(w, w.ana).mutation(pri.correct, { short_id: "pri-1", text: "  " })).rejects.toThrow("a correction is 1 to 2000 characters");
  });
});
