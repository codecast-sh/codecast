// Known links map a session at creation, with no pass run (lib/priorityLinks.ts),
// the person's corrections stand against links, and an inbound issue sync
// closing or reopening a linked task settles its priority. The critical path
// itself is priorityLinks.test.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { spawnSessionCore } from "./spawn";
import { linkFromPlan, linkFromStart, linkFromTask, settleLinkedTask } from "./lib/priorityLinks";
import { inheritLink } from "./lib/priorityLinkWrite";
import { isWorker } from "./lib/priorityPassSchedule";
import { performApplyOwnersChange } from "./sessionOwnership";
import { showFor } from "./priorityRead";
import { TASK, SOURCE, ADA, apply, engineCtx, sameIssue } from "./issueSync.testkit";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);

const TOKEN = "cc_test_priority_links_ada";
const BEA_TOKEN = "cc_test_priority_links_bea";
const NOW = Date.now();

/**
 * Ada's personal workspace holds pri-1, linking task ct-1 and plan pl-1 (which
 * holds ct-3), and pri-2, linking nothing. Bea owns pri-9. Sessions: cTask
 * links ct-1, cPin and cDec are mapped to pri-1 (by the pass), cOther to
 * pri-2 (by the pass), cFree to nothing.
 */
async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    for (const [u, token] of [[ada, TOKEN], [bea, BEA_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    }
    // Priorities is on for both, so it is on in their personal workspaces too.
    const home = await ctx.db.insert("teams", { name: "Home", created_at: NOW, features: { priorities: true } } as any);
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: home, role: "member", joined_at: 1 } as any);
    const ws = `user:${ada}`;
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-1", title: "Ship it", summary: "", status: "active", ai_rank: 1,
      refs: [{ kind: "task", id: "ct-1", by: "pass" }, { kind: "plan", id: "pl-1", by: "pass" }],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 2,
    } as any);
    const p2 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 2, refs: [],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 1,
    } as any);
    const p9 = await ctx.db.insert("priorities", {
      user_id: bea, workspace: `user:${bea}`, short_id: "pri-9", title: "Bea's", summary: "", status: "active", ai_rank: 1,
      refs: [], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any);
    const conv = (short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: `sess-${short_id}`, short_id, title: short_id,
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active", ...fields,
    } as any);
    const cTask = await conv("jx7task");
    const cPin = await conv("jx7pin1", { priority_id: p1 });
    const cDec = await conv("jx7dec1", { priority_id: p1 });
    const cOther = await conv("jx7oth1", { priority_id: p2 });
    const cFree = await conv("jx7free");
    const plan = await ctx.db.insert("plans", { user_id: ada, workspace: ws, short_id: "pl-1", title: "Plan", status: "active", source: "human", created_at: NOW, updated_at: NOW } as any);
    const task = (short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("tasks", {
      user_id: ada, workspace: ws, short_id, title: short_id, status: "open", task_type: "task", priority: "medium", source: "human",
      created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const ct1 = await task("ct-1", { conversation_ids: [cTask] });
    const ct3 = await task("ct-3", { plan_id: plan });
    return { ada, bea, p1, p2, p9, cTask, cPin, cDec, cOther, cFree, ct1, ct3 };
  });
  return { t, ...ids };
}

const convOf = (t: any, id: Id<"conversations">) => t.run((ctx: any) => ctx.db.get(id));
/** A plain `cast spawn` from the session `spawner` names. */
const spawnPeer = async (t: any, spawner: string): Promise<Id<"conversations">> =>
  (await t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, project_path: "/tmp/x", prompt: "go", spawner_session: spawner })).conversation_id;

describe("a known link maps a session at creation, with no pass", () => {
  const startIn = (t: any, ada: Id<"users">, session_id: string, start: Record<string, string>, agent_type = "claude_code") =>
    t.withIdentity({ subject: `${ada}|session` }).mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type, session_id, ...start }] });
  const bySession = (t: any, session_id: string) => t.run((ctx: any) => ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", session_id)).first());
  const planNamed = (t: any, short_id: string) => t.run((ctx: any) => ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", short_id)).first());

  test("a session started from a priority's Start, and its priority's count follows; a milestone key an older tab sends is ignored", async () => {
    const { t, ada, p1 } = await world();
    await startIn(t, ada, "stub-start", { priority: "pri-1", priority_step: "s2" });
    const conv = await bySession(t, "stub-start");
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(conv.priority_set_by).toBe("link");
    expect(conv.priority_step_key).toBeUndefined();
    expect((await t.run((ctx: any) => ctx.db.get(p1))).session_count).toBe(3);
  });

  test("Start with a plan beside it links the priority and binds no plan, not even one the priority links", async () => {
    const { t, ada, p1 } = await world();
    await startIn(t, ada, "stub-plan", { priority: "pri-1", plan: "pl-1" });
    const conv = await bySession(t, "stub-plan");
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(conv.active_plan_id).toBeUndefined();
    expect((await planNamed(t, "pl-1")).current_session_id).toBeUndefined();
  });

  test("a hosted Start links when created, and a replayed create takes back nothing moved since", async () => {
    const { t, ada, p1, p2 } = await world();
    const start = { priority: "pri-1" };
    await startIn(t, ada, "stub-hosted", start, "codecast");
    const conv = await bySession(t, "stub-hosted");
    expect(String(conv.priority_id)).toBe(String(p1));
    // The session moves to pri-2 (as a pass would); then the outbox re-fires the create.
    await t.run((ctx: any) => ctx.db.patch(conv._id, { priority_id: p2, priority_set_by: undefined }));
    await startIn(t, ada, "stub-hosted", start, "codecast");
    expect(String((await bySession(t, "stub-hosted")).priority_id)).toBe(String(p2));
  });

  test("Start on someone else's priority maps nothing", async () => {
    const { t, ada } = await world();
    await startIn(t, ada, "stub-other", { priority: "pri-9" });
    expect((await bySession(t, "stub-other")).priority_id).toBeUndefined();
  });

  test("a task or plan links no role's seat, trigger's run, workflow session or subagent to a priority; the person's own session it does", async () => {
    const { t, ada } = await world();
    const out = await t.run(async (ctx: any) => {
      const seat = await ctx.db.insert("org_roles", { title: "Head of Evals", created_at: NOW });
      const agentTask = await ctx.db.insert("agent_tasks", { user_id: ada, title: "Nightly", prompt: "check", status: "scheduled", created_at: NOW });
      const runRow = await ctx.db.insert("workflow_runs", { user_id: ada, status: "running", created_at: NOW });
      const make = (short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
        user_id: ada, agent_type: "claude_code", session_id: `sess-${short_id}`, short_id, title: short_id, started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active", ...fields,
      });
      const plan = await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", "pl-1")).first();
      const kinds: Array<[string, Record<string, unknown>]> = [
        ["jx7seat", { standing_role_id: seat }],
        ["jx7trig", { agent_task_id: agentTask }],
        ["jx7stat", { workflow_run_id: runRow, is_workflow_sub: true }],
        ["jx7sub1", { is_subagent: true }],
        ["jx7mine", {}],
      ];
      const res: Array<[string, boolean, boolean]> = [];
      for (const [id, fields] of kinds) {
        const a = await make(`${id}a`, fields);
        const b = await make(`${id}b`, fields);
        res.push([id, await linkFromTask(ctx, await ctx.db.get(a), { short_id: "ct-1" }), await linkFromPlan(ctx, await ctx.db.get(b), plan)]);
      }
      return res;
    });
    expect(out).toEqual([["jx7seat", false, false], ["jx7trig", false, false], ["jx7stat", false, false], ["jx7sub1", false, false], ["jx7mine", true, true]]);
  });

  test("`cast task start` on a task a priority links, directly or through its plan", async () => {
    const { t, ada, p1, cFree } = await world();
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "in_progress", conversation_id: "sess-jx7free" });
    const conv = await convOf(t, cFree);
    expect([String(conv.priority_id), conv.priority_set_by]).toEqual([String(p1), "link"]);
    // ct-3 is linked only through pl-1.
    const viaPlan = await t.run(async (ctx: any) => {
      const id = await ctx.db.insert("conversations", {
        user_id: ada, agent_type: "claude_code", session_id: "sess-jx7via1", short_id: "jx7via1", title: "via", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
      });
      const task = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", "ct-3")).first();
      return { id, linked: await linkFromTask(ctx, await ctx.db.get(id), task) };
    });
    expect(viaPlan.linked).toBe(true);
    expect(String((await convOf(t, viaPlan.id)).priority_id)).toBe(String(p1));
  });

  describe("a session the person starts on a task or plan a priority links is theirs, filed under it, never a worker", () => {
    // pl-1 (which pri-1 links, holding ct-3) and pl-2 (no priority links it, holding ct-4) were both made by
    // cFree, so a worker on either would nest under cFree (lib/taskLaunch resolveWorkerParentConversation).
    async function plans() {
      const w = await world();
      await w.t.run(async (ctx: any) => {
        const pl1 = await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", "pl-1")).first();
        await ctx.db.patch(pl1._id, { created_from_conversation_id: w.cFree });
        const pl2 = await ctx.db.insert("plans", { user_id: w.ada, workspace: `user:${w.ada}`, short_id: "pl-2", title: "Unlinked", status: "active", source: "human", created_at: NOW, updated_at: NOW, created_from_conversation_id: w.cFree });
        await ctx.db.insert("tasks", { user_id: w.ada, workspace: `user:${w.ada}`, short_id: "ct-4", title: "ct-4", status: "open", task_type: "task", priority: "medium", source: "human", plan_id: pl2, created_at: NOW, updated_at: NOW });
      });
      return w;
    }
    const pressStart = async (t: any, ada: Id<"users">, short_id: string) => (await t.withIdentity({ subject: `${ada}|session` }).mutation(api.tasks.assignToAgent, { short_id, agent_type: "claude_code" })).conversationId;
    const placement = async (t: any, id: Id<"conversations">) => {
      const c = await convOf(t, id);
      return { parent: c.parent_conversation_id ? String(c.parent_conversation_id) : null, worker: isWorker(c), priority: c.priority_id ? String(c.priority_id) : null, by: c.priority_set_by ?? null };
    };

    test("Start on a task whose plan a priority links", async () => {
      const { t, ada, p1 } = await plans();
      expect(await placement(t, await pressStart(t, ada, "ct-3"))).toEqual({ parent: null, worker: false, priority: String(p1), by: "link" });
    });

    test("Start on a task in a plan no priority links still nests under the plan's maker", async () => {
      const { t, ada, cFree } = await plans();
      expect(await placement(t, await pressStart(t, ada, "ct-4"))).toEqual({ parent: String(cFree), worker: true, priority: null, by: null });
    });

    test("`cast task start --spawn` from an orchestrating session stays its worker", async () => {
      const { t, cFree } = await plans();
      const { conversationId } = await t.mutation(api.tasks.spawnForTask, { api_token: TOKEN, short_id: "ct-3" });
      expect((await placement(t, conversationId)).parent).toBe(String(cFree));
    });

    test("the repair un-nests a Start made before the fix and files it; a second run changes nothing", async () => {
      const { t, ada, p1, cFree } = await plans();
      const old = await t.run(async (ctx: any) => {
        const task = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", "ct-3")).first();
        return ctx.db.insert("conversations", {
          user_id: ada, agent_type: "claude_code", session_id: "sess-jx7old1", short_id: "jx7old1", title: "old Start", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
          active_task_id: task._id, active_plan_id: task.plan_id, parent_conversation_id: cFree, is_subagent: true,
        });
      });
      const run = (dryRun: boolean) => t.mutation(internal.priorityStartRepair.run, { sessions: [old], dryRun });
      expect((await run(true)).out[0].result).toBe("would repair");
      expect((await placement(t, old)).parent).toBe(String(cFree));
      expect((await run(false)).out[0].result).toBe("repaired");
      expect(await placement(t, old)).toEqual({ parent: null, worker: false, priority: String(p1), by: "link" });
      expect((await run(false)).out[0].result).toBe("not a nested Start");
    });

    test("a session composed from the task, or from the plan, a priority links", async () => {
      const { t, ada, p1 } = await plans();
      const ids = await t.run(async (ctx: any) => ({
        task: (await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", "ct-3")).first())._id,
        plan: (await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", "pl-1")).first())._id,
      }));
      await startIn(t, ada, "stub-from-task", { linked_object: { type: "task", id: ids.task } } as any);
      await startIn(t, ada, "stub-from-plan", { linked_object: { type: "plan", id: ids.plan } } as any);
      for (const s of ["stub-from-task", "stub-from-plan"]) {
        expect(await placement(t, (await bySession(t, s))._id)).toEqual({ parent: null, worker: false, priority: String(p1), by: "link" });
      }
    });
  });

  test("a plan bind on a plan a priority links, and not over an existing mapping", async () => {
    const { t, p1, p2, cFree, cOther } = await world();
    await t.mutation(api.plans.bindSession, { api_token: TOKEN, short_id: "pl-1", session_id: "sess-jx7free" });
    expect(String((await convOf(t, cFree)).priority_id)).toBe(String(p1));
    await t.mutation(api.plans.bindSession, { api_token: TOKEN, short_id: "pl-1", session_id: "sess-jx7oth1" });
    expect(String((await convOf(t, cOther)).priority_id)).toBe(String(p2));
  });

  test("a Task-tool subagent the daemon syncs rolls up under its parent: no link, no count", async () => {
    const { t, ada, p1, cPin } = await world();
    const child = await t.mutation(api.conversations.createConversation, {
      api_token: TOKEN, user_id: ada, agent_type: "claude_code", session_id: "sub-1", project_path: "/tmp/x", parent_conversation_id: String(cPin),
    } as any);
    expect((await convOf(t, child)).priority_id).toBeUndefined();
    expect((await t.run((ctx: any) => ctx.db.get(p1))).session_count).toBe(2);
  });

  test("a handoff inherits its source's priority", async () => {
    const { t, ada, p1, cDec } = await world();
    const { conversationId } = await t.run(async (ctx: any) => spawnSessionCore(ctx, ada, { handoffFrom: await ctx.db.get(cDec), projectPath: "/tmp/x" }));
    const conv = await convOf(t, conversationId);
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(conv.priority_step_key).toBeUndefined();
  });

  test("a fork another person makes of a shared session is not mapped to the owner's priority", async () => {
    const { t, bea, cDec } = await world();
    await t.run((ctx: any) => ctx.db.patch(cDec, { share_token: "share-dec" }));
    const forkId = await t.withIdentity({ subject: `${bea}|session` }).mutation(api.conversations.forkConversation, { share_token: "share-dec" });
    const conv = await convOf(t, forkId);
    expect(String(conv.user_id)).toBe(String(bea));
    expect(conv.priority_id).toBeUndefined();
  });

  test("Start from a session listed to a team never maps it to a personal priority", async () => {
    const { t, ada } = await world();
    const conv = await t.run(async (ctx: any) => {
      const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW });
      await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 });
      return ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "sess-listed", short_id: "jx7list", title: "listed",
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active",
      });
    });
    expect(await t.run((ctx: any) => linkFromStart(ctx, ada, conv, "pri-1"))).toBe(false);
    expect((await convOf(t, conv)).priority_id).toBeUndefined();
  });

  test("a worker in a team follows its parent onto a personal priority only when the parent was filed there across", async () => {
    const { t, ada, p1 } = await world();
    const ids = await t.run(async (ctx: any) => {
      const team = (await ctx.db.query("team_memberships").collect()).find((m: any) => String(m.user_id) === String(ada)).team_id;
      const listed = { user_id: ada, team_id: team, agent_type: "claude_code", started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active" };
      const across = await ctx.db.insert("conversations", { ...listed, session_id: "s-across", short_id: "jx7acr1", title: "a", priority_id: p1, priority_set_by: "person", priority_across: true });
      // Filed in its own workspace, then shared with the team: it is no longer where it was filed, and no filing across.
      const drifted = await ctx.db.insert("conversations", { ...listed, session_id: "s-drift", short_id: "jx7drf1", title: "d", priority_id: p1, priority_set_by: "person" });
      const child = (tag: string) => ctx.db.insert("conversations", { ...listed, session_id: `s-${tag}`, short_id: `jx7${tag}`, title: tag });
      return { across, drifted, a: await child("chA01"), d: await child("chD01") };
    });
    expect(await t.run((ctx: any) => inheritLink(ctx, ids.a, ids.across, ada))).toBe(true);
    const a = await convOf(t, ids.a);
    expect(String(a.priority_id)).toBe(String(p1));
    expect(a).toMatchObject({ priority_set_by: "link", priority_across: true });
    expect(await t.run((ctx: any) => inheritLink(ctx, ids.d, ids.drifted, ada))).toBe(false);
    expect((await convOf(t, ids.d)).priority_id).toBeUndefined();
  });

  test("a `cast spawn --subagent` worker inherits nothing from its parent: priorities read only the places the person types", async () => {
    const { t, ada, cDec } = await world();
    const { conversationId } = await t.run((ctx: any) => spawnSessionCore(ctx, ada, { subagentFields: { parent_conversation_id: cDec, is_subagent: true }, projectPath: "/tmp/x" }));
    const conv = await convOf(t, conversationId);
    expect(conv.priority_id).toBeUndefined();
  });

  test("a `cast spawn --subagent` worker a person takes over takes its parent's priority then, and the pass reads it as theirs", async () => {
    const { t, ada, p1, cDec } = await world();
    await t.run(async (ctx: any) => {
      const home = (await ctx.db.query("teams").collect())[0];
      await ctx.db.patch(home._id, { features: { ...home.features, session_owners: true } });
    });
    const { conversationId } = await t.run((ctx: any) => spawnSessionCore(ctx, ada, { subagentFields: { parent_conversation_id: cDec, is_subagent: true }, projectPath: "/tmp/x" }));
    expect((await convOf(t, conversationId)).priority_id).toBeUndefined();
    await t.run((ctx: any) => performApplyOwnersChange(ctx, ada, { session_id: String(conversationId), take_over: true }));
    const conv = await convOf(t, conversationId);
    expect(conv.parent_released_at).toBeGreaterThan(0);
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(isWorker(conv)).toBe(false);
  });

  test("a `cast spawn --subagent` worker a person joins as an owner, its parent kept, takes its parent's priority and stands on its list", async () => {
    const { t, ada, p1, cDec } = await world();
    await t.run(async (ctx: any) => {
      const home = (await ctx.db.query("teams").collect())[0];
      await ctx.db.patch(home._id, { features: { ...home.features, session_owners: true } });
    });
    const { conversationId } = await t.run((ctx: any) => spawnSessionCore(ctx, ada, { subagentFields: { parent_conversation_id: cDec, is_subagent: true }, projectPath: "/tmp/x" }));
    await t.run((ctx: any) => performApplyOwnersChange(ctx, ada, { session_id: String(conversationId), add: [String(ada)] }));
    const conv = await convOf(t, conversationId);
    expect(conv.parent_released_at).toBeUndefined();
    expect(String(conv.parent_conversation_id)).toBe(String(cDec));
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(isWorker(conv)).toBe(false);
    const shown = await t.run((ctx: any) => showFor(ctx, ada, "pri-1"));
    expect(("error" in shown ? [] : shown.items).map((i: any) => i.id)).toContain(String(conversationId));
  });

  test("a peer (plain `cast spawn`) starts under its spawner's priority as a first guess, even when the person placed the spawner", async () => {
    const { t, ada, p1, cDec } = await world();
    await t.run((ctx: any) => ctx.db.patch(cDec, { priority_set_by: "person" }));
    const conversationId = await spawnPeer(t, "jx7dec1");
    const conv = await convOf(t, conversationId);
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(conv.priority_set_by).toBe("classifier");
    expect((await t.run((ctx: any) => ctx.db.get(p1))).session_count).toBe(3);
    // Another path that names a spawner without nesting (a ship session whose requester was put away) takes nothing.
    const ship = await t.run((ctx: any) => spawnSessionCore(ctx, ada, { spawnerConversationId: cDec, projectPath: "/tmp/x" }));
    expect((await convOf(t, ship.conversationId)).priority_id).toBeUndefined();
  });

  test("a peer's guessed priority gives way to a task link elsewhere; a peer of an unfiled spawner gets none", async () => {
    const { t, p2 } = await world();
    const conversationId = await spawnPeer(t, "jx7oth1");
    expect(String((await convOf(t, conversationId)).priority_id)).toBe(String(p2));
    expect(await t.run(async (ctx: any) => linkFromTask(ctx, await ctx.db.get(conversationId), { short_id: "ct-1" }))).toBe(true);
    expect((await convOf(t, conversationId)).priority_set_by).toBe("link");
    expect((await convOf(t, await spawnPeer(t, "jx7free"))).priority_id).toBeUndefined();
  });

  test("a fork inherits its source's priority", async () => {
    const { t, p1 } = await world();
    const res: any = await t.mutation(api.conversations.forkFromMessage, { api_token: TOKEN, conversation_id: "jx7dec1" });
    const forkId = res?.conversation_id ?? res;
    const conv = await convOf(t, forkId);
    expect(String(conv.priority_id)).toBe(String(p1));
    expect(conv.priority_step_key).toBeUndefined();
  });
});

describe("the person's corrections stand against links", () => {
  test("a link never moves a session the person placed", async () => {
    const { t, p2, cFree } = await world();
    await t.run((ctx: any) => ctx.db.patch(cFree, { priority_id: p2, priority_set_by: "person" }));
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "in_progress", conversation_id: "sess-jx7free" });
    expect(String((await convOf(t, cFree)).priority_id)).toBe(String(p2));
  });

  test("a link never maps a session to a priority the person said it is not part of", async () => {
    const { t, ada, p1, cFree } = await world();
    await t.run((ctx: any) => ctx.db.patch(cFree, { priority_not: [p1] }));
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "in_progress", conversation_id: "sess-jx7free" });
    expect((await convOf(t, cFree)).priority_id).toBeUndefined();
    expect(await t.run((ctx: any) => linkFromStart(ctx, ada, cFree, "pri-1"))).toBe(false);
    expect((await convOf(t, cFree)).priority_id).toBeUndefined();
  });
});

describe("an inbound issue sync closing or reopening a task", () => {
  test("settles the priority linking it: done at the close's time, active again on reopen", async () => {
    const { ctx, tables, scheduled } = engineCtx({
      tasks: [{ ...structuredClone(TASK), workspace: "team:team_cc" }], issue_sync_sources: [SOURCE], users: [ADA], task_history: [], task_comments: [],
      conversations: [], entity_conversations: [],
      // Priorities on in the task's team, or a close settles nothing.
      teams: [{ _id: "team_cc", name: "CC", features: { priorities: true } }],
      priorities: [{
        _id: "pri_1", user_id: "user_owner", workspace: "team:team_cc", short_id: "pri-1", title: "Sync", summary: "", status: "active", ai_rank: 1,
        refs: [{ kind: "task", id: "ct-1", by: "pass" }], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
      }],
    });
    // The sync schedules the settle (priorityTaskSettle); run what it scheduled, as the backend would.
    const settle = async () => {
      for (const { args } of scheduled.splice(0)) if (args?.taskId) await settleLinkedTask(ctx, args.taskId, args.planIds);
    };
    await apply(ctx, { source_id: "src_1", issue: sameIssue({ state: { id: "s_done", name: "Done", type: "completed" } }) });
    expect(tables.priorities[0].status).toBe("active");
    await settle();
    const closedAt = tables.tasks[0].closed_at;
    expect(tables.priorities[0]).toMatchObject({ status: "done", done_at: closedAt, critical_done: 1, critical_total: 1 });
    await apply(ctx, { source_id: "src_1", issue: sameIssue({ state: { id: "s_doing", name: "In Progress", type: "started" }, updatedAt: "2026-09-01T12:00:00.000Z" }) });
    await settle();
    expect(tables.tasks[0].status).toBe("in_progress");
    expect(tables.priorities[0]).toMatchObject({ status: "active", critical_done: 0, critical_total: 1 });
    expect(tables.priorities[0].done_at).toBeUndefined();
  });
});
