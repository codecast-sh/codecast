// The per-session classifier (priorityClassifier.ts, lib/priorityClassifierHook.ts):
// a session's first typed message, title or pin asks it, behind its flag, and
// later ones ask again only while its last answer was "new"; it reads only
// the person's active priorities in the session's own workspace, with the
// tasks each links and their plan and project; it never reads a role's seat or
// a machine's run; it files the session on a priority through linkSession as
// the classifier's, under the person and known links and at the pass's
// strength, so the pass may revise it; a fork takes its parent's strength; a
// pass that creates a priority asks again about what it left; and the
// calibration replay asks as live would, when live would.
import { describe, expect, setDefaultTimeout, setSystemTime, afterEach, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { nextShortId } from "./counters";
import { performSetThreadState } from "./conversations";
import { inheritLink, linkSession } from "./lib/priorityLinks";
import { mergePriorities } from "./lib/priorityPass";
import { parsePriorityPassOutput } from "./lib/priorityPassParse";
import { ASKS_PER_SESSION, CLASSIFIER_DAILY_USD, PENDING_STALE_MS, RERUN_DELAY_MS, RERUN_MAX, asksNow } from "./lib/priorityClassifierHook";
import { PRIORITY_CLASSIFIER_SYSTEM, parseClassifierReply, type ClassifierInput } from "./lib/priorityClassifier";
import { DAY, H, pass, proposal, stubModel, typedIn, world } from "./priorityPassRun.testkit";
import { applyPlan } from "./priorityPassRun";

setDefaultTimeout(60_000);

const model = stubModel();
afterEach(() => setSystemTime());
const fn = internal as any;
type World = Awaited<ReturnType<typeof world>>;

const isClassifier = (prompt: string) => prompt.includes("# The session");
const answer = (choice: string) => JSON.stringify({ reason: "fits", choice });
const taskRef = (id: string) => ({ kind: "task" as const, id, by: "pass" as const });

/** The world with the classifier on in Acme, Ana's tasks and plan there, and her priorities: two in Acme, one personal, one set aside; Ben's in Acme. */
async function classifierWorld(flag = true) {
  const w = await world();
  const ids = await w.t.run(async (ctx) => {
    await ctx.db.patch(w.acme, { features: { priorities: true, ...(flag ? { priority_classifier: true } : {}) } } as any);
    const project = await ctx.db.insert("projects", { title: "Evals", workspace: w.team, user_id: w.ana, created_at: 1, updated_at: 1 } as any);
    const plan = await ctx.db.insert("plans", { short_id: "pl-7", title: "Grader rollout", status: "active", workspace: w.team, user_id: w.ana, created_at: 1, updated_at: 1 } as any);
    await ctx.db.insert("tasks", { short_id: "ct-11", title: "Retry flaky grader calls", status: "in_progress", workspace: w.team, user_id: w.ana, plan_id: plan, project_id: project, created_at: 1, updated_at: 1 } as any);
    const prio = async (user: Id<"users">, workspace: string, title: string, refs: unknown[] = [], status = "active", last = w.now) =>
      ctx.db.insert("priorities", {
        user_id: user, workspace, short_id: await nextShortId(ctx.db, "pri"), title, summary: `${title}, going`, status, ai_rank: 1, refs,
        first_seen_at: 1, last_active_at: last, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
      } as any);
    const grader = await prio(w.ana, w.team, "Trusted evals", [taskRef("ct-11")]);
    const deploys = await prio(w.ana, w.team, "Simple deploys", [], "active", w.now - H);
    const personal = await prio(w.ana, `user:${w.ana}`, "Laptop stops crashing");
    const asideP = await prio(w.ana, w.team, "Old migration", [], "set_aside");
    const bens = await prio(w.ben, w.team, "Ben's launch");
    return { grader, deploys, personal, asideP, bens };
  });
  return { ...w, ...ids };
}

/** Runs what a write scheduled to run now (the classify action and its settle). */
async function drain(w: World) {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await w.t.finishInProgressScheduledFunctions();
  }
}

const title = async (w: World, conv: Id<"conversations">, text: string) => {
  await w.t.mutation(fn.titleGeneration.setTitleAndSubtitle, { conversation_id: conv, title: text, subtitle: "sub" });
  await drain(w);
};
const pin = async (w: World, conv: Id<"conversations">, text: string) => {
  await w.t.run(async (ctx: any) => performSetThreadState(ctx, (await ctx.db.get(conv))!, text, "working"));
  await drain(w);
};
const classifications = (w: World, conv?: Id<"conversations">) =>
  w.t.run(async (ctx) => (await ctx.db.query("priority_classifications").collect()).filter((r) => !conv || r.conversation_id === conv));
const classifierPrompts = () => model.prompts.filter(isClassifier);

/** Ana puts her team session on her personal priority herself (priorityWrite doSessionMove): a filing across. */
const fileAcrossByHand = (w: Awaited<ReturnType<typeof classifierWorld>>) =>
  w.t.run((ctx: any) => ctx.db.patch(w.teamConv, { title: "Laptop memory leak, from the team repo", priority_id: w.personal, priority_set_by: "person", priority_across: true }));

describe("when it asks", () => {
  test("a session's first title asks once; a later pin does not ask again", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("pri-1");
    await title(w, w.teamConv, "Retry the flaky grader");
    await pin(w, w.teamConv, "Grader retries in");
    expect(classifierPrompts()).toHaveLength(1);
    expect(await classifications(w, w.teamConv)).toMatchObject([{ status: "placed", priority_id: w.grader }]);
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier" });
    expect((await w.t.run((ctx) => ctx.db.get(w.grader)))?.session_count).toBe(1);
  });

  test("a first pin asks when no title came first", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("pri-2");
    await pin(w, w.oldConv, "Deploy script consolidated");
    expect(await w.conversation(w.oldConv)).toMatchObject({ priority_id: w.deploys, priority_set_by: "classifier" });
  });

  test('the first typed message asks; after a "new", each later message, title or pin asks again until one files the session, and none after', async () => {
    const w = await classifierWorld();
    const typed = async (text: string) => {
      const at = Date.now();
      const message = await w.t.run((ctx) => ctx.db.insert("messages", { conversation_id: w.teamConv, role: "user", content: text, timestamp: at } as any));
      await w.t.mutation(fn.userSends.record, { conversation_id: w.teamConv, message_id: message, user_id: w.ana, words: 3, by_person: true, timestamp: at });
      await drain(w);
    };
    model.reply = (p) => {
      // It reads what the person typed (the per-send log).
      expect(p).toContain("look into the flaky grader");
      return answer("new");
    };
    await typed("look into the flaky grader");
    model.reply = () => answer("new");
    await title(w, w.teamConv, "Look into something");
    model.reply = (p) => {
      expect(p).toContain("Pinned state (working): Grader retries in");
      return answer("pri-1");
    };
    await pin(w, w.teamConv, "Grader retries in");
    // Filed: later pins and messages ask nothing.
    await pin(w, w.teamConv, "Grader retries merged");
    await typed("now the timeout path");
    expect(classifierPrompts()).toHaveLength(3);
    expect((await classifications(w, w.teamConv)).map((r) => [r.trigger, r.status])).toEqual([["message", "new"], ["title", "new"], ["pin", "placed"]]);
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier" });
  });

  test("asksNow: a live pending ask holds the next; one that died (older than PENDING_STALE_MS) does not; a filing or the cap stops asks", () => {
    const now = 1_000_000_000;
    const ask = (status: "pending" | "new" | "placed", ago: number) => ({ status, at: now - ago });
    expect(asksNow([], now)).toBe(true);
    expect(asksNow([ask("new", 60_000)], now)).toBe(true);
    expect(asksNow([ask("new", 120_000), ask("pending", 30_000)], now)).toBe(false);
    // The pending ask's job died before it settled: the session is asked again, by its last settled answer.
    expect(asksNow([ask("new", PENDING_STALE_MS + 120_000), ask("pending", PENDING_STALE_MS + 60_000)], now)).toBe(true);
    expect(asksNow([ask("pending", PENDING_STALE_MS + 1)], now)).toBe(true);
    expect(asksNow([ask("new", 120_000), ask("placed", 60_000)], now)).toBe(false);
    expect(asksNow(Array.from({ length: ASKS_PER_SESSION }, (_, i) => ask("new", (i + 1) * 60_000)), now)).toBe(false);
  });

  test("flag off: no ask, no model call, and a pass's new priority schedules no re-run", async () => {
    const w = await classifierWorld(false);
    await title(w, w.teamConv, "Retry the flaky grader");
    await pin(w, w.oldConv, "Deploy script consolidated");
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [{ ref: "new-1", title: "Fresh", summary: "", status: "active", ai_rank: 3, serves: null, steps: [], last_active_at: w.now, first_seen_at: w.now, written_at: w.now }], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    expect(model.prompts).toHaveLength(0);
    expect(await classifications(w)).toHaveLength(0);
    const reruns = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.startsWith("priorityClassifier")));
    expect(reruns).toHaveLength(0);
  });

  test("flag off, a person in the priority-sessions rollout still gets asks: the rollout stops their pass, so nothing else files their sessions", async () => {
    const w = await classifierWorld(false);
    await w.t.run((ctx) => ctx.db.patch(w.ana, { experiments: ["priority_sessions"] } as any));
    model.reply = () => answer("pri-1");
    await title(w, w.teamConv, "Retry the flaky grader");
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier" });
  });

  test("never a role's standing session, a trigger's run, a workflow's run log, its station agent or a Task-tool subagent nobody typed in", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("pri-1");
    const machine = await w.t.run(async (ctx) => {
      const make = (short_id: string, fields: Record<string, unknown>) =>
        ctx.db.insert("conversations", { user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, team_id: w.acme, is_private: false, team_visibility: "full", started_at: 1, updated_at: 1, message_count: 3, status: "active", ...fields } as any);
      const seat = await ctx.db.insert("org_roles", { team_id: w.acme, title: "Head of Evals", created_at: 1 } as any);
      const task = await ctx.db.insert("agent_tasks", { user_id: w.ana, title: "Nightly", prompt: "check", status: "scheduled", created_at: 1 } as any);
      const runRow = await ctx.db.insert("workflow_runs", { user_id: w.ana, status: "running", created_at: 1 } as any);
      return [
        await make("jx7role", { standing_role_id: seat }),
        await make("jx7trig", { agent_task_id: task }),
        await make("jx7log", { workflow_run_id: runRow, is_workflow_primary: true }),
        await make("jx7stat", { workflow_run_id: runRow, is_workflow_sub: true }),
        await make("jx7sub", { is_subagent: true, parent_conversation_id: w.teamConv }),
      ];
    });
    for (const id of machine) {
      await title(w, id, "Duty turn");
      await pin(w, id, "Duty done");
    }
    expect(model.prompts).toHaveLength(0);
    expect(await classifications(w)).toHaveLength(0);
  });

  test("a worker nobody typed in is never asked about, a picked card answer is not typing, and once the person types there it is", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("pri-1");
    const { sub, ship } = await w.t.run(async (ctx) => {
      const make = (short_id: string, fields: Record<string, unknown>) =>
        ctx.db.insert("conversations", { user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, team_id: w.acme, is_private: false, team_visibility: "full", started_at: 1, updated_at: 1, message_count: 3, status: "active", ...fields } as any);
      return {
        sub: await make("jx7sub", { is_subagent: true, parent_conversation_id: w.teamConv, spawned_by_conversation_id: w.teamConv }),
        ship: await make("jx7ship", { is_subagent: true, parent_conversation_id: w.teamConv, ship_target_key: "task:ct-11" }),
      };
    });
    const send = async (conv: Id<"conversations">, content: string) => {
      const at = Date.now();
      const message = await w.t.run((ctx) => ctx.db.insert("messages", { conversation_id: conv, role: "user", content, timestamp: at } as any));
      await w.t.mutation(fn.userSends.record, { conversation_id: conv, message_id: message, user_id: w.ana, words: 3, by_person: true, timestamp: at });
      await drain(w);
    };
    await title(w, sub, "Retry the flaky grader calls");
    await pin(w, sub, "Retries in");
    await title(w, ship, "Ship the grader retries");
    // The person answers a card the ship session posted: an option pick, not typing.
    await w.t.run(async (ctx) => {
      const message = await ctx.db.insert("messages", { conversation_id: ship, role: "user", content: "Yes", timestamp: Date.now() } as any);
      await ctx.db.insert("user_sends", { user_id: w.ana, conversation_id: ship, message_id: message, timestamp: Date.now(), words: 0, text: "Yes", clipped: false, decision: { question: "Merge?", picked: true } } as any);
    });
    await pin(w, ship, "Merged");
    expect(classifierPrompts()).toHaveLength(0);
    expect(await classifications(w)).toHaveLength(0);

    // An ask queued for the worker before the rule (asked at its title then) stands down without a model call.
    const queued = await w.t.run((ctx) => ctx.db.insert("priority_classifications", { user_id: w.ana, workspace: w.team, conversation_id: ship, at: Date.now(), trigger: "title", status: "pending", model: "m", held_usd: 0, cost_usd: 0 }));
    expect(await w.t.query(fn.priorityClassifier.classifierInput, { classification_id: queued })).toEqual({ skip: "nobody typed there" });
    await w.t.run((ctx) => ctx.db.delete(queued));

    await send(sub, "also cover the timeout path");
    expect(classifierPrompts()).toHaveLength(1);
    expect(await w.conversation(sub)).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier" });
    expect((await w.conversation(ship)).priority_id).toBeUndefined();
  });

  test("a session already linked is never asked about", async () => {
    const w = await classifierWorld();
    await w.t.run((ctx) => ctx.db.patch(w.teamConv, { priority_id: w.deploys, priority_set_by: "link" } as any));
    await title(w, w.teamConv, "Retry the flaky grader");
    expect(model.prompts).toHaveLength(0);
  });

  test("past the pair's daily cap, nothing is asked", async () => {
    const w = await classifierWorld();
    await w.t.run((ctx) => ctx.db.insert("priority_classifications", { user_id: w.ana, workspace: w.team, conversation_id: w.oldConv, at: Date.now() - H, trigger: "title", status: "new", model: "m", held_usd: 0, cost_usd: CLASSIFIER_DAILY_USD }));
    await title(w, w.teamConv, "Retry the flaky grader");
    expect(model.prompts).toHaveLength(0);
    expect(await classifications(w, w.teamConv)).toHaveLength(0);
  });
});

describe("what it reads", () => {
  test("the person's active priorities in the session's own workspace, each with its tasks, plan and project, and no milestones", async () => {
    const w = await classifierWorld();
    let prompt = "";
    model.reply = (p) => ((prompt = p), answer("new"));
    await title(w, w.teamConv, "Retry the flaky grader");
    expect(prompt).toContain('pri-1 "Trusted evals"');
    expect(prompt).toContain('  - task ct-11 "Retry flaky grader calls" (in_progress) · plan pl-7 "Grader rollout" · project "Evals"');
    expect(prompt).toContain('pri-2 "Simple deploys"');
    // Not one set aside, not a teammate's, and not one in the person's other workspaces: the folder decides where a session counts.
    for (const absent of ["Old migration", "Ben's launch", "Laptop stops crashing"]) expect(prompt).not.toContain(absent);
    expect(prompt).not.toMatch(/milestone|pri-\d+\/s\d/i);
    expect(PRIORITY_CLASSIFIER_SYSTEM).not.toMatch(/milestone|pri-N\/sK/i);
    expect(prompt).toContain("Title: Retry the flaky grader");
    // Most recently active first.
    expect(prompt.indexOf("Trusted evals")).toBeLessThan(prompt.indexOf("Simple deploys"));
  });

  test("a priority shows at most 12 of its tasks: every open one first, newest first, then its newest done", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      const refs = [{ kind: "task", id: "ct-11", by: "pass" }];
      const task = async (short_id: string, status: string, at: number) => {
        await ctx.db.insert("tasks", { short_id, title: `Task ${short_id}`, status, workspace: w.team, user_id: w.ana, created_at: at, updated_at: at, ...(status === "done" ? { closed_at: at } : {}) });
        refs.push({ kind: "task", id: short_id, by: "pass" });
      };
      // Twenty done tasks closed one an hour apart, then three open ones made long ago, after ct-11.
      for (let i = 0; i < 20; i++) await task(`ct-${100 + i}`, "done", w.now - (20 - i) * H);
      for (let i = 0; i < 3; i++) await task(`ct-${200 + i}`, "open", 2 + i);
      await ctx.db.patch(w.grader, { refs });
    });
    let prompt = "";
    model.reply = (p) => ((prompt = p), answer("new"));
    await title(w, w.teamConv, "Retry the flaky grader");
    const block = prompt.slice(prompt.indexOf('pri-1 "Trusted evals"'), prompt.indexOf('pri-2 "Simple deploys"'));
    const shown = [...block.matchAll(/task (ct-\d+)/g)].map((m) => m[1]);
    // Four open (ct-11, made first, last of them), then the eight newest done.
    expect(shown).toEqual(["ct-202", "ct-201", "ct-200", "ct-11", "ct-119", "ct-118", "ct-117", "ct-116", "ct-115", "ct-114", "ct-113", "ct-112"]);
  });

  test("a session is filed only onto a priority in its own workspace, however well another workspace's fits", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("pri-3");
    await title(w, w.personalConv, "Find the memory leak");
    expect(await w.conversation(w.personalConv)).toMatchObject({ priority_id: w.personal, priority_set_by: "classifier" });
    expect((await w.conversation(w.personalConv))?.priority_across).toBeUndefined();
    // A team folder's session: the personal priority was never a candidate, so a reply naming it places nothing.
    await title(w, w.teamConv, "Laptop memory leak, from the team repo");
    expect((await w.conversation(w.teamConv))?.priority_id).toBeUndefined();
    // And linkSession refuses a classifier's filing across outright.
    expect(await w.t.run(async (ctx: any) => linkSession(ctx, (await ctx.db.get(w.teamConv))!, w.personal, "classifier"))).toBe(false);
    // A personal folder's session is never filed onto a team priority either.
    const personalConv2 = await w.t.run(async (ctx: any) => {
      const id = await ctx.db.insert("conversations", { ...(await ctx.db.get(w.personalConv)), _id: undefined, _creationTime: undefined, session_id: "s-personal-2", short_id: "jx7pers2", priority_id: undefined, priority_set_by: undefined } as any);
      return id;
    });
    expect(await w.t.run(async (ctx: any) => linkSession(ctx, (await ctx.db.get(personalConv2))!, w.grader, "classifier"))).toBe(false);
  });

  test("a classifier's filing across, made before it stopped crossing, is let go by its priority's pass; the person's own stays", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.teamConv, { title: "Laptop memory leak, from the team repo", priority_id: w.personal, priority_set_by: "classifier", priority_across: true });
      await ctx.db.patch(w.otherConv, { title: "Laptop crash dump, by hand", priority_id: w.personal, priority_set_by: "person", priority_across: true });
    });
    await w.send(w.ana, w.personalConv, w.now - H, "personal work");
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: `user:${w.ana}` });
    const legacy = await w.conversation(w.teamConv);
    expect(legacy?.priority_id).toBeUndefined();
    expect(legacy?.priority_across).toBeUndefined();
    expect(await w.conversation(w.otherConv)).toMatchObject({ priority_id: w.personal, priority_set_by: "person", priority_across: true });
  });

  test("a session in a team without the classifier is never read by it, whichever of the person's other workspaces have it on", async () => {
    const w = await classifierWorld();
    await w.t.run((ctx: any) => ctx.db.patch(w.other, { features: { priorities: true } }));
    model.reply = () => answer("pri-1");
    await title(w, w.otherConv, "Retry the flaky grader, from the other team");
    expect(await classifications(w, w.otherConv)).toEqual([]);
    expect(classifierPrompts()).toHaveLength(0);
    expect((await w.conversation(w.otherConv))?.priority_id).toBeUndefined();
  });

  test("a regulated team's priorities are never in the prompt, though the classifier is on there", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.other, { features: { priorities: true, priority_classifier: true }, policy: { regulated_data: true } });
      await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: `team:${w.other}`, short_id: "pri-80", title: "Clinic intake", summary: "", status: "active", ai_rank: 1,
        first_seen_at: 1, last_active_at: w.now + 1, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
      });
    });
    let prompt = "";
    model.reply = (p) => ((prompt = p), answer("new"));
    await title(w, w.teamConv, "Retry the flaky grader");
    expect(prompt).toContain("Trusted evals");
    expect(prompt).not.toContain("Clinic intake");
  });

  test("a private session in a team is offered its owner's priorities there too and filed across, which no teammate reads and the team's pass neither reads nor lets go", async () => {
    const w = await classifierWorld();
    await w.t.run((ctx: any) => ctx.db.patch(w.teamConv, { is_private: true, team_visibility: "private" }));
    const grader = (await w.t.run((ctx: any) => ctx.db.get(w.grader)))!.short_id;
    let prompt = "";
    model.reply = (p) => ((prompt = p), answer(grader));
    await title(w, w.teamConv, "Retry the flaky grader, privately");
    // Its own workspace's priorities and its owner's in the team it sits in; never a teammate's.
    expect(prompt).toContain("Laptop stops crashing");
    expect(prompt).toContain("Trusted evals");
    expect(prompt).not.toContain("Ben's launch");
    expect((await classifications(w, w.teamConv)).map((r) => [r.workspace, r.status])).toEqual([[`user:${w.ana}`, "placed"]]);
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier", priority_across: true });
    // Ben, her teammate, reads the priority (through a session of hers shared with the team) but not the private session.
    await w.t.run((ctx: any) => ctx.db.patch(w.oldConv, { priority_id: w.grader, priority_set_by: "person" }));
    const asBen = w.t.withIdentity({ subject: `${w.ben}|session` });
    const shown = await asBen.query((api as any).priorities.show, { short_id: grader });
    expect(shown.sessions.map((c: any) => c.short_id)).toEqual(["jx7old"]);
    expect((await w.t.withIdentity({ subject: `${w.ana}|session` }).query((api as any).priorities.show, { short_id: grader })).sessions.map((c: any) => c.short_id)).toContain("jx7team");
    // The team's pass neither reads it nor lets it go.
    await w.send(w.ana, w.teamConv, w.now - H, "the secret private plan");
    await w.send(w.ana, w.oldConv, w.now - H, "team work");
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    for (const p of model.prompts.filter((p) => !isClassifier(p))) expect(p).not.toContain("the secret private plan");
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_across: true });
  });

  test("a priority's examples are its own workspace's sessions: never one filed onto it from another, a regulated team's included", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.other, { policy: { regulated_data: true } });
      await ctx.db.patch(w.oldConv, { title: "Grader retries in prod", priority_id: w.grader, priority_set_by: "person" });
      await ctx.db.patch(w.otherConv, { title: "Clinic patient export", priority_id: w.grader, priority_set_by: "person", priority_across: true });
    });
    let prompt = "";
    model.reply = (p) => ((prompt = p), answer("new"));
    await title(w, w.teamConv, "Retry the flaky grader");
    expect(prompt).toContain("Grader retries in prod");
    expect(prompt).not.toContain("Clinic patient export");
  });

  test("a private session filed under a regulated team is never sent, though its own workspace pays for the call", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.other, { policy: { regulated_data: true } });
      await ctx.db.patch(w.otherConv, { is_private: true, team_visibility: "private" });
    });
    model.reply = () => answer("pri-3");
    await title(w, w.otherConv, "Patient record export");
    expect(classifierPrompts()).toHaveLength(0);
    expect((await w.conversation(w.otherConv))?.priority_id).toBeUndefined();
  });

  test("a session filed across that then moves into its priority's workspace is that workspace's pass's to read again", async () => {
    const w = await classifierWorld();
    await fileAcrossByHand(w);
    // Made private: it now runs in the personal workspace, where its priority is.
    await w.t.run((ctx: any) => ctx.db.patch(w.teamConv, { is_private: true, team_visibility: "private" }));
    await w.send(w.ana, w.teamConv, w.now - H, "the leak is in the renderer");
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: `user:${w.ana}` });
    expect(model.prompts.filter((p) => !isClassifier(p)).some((p) => p.includes("Laptop memory leak, from the team repo"))).toBe(true);
  });

  test("a pass reads no session the person filed onto its priority from another workspace, and neither lets it go nor moves it", async () => {
    const w = await classifierWorld();
    await fileAcrossByHand(w);
    await w.send(w.ana, w.personalConv, w.now - H, "personal work");
    await w.send(w.ana, w.teamConv, w.now - H, "the secret team plan");
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: `user:${w.ana}` });
    // Nor the pass of the session's own workspace: it is the personal priority's work now, not new work for the team.
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    const passPrompts = model.prompts.filter((p) => !isClassifier(p));
    expect(passPrompts.length).toBeGreaterThan(0);
    for (const p of passPrompts) expect(p).not.toContain("Laptop memory leak, from the team repo");
    // The team's pass may not move it either: it never saw the personal priority.
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session: "jx7team", priority: "pri-1" }], unmap: [], notes: [], rewritten: [] },
    });
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.personal, priority_across: true });
  });

  test("a priority's own task places a session there; the same plan or project is a weak hint, never enough alone", () => {
    expect(PRIORITY_CLASSIFIER_SYSTEM).toContain("A session that works one of a priority's own tasks serves that priority.");
    expect(PRIORITY_CLASSIFIER_SYSTEM).toContain("A task in the same plan or project as a priority's task is a weak hint, never enough on its own");
    expect(PRIORITY_CLASSIFIER_SYSTEM).not.toMatch(/same plan or project, serves/);
  });

  test("a reply naming a priority it was not shown places nothing", () => {
    const input: ClassifierInput = { person: "Ana", session: { title: "", first_prompt: "", pin: null, typed: [], tasks: [] }, priorities: [{ short_id: "pri-1", title: "A", summary: "", examples: [], tasks: [] }] };
    expect(parseClassifierReply({ choice: "pri-9" }, input)).toBeNull();
    expect(parseClassifierReply({ choice: " PRI-1 " }, input)).toEqual({ priority: "pri-1" });
    expect(parseClassifierReply({ choice: "new" }, input)).toBe("new");
    expect(parseClassifierReply({}, input)).toBeNull();
  });
});

describe("precedence: the person > a known link > the classifier and the pass", () => {
  test("a person's placement or a known link made while the call ran stands", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("pri-1");
    for (const [conv, by] of [[w.teamConv, "person"], [w.oldConv, "link"]] as const) {
      await w.t.mutation(fn.titleGeneration.setTitleAndSubtitle, { conversation_id: conv, title: "Retry the flaky grader", subtitle: "sub" });
      // Mapped before the scheduled call runs.
      await w.t.run((ctx) => ctx.db.patch(conv, { priority_id: w.deploys, priority_set_by: by } as any));
      await drain(w);
      expect(await w.conversation(conv)).toMatchObject({ priority_id: w.deploys, priority_set_by: by });
      expect((await classifications(w, conv))[0]).toMatchObject({ status: "skipped" });
    }
  });

  test("the classifier's link never overwrites a known one, and a known link overwrites the classifier's", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.teamConv, { priority_id: w.deploys, priority_set_by: "link" });
      expect(await linkSession(ctx, (await ctx.db.get(w.teamConv))!, w.grader, "classifier")).toBe(false);
      await ctx.db.patch(w.oldConv, { priority_id: w.deploys, priority_set_by: "classifier" });
      expect(await linkSession(ctx, (await ctx.db.get(w.oldConv))!, w.grader)).toBe(true);
    });
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.deploys, priority_set_by: "link" });
    expect(await w.conversation(w.oldConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "link" });
  });

  test("a link that moves a session clears the milestone key it held from before milestones went", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.oldConv, { priority_id: w.deploys, priority_step_key: "s1", priority_set_by: "classifier" });
      expect(await linkSession(ctx, (await ctx.db.get(w.oldConv))!, w.grader)).toBe(true);
    });
    const conv = await w.conversation(w.oldConv);
    expect(conv).toMatchObject({ priority_id: w.grader, priority_set_by: "link" });
    expect(conv?.priority_step_key).toBeUndefined();
  });

  test("the pass revises a classifier's filing (a first guess) and its own, but neither moves nor unmaps a known link's", async () => {
    const w = await classifierWorld();
    const own = await w.t.run(async (ctx) => {
      await ctx.db.patch(w.teamConv, { priority_id: w.grader, priority_step_key: "s1", priority_set_by: "classifier" } as any);
      await ctx.db.patch(w.oldConv, { priority_id: w.grader, priority_set_by: "link" } as any);
      const free = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: "jx7free", short_id: "jx7free", team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 3, status: "active", priority_id: w.grader,
      } as any);
      await typedIn(ctx, free);
      return free;
    });
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session: "jx7team", priority: "pri-2" }, { session: "jx7free", priority: "pri-2" }], unmap: ["jx7old"], notes: [], rewritten: [] },
    });
    // The move clears the key the session held from before milestones went.
    const moved = await w.conversation(w.teamConv);
    expect(moved).toMatchObject({ priority_id: w.deploys });
    expect(moved?.priority_set_by).toBeUndefined();
    expect(moved?.priority_step_key).toBeUndefined();
    expect(await w.conversation(w.oldConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "link" });
    const ownRow = await w.conversation(own);
    expect(ownRow).toMatchObject({ priority_id: w.deploys });
    expect(ownRow?.priority_step_key).toBeUndefined();
  });

  test("a pass's merge carries the classifier's mark to the survivor", async () => {
    const w = await classifierWorld();
    await w.t.run((ctx) => ctx.db.patch(w.teamConv, { priority_id: w.deploys, priority_set_by: "classifier" } as any));
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [{ short_id: "pri-2", merged_into: "pri-1" }], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    const conv = await w.conversation(w.teamConv);
    expect(conv).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier" });
    expect(conv?.priority_step_key).toBeUndefined();
  });
});

describe("a fork or handoff takes its parent's strength", () => {
  test("the person's placement or a link becomes a link, the classifier's stays the classifier's, the pass's stays the pass's", async () => {
    const w = await classifierWorld();
    const cases = [["person", "link"], ["link", "link"], ["classifier", "classifier"], ["pass", undefined], [undefined, undefined]] as const;
    for (const [i, [parentBy, childBy]] of cases.entries()) {
      const child = await w.t.run(async (ctx: any) => {
        await ctx.db.patch(w.teamConv, { priority_id: w.grader, priority_set_by: parentBy });
        const child = await ctx.db.insert("conversations", {
          user_id: w.ana, agent_type: "claude_code", session_id: `jx7kid${i}`, short_id: `jx7kid${i}`, team_id: w.acme, is_private: false, team_visibility: "full",
          started_at: 1, updated_at: 1, message_count: 1, status: "active", parent_conversation_id: w.teamConv,
        } as any);
        expect(await inheritLink(ctx, child, w.teamConv, w.ana)).toBe(true);
        return child;
      });
      const conv = await w.conversation(child);
      expect([parentBy, conv?.priority_id, conv?.priority_set_by]).toEqual([parentBy, w.grader, childBy]);
    }
  });

  test("a worker, a workflow's station, or a session under a run log inherits nothing, even from the person's placement", async () => {
    const w = await classifierWorld();
    const runRow = await w.t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: w.ana, status: "running", created_at: 1 } as any));
    const make = (ctx: any, short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, team_id: w.acme, is_private: false, team_visibility: "full",
      started_at: 1, updated_at: 1, message_count: 1, status: "active", ...fields,
    } as any);
    const kids = await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.teamConv, { priority_id: w.grader, priority_set_by: "person" });
      const station = await make(ctx, "jx7stn1", { parent_conversation_id: w.teamConv, workflow_run_id: runRow, is_workflow_sub: true });
      const log = await make(ctx, "jx7log1", { workflow_run_id: runRow, is_workflow_primary: true, priority_id: w.grader, priority_set_by: "person" });
      const underLog = await make(ctx, "jx7und1", { parent_conversation_id: log });
      const worker = await make(ctx, "jx7wrk1", { parent_conversation_id: w.teamConv, is_subagent: true, spawned_by_conversation_id: w.teamConv });
      const ship = await make(ctx, "jx7shp1", { parent_conversation_id: w.teamConv, is_subagent: true, ship_target_key: "task:ct-11" });
      for (const [child, parent] of [[station, w.teamConv], [underLog, log], [worker, w.teamConv], [ship, w.teamConv]] as const) expect(await inheritLink(ctx, child, parent, w.ana)).toBe(false);
      return [station, underLog, worker, ship];
    });
    for (const id of kids) expect((await w.conversation(id))?.priority_id).toBeUndefined();
  });

  test("a fork of a session the pass placed is the pass's to move", async () => {
    const w = await classifierWorld();
    const child = await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.teamConv, { priority_id: w.grader });
      const child = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: "jx7kid", short_id: "jx7kid", team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 1, status: "active", parent_conversation_id: w.teamConv,
      } as any);
      await inheritLink(ctx, child, w.teamConv, w.ana);
      await typedIn(ctx, child);
      return child;
    });
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session: "jx7kid", priority: "pri-2" }], unmap: [], notes: [], rewritten: [] },
    });
    const moved = await w.conversation(child);
    expect(moved).toMatchObject({ priority_id: w.deploys });
    expect(moved?.priority_set_by).toBeUndefined();
  });
});

describe("the pass plans around sessions a link placed", () => {
  test("its input shows a link's fixed and a classifier's as its own to revise, and its plan neither claims nor unmaps the link's", async () => {
    const w = await classifierWorld();
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.teamConv, { priority_id: w.grader, priority_step_key: "s1", priority_set_by: "classifier" } as any);
      await ctx.db.patch(w.oldConv, { priority_id: w.grader, priority_set_by: "link" } as any);
    });
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "grader retries");
    await w.send(w.ana, w.oldConv, w.now - 2 * H, "deploy notes");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    const placed = Object.fromEntries(input.sessions.map((s: any) => [s.id, s.placed]));
    expect(placed).toMatchObject({ jx7old: { priority: "pri-1", by: "link" } });
    expect(placed.jx7team).toBeUndefined();
    const held = input.priorities.find((p: any) => p.short_id === "pri-1").sessions;
    expect(held.map((s: any) => [s.id, s.linked_by ?? null]).sort()).toEqual([["jx7old", "link"], ["jx7team", null]]);

    // A reply that moves one into a new priority and lists the other as unassigned plans neither.
    const reply = { priorities: [proposal({ title: "Other", sessions: ["jx7team"] })], unassigned: [{ session: "jx7old", kind: "one_off" }] };
    const { output } = parsePriorityPassOutput(reply, input);
    const plan = mergePriorities(input, output!);
    expect(plan.sessions.map((s) => s.session)).toContain("jx7team");
    expect(plan.unmap).not.toContain("jx7old");

    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    const prompt = model.prompts.find((p) => p.includes("## Session jx7team"))!;
    expect(prompt).not.toContain("Placed by the classifier");
    expect(prompt).toContain("Linked by what started it on pri-1: it stays there.");
  });
});

describe('"new" and the re-run', () => {
  test('"new" leaves the session unassigned', async () => {
    const w = await classifierWorld();
    model.reply = () => answer("new");
    await title(w, w.teamConv, "Answer a billing question");
    expect((await w.conversation(w.teamConv))?.priority_id).toBeUndefined();
    expect(await classifications(w, w.teamConv)).toMatchObject([{ status: "new" }]);
  });

  test("a settle in the shape from before milestones went (a step beside the priority) places the session and ignores the step", async () => {
    const w = await classifierWorld();
    const ask = await w.t.run((ctx) => ctx.db.insert("priority_classifications", { user_id: w.ana, workspace: w.team, conversation_id: w.teamConv, at: Date.now(), trigger: "title", status: "pending", model: "m", held_usd: 0 } as any));
    expect(await w.t.mutation(fn.priorityClassifier.settle, { classification_id: ask, cost_usd: 0, choice: { priority: "pri-1", step: "s2" } })).toBe("placed");
    const row = await w.t.run((ctx) => ctx.db.get(ask));
    expect([row?.priority_id, row?.step_key]).toEqual([w.grader, undefined]);
  });

  test("a pass's new priority asks again, after RERUN_DELAY_MS, about the sessions still unassigned, once each", async () => {
    const w = await classifierWorld();
    model.reply = () => answer("new");
    await title(w, w.teamConv, "Answer a billing question");
    await title(w, w.oldConv, "Billing export");
    // One of the two got mapped meanwhile; it is not asked again.
    await w.t.run((ctx) => ctx.db.patch(w.oldConv, { priority_id: w.deploys } as any));
    model.prompts = [];
    const t0 = Date.now();
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [{ ref: "new-1", title: "Billing works", summary: "", status: "active", ai_rank: 3, serves: null, steps: [], last_active_at: Date.now() + 1, first_seen_at: t0, written_at: t0 }], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    const reruns = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name === "priorityClassifier:rerun" && j.state.kind === "pending"));
    expect(reruns).toHaveLength(1);
    expect(reruns[0].scheduledTime).toBeGreaterThanOrEqual(t0 + RERUN_DELAY_MS);
    model.reply = (p) => {
      expect(p).toContain("Billing works");
      return answer("pri-6");
    };
    setSystemTime(new Date(t0 + RERUN_DELAY_MS + 1_000));
    for (const job of reruns) {
      await w.t.run((ctx) => ctx.scheduler.cancel(job._id));
      await w.t.mutation(fn.priorityClassifier.rerun, job.args[0]);
      await drain(w);
    }
    expect(classifierPrompts()).toHaveLength(1);
    const billing = (await w.priorities()).find((p) => p.title === "Billing works")!;
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: billing._id, priority_set_by: "classifier" });
    expect((await w.conversation(w.oldConv))?.priority_id).toBe(w.deploys);
  });

  test(`a re-run asks about at most RERUN_MAX sessions, newest first`, async () => {
    const w = await classifierWorld();
    const t0 = Date.now();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < RERUN_MAX + 5; i++) {
        const conv = await ctx.db.insert("conversations", {
          user_id: w.ana, agent_type: "claude_code", session_id: `jx7n${i}`, short_id: `jx7n${i}`, team_id: w.acme, is_private: false, team_visibility: "full",
          started_at: 1, updated_at: 1, message_count: 3, status: "active",
        } as any);
        await typedIn(ctx, conv);
        await ctx.db.insert("priority_classifications", { user_id: w.ana, workspace: w.team, conversation_id: conv, at: t0 - DAY + i * 60_000, trigger: "title", status: "new", model: "m", held_usd: 0, cost_usd: 0 });
      }
      // The newest, which nobody typed in (asked before the rule), is never asked again.
      const idle = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: "jx7idle", short_id: "jx7idle", team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 3, status: "active", is_subagent: true,
      } as any);
      await ctx.db.insert("priority_classifications", { user_id: w.ana, workspace: w.team, conversation_id: idle, at: t0 - 60_000, trigger: "title", status: "new", model: "m", held_usd: 0, cost_usd: 0 });
    });
    expect(await w.t.mutation(fn.priorityClassifier.rerun, { user_id: w.ana, workspace: w.team, since: t0 })).toBe(RERUN_MAX);
    const asked = (await classifications(w)).filter((r) => r.trigger === "rerun");
    expect(asked).toHaveLength(RERUN_MAX);
    // The five oldest wait for the next re-run.
    const convs = await w.t.run(async (ctx) => Promise.all(asked.map(async (r) => (await ctx.db.get(r.conversation_id))!.short_id)));
    for (const i of [0, 1, 2, 3, 4]) expect(convs).not.toContain(`jx7n${i}`);
    expect(convs).not.toContain("jx7idle");
  });

  test("the calibration replay asks about each session as live would, when live would, against the priorities handed to it, and writes nothing", async () => {
    const w = await classifierWorld();
    const { role, worker, sub, ship, taskTool, idle } = await w.t.run(async (ctx) => {
      const seat = await ctx.db.insert("org_roles", { team_id: w.acme, title: "Head of Evals", created_at: 1 } as any);
      const make = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`, team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 3, status: "active", ...fields,
      } as any);
      return {
        role: await make("jx7role", { standing_role_id: seat }),
        // A handoff: live asks about it, and it takes its source's placement first.
        worker: await make("jx7work", { handed_off_from_conversation_id: w.teamConv }),
        // A `cast spawn` subagent the person typed in: live asks about it on its own, the replay never reads it (below).
        sub: await make("jx7sub", { is_subagent: true, parent_conversation_id: w.teamConv, spawned_by_conversation_id: w.teamConv }),
        // A ship session the person typed in: the same.
        ship: await make("jx7ship", { is_subagent: true, parent_conversation_id: w.teamConv, ship_target_key: "task:ct-11" }),
        // A Task-tool subagent the daemon synced with the message that started it, and a typed send: a worker
        // (lib/priorityPassSchedule isWorker), so the replay never reads it, as with jx7sub.
        taskTool: await make("jx7task", { is_subagent: true, parent_conversation_id: w.teamConv, parent_message_uuid: "msg-1" }),
        // A worker nobody typed in, only pinning: never read, asked about or placed.
        idle: await make("jx7idle", { is_subagent: true, parent_conversation_id: w.teamConv, spawned_by_conversation_id: w.teamConv }),
      };
    });
    await w.send(w.ana, w.teamConv, w.now - 3 * H, "retry the flaky grader calls");
    await w.t.run((ctx) => ctx.db.insert("thread_state_events", { conversation_id: w.teamConv, user_id: w.ana, at: w.now - 2 * H, text: "Grader retries landed", status: "working", serves: "pri-1/s1" }));
    await w.send(w.ana, w.teamConv, w.now - H, "LATER typed message");
    await w.send(w.ana, worker, w.now - 2.5 * H, "spawned worker");
    await w.send(w.ana, sub, w.now - 2.4 * H, "spawned subagent");
    await w.send(w.ana, ship, w.now - 2.35 * H, "ship it");
    await w.send(w.ana, taskTool, w.now - 2.3 * H, "task tool subagent");
    await w.send(w.ana, w.oldConv, w.now - 2 * H, "answer the billing question");
    await w.t.run((ctx) => ctx.db.insert("thread_state_events", { conversation_id: w.oldConv, user_id: w.ana, at: w.now - 1.5 * H, text: "Billing export shipped", status: "working" }));
    await w.send(w.ana, role, w.now - 2 * H, "duty");
    await w.pin(w.ana, idle, w.now - 2.2 * H, "Worker progress");
    const seeded = [{
      short_id: "pri-1", title: "Grader", summary: "Grader", status: "active", person_pos: null, ai_rank: null, serves: null, last_active_at: 1, sessions: [],
      tasks: [{ short_id: "ct-11", title: "Retry flaky grader calls", status: "in_progress", by: "pass" }], plans: [],
    }];
    model.reply = (p) => {
      if (p.includes("retry the flaky grader")) {
        // As of its first typed message: no later message, no pin yet, no serves hint.
        for (const later of ["LATER typed message", "Grader retries landed", "serves"]) expect(p).not.toContain(later);
        expect(p).toContain('task ct-11 "Retry flaky grader calls" (in_progress)');
        return answer("pri-1");
      }
      expect(p).not.toContain("Worker progress");
      // The later session sees the earlier ones as examples under its priority.
      expect(p).toContain('sessions: "Session jx7work"; "Session jx7team"');
      return answer("new");
    };
    const r = await w.t.action(fn.priorityClassifierEval.evalClassify, { user_id: w.ana, workspace: w.team, window_start: w.now - DAY, window_end: w.now, priorities: seeded });
    // The replay names each session by its conversation id (a short id is shared by other conversations); read back as short ids here.
    const shortOf = new Map<string, string>(await w.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).map((c: any) => [String(c._id), c.short_id] as [string, string])));
    const short = (id: string | null) => (id ? shortOf.get(id) ?? id : null);
    // A known gap: the replay reads through passInputs, which drops workers (jx7sub, jx7ship, jx7task), while live still classifies typed-in workers.
    expect(r.placements.map((p: any) => [short(p.session), p.choice, p.asks.map((a: any) => a.trigger), short(p.inherited_from ?? null)])).toEqual([
      ["jx7team", { priority: "pri-1" }, ["message"], null],
      ["jx7work", { priority: "pri-1" }, [], "jx7team"],
      ["jx7old", "new", ["message", "pin"], null],
    ]);
    expect(classifierPrompts().filter((p) => p.includes("Billing export shipped"))).toHaveLength(1);
    expect(r.sessions_read.map((s: any) => short(s.id)).sort()).toEqual(["jx7old", "jx7role", "jx7team", "jx7work"]);
    expect(classifierPrompts().some((p) => p.includes("spawned subagent") || p.includes("ship it") || p.includes("task tool subagent"))).toBe(false);
    expect(r.priorities[0].sessions.map((s: any) => short(s.id))).toEqual(["jx7work", "jx7team"]);
    expect(r.cost_usd).toBeGreaterThan(0);
    expect((await w.conversation(w.teamConv))?.priority_id).toBeUndefined();
    expect(await classifications(w)).toHaveLength(0);
  });

  test("the replay's facts ask nothing of a session before the person first typed there, and nothing of one they never typed in", async () => {
    const w = await classifierWorld();
    const idle = await w.t.run((ctx) => ctx.db.insert("conversations", {
      user_id: w.ana, agent_type: "claude_code", session_id: "jx7idle", short_id: "jx7idle", title: "Worker", team_id: w.acme, is_private: false, team_visibility: "full",
      started_at: 1, updated_at: 1, message_count: 3, status: "active", is_subagent: true, parent_conversation_id: w.teamConv, spawned_by_conversation_id: w.teamConv,
    } as any));
    const fresh = await w.t.run((ctx) => ctx.db.insert("conversations", {
      user_id: w.ana, agent_type: "claude_code", session_id: "jx7frsh", short_id: "jx7frsh", title: "Fresh", team_id: w.acme, is_private: false, team_visibility: "full",
      started_at: 1, updated_at: 1, message_count: 3, status: "active",
    } as any));
    await w.pin(w.ana, idle, w.now - 3 * H, "Worker progress");
    await w.pin(w.ana, fresh, w.now - 3 * H, "Agent's first pin");
    await w.send(w.ana, fresh, w.now - 2 * H, "now look at the grader");
    const facts = await w.t.query(fn.priorityClassifierEval.evalFacts, {
      workspace: w.team, tasks: [], until: w.now,
      sessions: [{ conversation_id: idle, first_at: w.now - 3 * H }, { conversation_id: fresh, first_at: w.now - 3 * H }],
    });
    expect(facts.sessions.map((x: any) => [x.title, x.parent, x.asks.map((a: any) => [a.trigger, a.at])])).toEqual([["Fresh", null, [["message", w.now - 2 * H]]]]);
  });

  test("the replay's facts give a plain `cast spawn` peer its spawner as parent, a peer that went on to lead an agent team included, and none to sessions live never files that way", async () => {
    const w = await classifierWorld();
    const ids = await w.t.run(async (ctx) => {
      const task = await ctx.db.insert("tasks", { user_id: w.ana, short_id: "ct-77", title: "Judge", status: "open", task_type: "task", priority: "medium", source: "human", created_at: 1, updated_at: 1 } as any);
      const make = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, title: short_id, team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 3, status: "active", spawned_by_conversation_id: w.teamConv, ...fields,
      } as any);
      return [
        await make("jx7peer", {}),
        await make("jx7lead", { agent_team_name: "crew", agent_name: "team-lead" }),
        await make("jx7mate", { agent_team_name: "crew", agent_name: "researcher" }),
        await make("jx7ship", { ship_target_key: "task:ct-11" }),
        await make("jx7revw", { review_of_task_id: task }),
      ];
    });
    const facts = await w.t.query(fn.priorityClassifierEval.evalFacts, { workspace: w.team, tasks: [], until: w.now, sessions: ids.map((id) => ({ conversation_id: id, first_at: w.now - H })) });
    expect(facts.sessions.map((x: any) => [x.title, x.parent])).toEqual([["jx7peer", String(w.teamConv)], ["jx7lead", String(w.teamConv)]]);
  });

  test("measuring a cadence, the replay's facts ask at each typed message in the window and none after it, each seeing the pin as of then", async () => {
    const w = await classifierWorld();
    await w.send(w.ana, w.teamConv, w.now - 3 * H, "retry the flaky grader calls");
    await w.t.run((ctx) => ctx.db.insert("thread_state_events", { conversation_id: w.teamConv, user_id: w.ana, at: w.now - 2.5 * H, text: "Grader retries landed", status: "working" }));
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "now the timeout path");
    await w.send(w.ana, w.teamConv, w.now - H, "after the window");
    const facts = await w.t.query(fn.priorityClassifierEval.evalFacts, { workspace: w.team, sessions: [{ conversation_id: w.teamConv, first_at: w.now - 4 * H }], tasks: [], every_message: true, until: w.now - 1.5 * H });
    const asks = facts.sessions[0].asks;
    expect(asks.map((a: any) => [a.trigger, a.at, a.chars])).toEqual([["message", w.now - 3 * H, 28], ["message", w.now - 2 * H, 20]]);
    expect(asks[0].session.pin).toBeNull();
    expect(asks[0].session.typed).toEqual(["retry the flaky grader calls"]);
    expect(asks[1].session.pin).toMatchObject({ text: "Grader retries landed" });
    expect(asks[1].session.typed).toEqual(["retry the flaky grader calls", "now the timeout path"]);
  });

  test("a plan with no new priority asks for no re-run", async () => {
    const w = await classifierWorld();
    await w.t.mutation(pass.applyPlan, {
      user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [{ short_id: "pri-1", patch: { title: "Trusted evals, renamed" } }], merges: [], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    const reruns = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name === "priorityClassifier:rerun"));
    expect(reruns).toHaveLength(0);
  });
});
