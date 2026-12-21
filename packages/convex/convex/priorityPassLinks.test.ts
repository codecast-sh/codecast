// What the priority pass links (pl-1199): the tasks and plans its reply names,
// as refs by "pass"; the tier it gives each open task no person chose; the
// tasks it makes for the person; and the status those tasks then settle. Also:
// a worker never reaches the pass's input.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import type { MergePlan } from "./lib/priorityPass";
import { DAY, H, pass, proposal, stubModel, world } from "./priorityPassRun.testkit";
import { personChosePriority } from "./lib/priorityTaskTier";
import { hashToken } from "./apiTokens";
import { api } from "./_generated/api";

setDefaultTimeout(60_000);

const model = stubModel();
afterEach(() => setSystemTime());

type World = Awaited<ReturnType<typeof world>>;

/** A task in Acme that jx7team filed, so the pass's input shows it. */
/** Fixture ids start at ct-101: ids the pass mints count from ct-1. */
const task = (w: World, short_id: string, over: Record<string, unknown> = {}) =>
  w.t.run((ctx) => ctx.db.insert("tasks", {
    user_id: w.ana, team_id: w.acme, workspace: w.team, short_id, title: `Task ${short_id}`, task_type: "task", priority: "medium", source: "agent", status: "open",
    created_from_conversation: w.teamConv, created_at: 1, updated_at: 1, ...over,
  } as any) as Promise<Id<"tasks">>);

const taskRow = (w: World, short_id: string) => w.t.run(async (ctx) => (await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", short_id)).first())!);
const run = (w: World) => w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });

describe("what the pass links", () => {
  test("links the tasks and plans the reply names, tiers each open task no person chose, and makes the new tasks for the person", async () => {
    const w = await world();
    await task(w, "ct-101", { title: "Fix the grader" });
    // Made by the person: its priority is theirs.
    await task(w, "ct-102", { source: "human" });
    // An agent made it, the person set its priority on the web afterwards.
    const ct3 = await task(w, "ct-103", { priority: "high" });
    // An agent made it and its agent set its priority from a session: a default the pass may change.
    const ct4 = await task(w, "ct-104", { priority: "urgent" });
    // Done: the pass links it but never re-tiers it, which would rewrite a closed record and could move its priority's finish time.
    await task(w, "ct-105", { status: "done", closed_at: 1 });
    await w.t.run(async (ctx) => {
      await ctx.db.insert("task_history", { task_id: ct3, user_id: w.ana, actor_type: "user", action: "updated", field: "priority", old_value: "medium", new_value: "high", created_at: 2 });
      await ctx.db.insert("task_history", { task_id: ct4, user_id: w.ana, actor_type: "user", action: "updated", field: "priority", old_value: "high", new_value: "urgent", conversation_id: w.teamConv, created_at: 2 });
      const plan = await ctx.db.insert("plans", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "pl-1", title: "Grader rollout", status: "active", source: "human", created_at: 1, updated_at: 1 } as any);
      await ctx.db.patch(w.teamConv, { active_plan_id: plan });
    });
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "get grader faults under ten percent");
    model.reply = (prompt) => {
      expect(prompt).toContain('Plans: pl-1 "Grader rollout" (active)');
      return JSON.stringify({ priorities: [proposal({
        tasks: [{ id: "ct-101", critical: true }, { id: "ct-102", critical: true }, { id: "ct-103", critical: false }, { id: "ct-104", critical: false }, { id: "ct-105", critical: true }],
        plans: ["pl-1"],
        new_tasks: [{ title: "Grade the backlog", critical: true }, { title: "fix the  GRADER", critical: true }],
      })], unassigned: [] });
    };
    expect((await run(w)).status).toBe("ok");

    const [p] = await w.priorities();
    const made = await w.t.run((ctx) => ctx.db.query("tasks").filter((q) => q.eq(q.field("source"), "priority_pass")).collect());
    // One new task: the second repeats ct-101's title.
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ title: "Grade the backlog", priority: "high", status: "open", assignee: String(w.ana), workspace: w.team });
    expect(p.refs).toEqual([
      ...["ct-101", "ct-102", "ct-103", "ct-104", "ct-105"].map((id) => ({ kind: "task" as const, id, by: "pass" as const })),
      { kind: "plan", id: "pl-1", by: "pass" },
      { kind: "task", id: made[0].short_id, by: "pass" },
    ]);
    expect((await taskRow(w, "ct-101")).priority).toBe("high");
    expect((await taskRow(w, "ct-102")).priority).toBe("medium");
    expect((await taskRow(w, "ct-103")).priority).toBe("high");
    expect((await taskRow(w, "ct-104")).priority).toBe("medium");
    expect(await taskRow(w, "ct-105")).toMatchObject({ priority: "medium", status: "done", updated_at: 1 });
    // The pass's tier is recorded as the system's, so it never reads as a person's choice.
    const history = await w.t.run((ctx) => ctx.db.query("task_history").filter((q) => q.eq(q.field("field"), "priority")).collect());
    expect(history.filter((h) => h.actor_type === "system").map((h) => [h.new_value])).toEqual([["high"], ["medium"]]);
    // Its critical tasks are ct-101, ct-103 and the new one; ct-105 done with nothing in flight means its work has stopped.
    expect(p).toMatchObject({ status: "done", critical_done: 0, critical_total: 3, finished: 1, in_flight: 0 });
    expect((await w.runs()).at(-1)).toMatchObject({ status: "ok", counts: { created: 1, new_tasks: 1 } });

    // A re-run proposing the same work makes nothing twice.
    setSystemTime(new Date(w.now + DAY));
    await w.send(w.ana, w.teamConv, w.now + DAY - H, "faults at 9%");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", new_tasks: [{ title: "Grade the backlog", critical: true }] })], unassigned: [] });
    expect((await run(w)).status).toBe("ok");
    expect(await w.t.run((ctx) => ctx.db.query("tasks").filter((q) => q.eq(q.field("source"), "priority_pass")).collect())).toHaveLength(1);
  });

  test("the reply's done is advisory: open critical tasks keep the priority active, and closed ones finish it whatever the reply says", async () => {
    const w = await world();
    await task(w, "ct-101", { priority: "high" });
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "ship it");
    model.reply = () => JSON.stringify({ priorities: [proposal({ status: "done", tasks: [{ id: "ct-101", critical: true }] })], unassigned: [] });
    expect((await run(w)).status).toBe("ok");
    expect((await w.priorities())[0]).toMatchObject({ status: "active", critical_total: 1, critical_done: 0 });

    // Its last critical task closed: the next pass calls it active, its tasks call it done.
    await w.t.run(async (ctx) => ctx.db.patch((await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", "ct-101")).first())!._id, { status: "done", closed_at: w.now - H }));
    setSystemTime(new Date(w.now + DAY));
    await w.send(w.ana, w.teamConv, w.now + DAY - H, "shipped");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", status: "active" })], unassigned: [] });
    expect((await run(w)).status).toBe("ok");
    expect((await w.priorities())[0]).toMatchObject({ status: "done", critical_total: 1, critical_done: 1 });
  });

  test("the reply's done never finishes a priority with no critical task, new or existing; one done before stays done", async () => {
    const w = await world();
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "ship it");
    model.reply = () => JSON.stringify({ priorities: [proposal({ status: "done" })], unassigned: [] });
    expect((await run(w)).status).toBe("ok");
    expect([(await w.priorities())[0].status, (await w.priorities())[0].done_at]).toEqual(["active", undefined]);

    setSystemTime(new Date(w.now + DAY));
    await w.send(w.ana, w.teamConv, w.now + DAY - H, "shipped");
    model.reply = () => JSON.stringify({ priorities: [proposal({ short_id: "pri-1", status: "done" })], unassigned: [] });
    expect((await run(w)).status).toBe("ok");
    expect([(await w.priorities())[0].status, (await w.priorities())[0].done_at]).toEqual(["active", undefined]);

    // Done before milestones went, with no critical task: it keeps its done and its time.
    const id = (await w.priorities())[0]._id;
    await w.t.run((ctx) => ctx.db.patch(id, { status: "done", done_at: 7 }));
    setSystemTime(new Date(w.now + 2 * DAY));
    await w.send(w.ana, w.teamConv, w.now + 2 * DAY - H, "still shipped");
    expect((await run(w)).status).toBe("ok");
    expect((await w.priorities())[0]).toMatchObject({ status: "done", done_at: 7 });
  });

  test("a pass ref the reply moved comes off where it was; a person's or a link's ref never does", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (const [short_id, refs] of [["pri-1", [{ kind: "task", id: "ct-101", by: "pass" }, { kind: "task", id: "ct-102", by: "person" }, { kind: "plan", id: "pl-1", by: "link" }]], ["pri-2", []]] as const) {
        await ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id, title: short_id, summary: "", status: "active", ai_rank: 1, refs, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 } as any);
      }
    });
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      unlinks: [{ priority: "pri-1", kind: "task", id: "ct-101" }, { priority: "pri-1", kind: "task", id: "ct-102" }, { priority: "pri-1", kind: "plan", id: "pl-1" }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const [one] = (await w.priorities()).filter((p: any) => p.short_id === "pri-1");
    expect(one.refs).toEqual([{ kind: "task", id: "ct-102", by: "person" }, { kind: "plan", id: "pl-1", by: "link" }]);
  });

  test("a plan made before milestones went (on an open priority card) writes no milestone", async () => {
    const w = await world();
    const legacy = {
      creates: [{ ref: "new-1", first_seen_at: 1, title: "Old", summary: "", status: "active", ai_rank: 1, serves: null, steps: [{ key: "s1", title: "x", tier: "critical", tier_set_by: "pass", refs: [], done: false }], last_active_at: 1, done_at: null, written_at: 1 }],
      updates: [], merges: [], sessions: [{ session: "jx7team", priority: "new-1", step_key: "s1" }], unmap: [], notes: [], rewritten: [],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan: legacy });
    const [p] = await w.priorities();
    expect(p.steps).toBeUndefined();
    const mapped = await w.conversation(w.teamConv);
    expect([mapped?.priority_id, mapped?.priority_step_key]).toEqual([p._id, undefined]);
  });
});

describe("what the pass never re-tiers", () => {
  const linkAll = (ids: string[], critical: boolean) => () => JSON.stringify({ priorities: [proposal({ tasks: ids.map((id) => ({ id, critical })) })], unassigned: [] });

  test("a task synced from Linear or GitHub keeps the provider's priority, and nothing is pushed back", async () => {
    const w = await world();
    const external = { provider: "linear", id: "lin-1", identifier: "ENG-1", url: "https://linear.app/x/issue/ENG-1" };
    await task(w, "ct-101", { source: "import", priority: "urgent", external });
    await task(w, "ct-102", { priority: "high", external: { ...external, id: "lin-2", identifier: "ENG-2" } });
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "work the issues");
    model.reply = (prompt) => {
      // A session's task shows whether its priority stands, before any priority links it.
      expect(prompt).toContain('ct-101 "Task ct-101" (open, urgent set by a person)');
      return linkAll(["ct-101", "ct-102"], false)();
    };
    expect((await run(w)).status).toBe("ok");
    expect((await taskRow(w, "ct-101")).priority).toBe("urgent");
    expect((await taskRow(w, "ct-102")).priority).toBe("high");
    expect((await w.priorities())[0].refs?.map((r: any) => r.id)).toEqual(["ct-101", "ct-102"]);
    const pushes = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("issueSync")));
    expect(pushes).toEqual([]);
  });

  test("a task is its assignee's, else its maker's: the pass tiers the person's own and links a teammate's untouched", async () => {
    const w = await world();
    await task(w, "ct-101", { user_id: w.ben, assignee: String(w.ben) });
    await task(w, "ct-102", { user_id: w.ben, assignee: String(w.ana) });
    await task(w, "ct-103", { user_id: w.ana, assignee: String(w.ben) });
    await task(w, "ct-104", { user_id: w.ana });
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "work");
    model.reply = linkAll(["ct-101", "ct-102", "ct-103", "ct-104"], true);
    expect((await run(w)).status).toBe("ok");
    expect((await w.priorities())[0].refs?.map((r: any) => r.id)).toEqual(["ct-101", "ct-102", "ct-103", "ct-104"]);
    // Ana made ct-103 but handed it to Ben: it is his now.
    expect(await Promise.all(["ct-101", "ct-102", "ct-103", "ct-104"].map(async (id) => (await taskRow(w, id)).priority))).toEqual(["medium", "high", "medium", "high"]);
    // The next pass shows the teammate's task as a priority it may not change.
    setSystemTime(new Date(w.now + DAY));
    await w.send(w.ana, w.teamConv, w.now + DAY - H, "more work");
    model.reply = (prompt) => {
      expect(prompt).toContain('ct-101 "Task ct-101" (open, medium set by a person)');
      expect(prompt).toContain('ct-102 "Task ct-102" (open, high)');
      return JSON.stringify({ priorities: [proposal({ short_id: "pri-1" })], unassigned: [] });
    };
    expect((await run(w)).status).toBe("ok");
    expect((await taskRow(w, "ct-103")).priority).toBe("medium");
  });

  test("a priority the person set aside or set done gets no links, no new tasks and no re-tiers", async () => {
    const w = await world();
    await task(w, "ct-101");
    await task(w, "ct-102");
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", ai_rank: 1, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Parked", status: "set_aside" } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Shipped", status: "done", status_set_by: "person", done_at: 1 } as any);
    });
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [
        { priority: "pri-1", tasks: [{ id: "ct-101", critical: true }], plans: [], new_tasks: [{ title: "Restart it", critical: true }] },
        { priority: "pri-2", tasks: [{ id: "ct-102", critical: true }], plans: [], new_tasks: [{ title: "Polish it", critical: false }] },
      ],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    for (const p of await w.priorities()) expect(p.refs ?? []).toEqual([]);
    expect(await w.t.run((ctx) => ctx.db.query("tasks").filter((q) => q.eq(q.field("source"), "priority_pass")).collect())).toEqual([]);
    expect((await taskRow(w, "ct-101")).priority).toBe("medium");
    expect((await taskRow(w, "ct-102")).priority).toBe("medium");
    expect((await w.priorities()).map((p: any) => p.status)).toEqual(["set_aside", "done"]);
  });

  test("a priority the person reopened still gets links, new tasks and re-tiers", async () => {
    const w = await world();
    await task(w, "ct-101");
    await w.t.run((ctx) => ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Back on", summary: "", status: "active", status_set_by: "person", ai_rank: 1, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 } as any));
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-101", critical: true }], plans: [], new_tasks: [{ title: "Finish it", critical: true }] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const [p] = await w.priorities();
    expect(p.refs?.map((r: any) => r.id)).toEqual(["ct-101", expect.stringMatching(/^ct-/)]);
    expect((await taskRow(w, "ct-101")).priority).toBe("high");
    expect(p.status).toBe("active");
  });

  test("a plan never merges a priority into one the person set aside", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", ai_rank: 1, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Parked", status: "set_aside" } as any);
      const live = await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Live", status: "active", refs: [{ kind: "task", id: "ct-101", by: "pass" }] } as any);
      await ctx.db.patch(w.teamConv, { priority_id: live });
    });
    const plan: MergePlan = { creates: [], updates: [], merges: [{ short_id: "pri-2", merged_into: "pri-1" }], sessions: [], unmap: [], notes: [], rewritten: [] };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const [parked, live] = await w.priorities();
    expect([parked.status, parked.refs ?? []]).toEqual(["set_aside", []]);
    expect(live.status).toBe("active");
    expect((await w.conversation(w.teamConv))?.priority_id).toBe(live._id);
  });

  test("a done priority the person hid from the timeline gets no links or new tasks, and stays done", async () => {
    const w = await world();
    await task(w, "ct-101");
    await w.t.run((ctx) => ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Shipped", summary: "", status: "done", archived: true, done_at: 1, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 } as any));
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-101", critical: true }], plans: [], new_tasks: [{ title: "Reopen it", critical: true }] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const [p] = await w.priorities();
    expect([p.status, p.refs ?? []]).toEqual(["done", []]);
    expect((await taskRow(w, "ct-101")).priority).toBe("medium");
  });

  test("a plan never unlinks a pass ref from a priority the person holds", async () => {
    const w = await world();
    await task(w, "ct-101");
    await w.t.run((ctx) => ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Parked", summary: "", status: "set_aside", refs: [{ kind: "task", id: "ct-101", by: "pass" }], first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 } as any));
    const plan: MergePlan = { creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [], unlinks: [{ priority: "pri-1", kind: "task", id: "ct-101" }] };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    expect((await w.priorities())[0].refs).toEqual([{ kind: "task", id: "ct-101", by: "pass" }]);
  });

  test("a plan never reopens or merges away a done priority the person hid", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Shipped", status: "done", archived: true, done_at: 1 } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Live", status: "active", ai_rank: 1 } as any);
    });
    const plan: MergePlan = {
      creates: [], updates: [{ short_id: "pri-1", patch: { status: "active", done_at: null, ai_rank: 2 } }], merges: [{ short_id: "pri-1", merged_into: "pri-2" }],
      sessions: [], unmap: [], notes: [], rewritten: [],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const [shipped] = await w.priorities();
    expect([shipped.status, shipped.done_at, shipped.merged_into]).toEqual(["done", 1, undefined]);
  });

  test("a sleeping priority keeps getting links but no new task, nothing merges into it, and keeps its status until it wakes", async () => {
    const w = await world();
    await task(w, "ct-101", { priority: "high", status: "done", closed_at: 5 });
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Later", status: "active", ai_rank: 1, snoozed_until: Date.now() + 2 * DAY } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Live", status: "active", ai_rank: 2 } as any);
    });
    const plan: MergePlan = {
      creates: [], updates: [], merges: [{ short_id: "pri-2", merged_into: "pri-1" }], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-101", critical: true }], plans: [], new_tasks: [{ title: "Plan the next leg", critical: true }] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const [later, live] = await w.priorities();
    expect(later.refs?.map((r: any) => r.id)).toEqual(["ct-101"]);
    expect(await w.t.run((ctx) => ctx.db.query("tasks").filter((q) => q.eq(q.field("source"), "priority_pass")).collect())).toEqual([]);
    expect(live.status).toBe("active");
    // Its work stopped, but the person put it to sleep: it waits for the wake.
    expect([later.status, later.finished, later.in_flight]).toEqual(["active", 1, 0]);
    expect(later.snoozed_until).toBeGreaterThan(Date.now());
  });

  test("applying links to a done priority makes none of its new tasks", async () => {
    const w = await world();
    await task(w, "ct-101", { priority: "high", status: "done", closed_at: 5 });
    await w.t.run(async (ctx) => ctx.db.insert("priorities", {
      user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Shipped", summary: "", status: "done", done_at: 5,
      refs: [{ kind: "task", id: "ct-101", by: "pass" }], first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1,
    } as any));
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [], plans: [], new_tasks: [{ title: "Polish the docs", critical: true }] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    expect(await w.t.run((ctx) => ctx.db.query("tasks").filter((q) => q.eq(q.field("source"), "priority_pass")).collect())).toEqual([]);
    const [row] = await w.priorities();
    expect([row.status, row.refs?.map((r: any) => r.id)]).toEqual(["done", ["ct-101"]]);
  });

  test("a plan of the old shape, from a pass that started before the deploy, lands without its milestones", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Grader", status: "active", ai_rank: 1 } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Absorbed", status: "active", ai_rank: 2 } as any);
    });
    const oldStep = { key: "s1", title: "Get faults under 10%", tier: "critical", tier_set_by: "pass", refs: [{ kind: "session", id: "jx7team" }], done: false };
    const plan = {
      creates: [{ ref: "new-1", first_seen_at: 1, title: "Fresh", summary: "", status: "active", serves: null, ai_rank: 3, steps: [oldStep] }],
      updates: [{ short_id: "pri-1", patch: { title: "Grader faults", steps: [oldStep] }, seen_steps: ["s1"] }],
      merges: [{ short_id: "pri-2", merged_into: "pri-1", step_keys: { s1: "s2" } }],
      sessions: [{ session: "jx7team", priority: "pri-1", step_key: "s1" }],
      unmap: [], notes: [], rewritten: [],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const rows = await w.t.run((ctx) => ctx.db.query("priorities").collect());
    expect(rows.map((r: any) => [r.title, r.steps, r.step_key_max])).toEqual([["Grader faults", undefined, undefined], ["Absorbed", undefined, undefined], ["Fresh", undefined, undefined]]);
    const conv: any = await w.t.run((ctx) => ctx.db.get(w.teamConv));
    expect([conv.priority_id, conv.priority_step_key]).toEqual([rows[0]._id, undefined]);
  });

  test("a priority the person holds takes nothing new from a plan: no summary, serves or activity, no session filed onto it; only a rewrite it needed", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "Theirs", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Shelved", status: "set_aside" } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Finished", status: "done", status_set_by: "person", done_at: 1 } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-3", title: "Hidden words", status: "set_aside", needs_rewrite: true } as any);
    });
    const patch = { summary: "The pass's words", serves: "pri-9", last_active_at: 99 };
    const plan: MergePlan = {
      creates: [], merges: [], unmap: [], notes: [], rewritten: ["pri-3"],
      updates: ["pri-1", "pri-2", "pri-3"].map((short_id) => ({ short_id, patch: patch as any })),
      sessions: [{ session: "jx7team", priority: "pri-1" }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const rows = Object.fromEntries((await w.t.run((ctx) => ctx.db.query("priorities").collect())).map((r: any) => [r.short_id, r]));
    for (const id of ["pri-1", "pri-2"]) expect([rows[id].summary, rows[id].serves, rows[id].last_active_at]).toEqual(["Theirs", undefined, 1]);
    expect([rows["pri-3"].summary, rows["pri-3"].serves, rows["pri-3"].last_active_at, rows["pri-3"].needs_rewrite]).toEqual(["The pass's words", undefined, 1, undefined]);
    expect(((await w.t.run((ctx) => ctx.db.get(w.teamConv))) as any).priority_id).toBeUndefined();
  });

  test("before the backfill, a row that still holds milestones dedups the pass's new tasks against its milestones' tasks", async () => {
    const w = await world();
    await task(w, "ct-101", { title: "Write the migration", priority: "high" });
    await w.t.run(async (ctx) => ctx.db.insert("priorities", {
      user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Migrate", summary: "", status: "active", ai_rank: 1,
      steps: [{ key: "s1", title: "Migrate", tier: "critical", tier_set_by: "pass", refs: [{ kind: "task", id: "ct-101" }], done: false }], step_key_max: 1,
      first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1,
    } as any));
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [], plans: [], new_tasks: [{ title: "Write the migration", critical: true }] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    expect(await w.t.run((ctx) => ctx.db.query("tasks").filter((q) => q.eq(q.field("source"), "priority_pass")).collect())).toEqual([]);
  });

  test("a task another priority holds past the input's window is neither linked nor tiered: a set-aside priority's 61st-newest ref, a person's ref on an active one", async () => {
    const w = await world();
    await task(w, "ct-101", { priority: "medium" });
    await task(w, "ct-102", { priority: "medium" });
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      // Sixty newer links after each held one: the pass's input shows only the newest.
      const newer = (from: number) => Array.from({ length: 60 }, (_, i) => ({ kind: "task", id: `ct-${from + i}`, by: "pass" }));
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Shelved", status: "set_aside", refs: [{ kind: "task", id: "ct-101", by: "pass" }, ...newer(1000)] } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Live", status: "active", ai_rank: 1 } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-3", title: "Chosen", status: "active", ai_rank: 2, refs: [{ kind: "task", id: "ct-102", by: "person" }, ...newer(2000)] } as any);
    });
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-2", tasks: [{ id: "ct-101", critical: true }, { id: "ct-102", critical: true }], plans: [], new_tasks: [] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const live = (await w.t.run((ctx) => ctx.db.query("priorities").withIndex("by_short_id", (q) => q.eq("short_id", "pri-2")).first()))!;
    expect(live.refs ?? []).toEqual([]);
    expect([(await taskRow(w, "ct-101")).priority, (await taskRow(w, "ct-102")).priority]).toEqual(["medium", "medium"]);
  });

  test("a task inside a plan another priority holds is neither linked nor tiered: pl-9 on a person-done priority holds ct-101", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const plan = await ctx.db.insert("plans", { user_id: w.ana, workspace: w.team, short_id: "pl-9", title: "Plan", status: "active", source: "human", created_at: 1, updated_at: 1 } as any);
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Finished", status: "done", status_set_by: "person", done_at: 1, refs: [{ kind: "plan", id: "pl-9", by: "pass" }] } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Live", status: "active", ai_rank: 1 } as any);
      return plan;
    }).then((plan) => task(w, "ct-101", { priority: "high", plan_id: plan, source: "agent" }));
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-2", tasks: [{ id: "ct-101", critical: false }], plans: [], new_tasks: [] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const live = (await w.t.run((ctx) => ctx.db.query("priorities").withIndex("by_short_id", (q) => q.eq("short_id", "pri-2")).first()))!;
    expect(live.refs ?? []).toEqual([]);
    expect((await taskRow(w, "ct-101")).priority).toBe("high");
  });

  test("a linked plan's open critical tasks are shown; the pass lowers an agent-set one with no ref of its own, never a held or person-chosen one", async () => {
    const w = await world();
    const pl = await w.t.run(async (ctx) => {
      const plan = await ctx.db.insert("plans", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "pl-1", title: "Grader rollout", status: "active", source: "human", created_at: 1, updated_at: 1 } as any);
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Trusted evals", status: "active", ai_rank: 1, refs: [{ kind: "plan", id: "pl-1", by: "pass" }] } as any);
      // A person put ct-104 on another priority: it is held there.
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Other", status: "active", ai_rank: 2, refs: [{ kind: "task", id: "ct-104", by: "person" }] } as any);
      return plan;
    });
    await task(w, "ct-101", { priority: "high", plan_id: pl, title: "Leftover polish" });
    await task(w, "ct-102", { priority: "high", plan_id: pl, source: "human" });
    await task(w, "ct-103", { priority: "medium", plan_id: pl });
    await task(w, "ct-104", { priority: "high", plan_id: pl });
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "grader is in place");
    model.reply = (prompt) => {
      expect(prompt).toContain('Open critical tasks of pl-1: ct-104 "Task ct-104" (open, high); ct-102 "Task ct-102" (open, high set by a person); ct-101 "Leftover polish" (open, high)');
      return JSON.stringify({ priorities: [proposal({ short_id: "pri-1", plans: ["pl-1"], tasks: ["ct-101", "ct-102", "ct-104"].map((id) => ({ id, critical: false })) })], unassigned: [] });
    };
    expect((await run(w)).status).toBe("ok");
    const [p] = (await w.priorities()).filter((x) => x.short_id === "pri-1");
    expect(p.refs).toEqual([{ kind: "plan", id: "pl-1", by: "pass" }]);
    expect(await Promise.all(["ct-101", "ct-102", "ct-104"].map(async (id) => (await taskRow(w, id)).priority))).toEqual(["medium", "high", "high"]);
    expect(p).toMatchObject({ critical_done: 0, critical_total: 2 });
  });

  test("a task of a plan the priority links is tiered with no ref of its own; one held elsewhere is not tiered", async () => {
    const w = await world();
    const pl = await w.t.run(async (ctx) => {
      const plan = await ctx.db.insert("plans", { user_id: w.ana, workspace: w.team, short_id: "pl-1", title: "Plan", status: "active", source: "human", created_at: 1, updated_at: 1 } as any);
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Live", status: "active", ai_rank: 1 } as any);
      await ctx.db.insert("priorities", { ...base, short_id: "pri-2", title: "Other", status: "active", ai_rank: 2, refs: [{ kind: "task", id: "ct-102", by: "person" }] } as any);
      return plan;
    });
    await task(w, "ct-101", { priority: "high", plan_id: pl });
    await task(w, "ct-102", { priority: "high", plan_id: pl });
    // The plan is linked in the same pass that lowers its tasks.
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-101", critical: false }, { id: "ct-102", critical: false }], plans: ["pl-1"], new_tasks: [] }],
    };
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan });
    const live = (await w.t.run((ctx) => ctx.db.query("priorities").withIndex("by_short_id", (q) => q.eq("short_id", "pri-1")).first()))!;
    expect(live.refs).toEqual([{ kind: "plan", id: "pl-1", by: "pass" }]);
    expect([(await taskRow(w, "ct-101")).priority, (await taskRow(w, "ct-102")).priority]).toEqual(["medium", "high"]);
  });

  test("a priority in a team its owner left makes no new task and fails nothing: the rest of the plan is written", async () => {
    const w = await world();
    await task(w, "ct-101", { priority: "medium" });
    await w.t.run(async (ctx) => {
      const base = { user_id: w.ana, workspace: w.team, summary: "", first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 };
      await ctx.db.insert("priorities", { ...base, short_id: "pri-1", title: "Live", status: "active", ai_rank: 1 } as any);
      for (const m of await ctx.db.query("team_memberships").collect()) if (String(m.user_id) === String(w.ana)) await ctx.db.delete(m._id);
    });
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-101", critical: true }], plans: [], new_tasks: [{ title: "Write the grader", critical: true }] }],
    };
    expect(await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m", plan })).toEqual({ created: 0, updated: 0, merged: 0, mapped_sessions: 0 });
    const row = (await w.t.run((ctx) => ctx.db.query("priorities").withIndex("by_short_id", (q) => q.eq("short_id", "pri-1")).first()))!;
    expect(row.refs).toEqual([{ kind: "task", id: "ct-101", by: "pass" }]);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("tasks").collect()).map((t) => t.short_id))).toEqual(["ct-101"]);
  });

  test("`cast task create -p high` from a person's terminal is the person's choice; from a session it is the agent's", async () => {
    const w = await world();
    const token = "cc_test_terminal_create";
    await w.t.run(async (ctx) => ctx.db.insert("api_tokens", { user_id: w.ana, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any));
    // The bodies the CLI sends (cli/src/sessionIdentity workOriginStamp): a terminal with no session, then an agent's session,
    // whose high carries its why (lib/agentPriority).
    const terminal = await w.t.mutation(api.tasks.create, { api_token: token, title: "From the terminal", priority: "high", source: "human" } as any);
    const agent = await w.t.mutation(api.tasks.create, { api_token: token, title: "From a session", priority: "high", priority_reason: "Ana said it goes first", source: "agent", conversation_id: w.teamConv } as any);
    const chose = (short: string) => w.t.run(async (ctx) => personChosePriority(ctx, (await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", short)).first())!));
    expect([await chose(terminal.short_id), await chose(agent.short_id)]).toEqual([true, false]);
  });

  test("a person's priority edit counts however much history came after it", async () => {
    const w = await world();
    const id = await task(w, "ct-101");
    await w.t.run(async (ctx) => {
      await ctx.db.insert("task_history", { task_id: id, user_id: w.ana, actor_type: "user", action: "updated", field: "priority", old_value: "medium", new_value: "high", created_at: 1 });
      for (let i = 0; i < 250; i++) await ctx.db.insert("task_history", { task_id: id, user_id: w.ana, actor_type: "agent", action: "updated", field: "description", created_at: 2 + i });
    });
    const late = await task(w, "ct-102");
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 250; i++) await ctx.db.insert("task_history", { task_id: late, user_id: w.ana, actor_type: "agent", action: "updated", field: "description", created_at: 2 + i });
      await ctx.db.insert("task_history", { task_id: late, user_id: w.ana, actor_type: "user", action: "updated", field: "priority", old_value: "medium", new_value: "high", created_at: 300 });
    });
    const agentOnly = await task(w, "ct-103");
    await w.t.run((ctx) => ctx.db.insert("task_history", { task_id: agentOnly, user_id: w.ana, actor_type: "user", action: "updated", field: "priority", old_value: "medium", new_value: "high", conversation_id: w.teamConv, created_at: 1 }));
    const chose = (short: string) => w.t.run(async (ctx) => personChosePriority(ctx, (await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", short)).first())!));
    expect([await chose("ct-101"), await chose("ct-102"), await chose("ct-103")]).toEqual([true, true, false]);
  });
});

describe("workers", () => {
  test("a session another session started, or a Task-tool subagent, never reaches the pass, unless a person took it over; a fork is the person's own", async () => {
    const w = await world();
    const sub = (session_id: string, over: Record<string, unknown>) => w.t.run(async (ctx) => {
      const id = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id, short_id: session_id, title: session_id, team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 3, status: "active", parent_conversation_id: w.teamConv, ...over,
      } as any);
      return id;
    });
    const worker = await sub("jx7wrk", {});
    const taken = await sub("jx7took", { parent_released_at: 1 });
    const fork = await sub("jx7fork", { parent_message_uuid: "u-1" });
    const subagent = await sub("jx7task", { parent_message_uuid: "u-2", is_subagent: true });
    for (const [i, id] of [worker, taken, fork, subagent].entries()) {
      await w.typed(id);
      await w.send(w.ana, id, w.now - (4 - i) * H, `work ${i}`);
    }
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.sessions.map((s: any) => s.id).sort()).toEqual(["jx7fork", "jx7took"]);
  });

  test("a worker filed on a priority is not among the sessions the priority shows", async () => {
    const w = await world();
    const p = await w.t.run((ctx) => ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Evals", summary: "", status: "active", ai_rank: 1, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 } as any));
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.teamConv, { priority_id: p });
      await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: "jx7wrk", short_id: "jx7wrk", title: "worker", team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: w.now - H, message_count: 3, status: "active", parent_conversation_id: w.teamConv, priority_id: p,
      } as any);
    });
    await w.send(w.ana, w.oldConv, w.now - H, "something new");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.priorities[0].sessions.map((s: any) => s.id)).toEqual(["jx7team"]);
  });
});
