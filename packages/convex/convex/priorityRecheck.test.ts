// A milestone the pass judges is judged again when its work goes live
// (ct-103719, lib/priorityRecheck.ts, priorityRecheck.ts): a pull request of
// one of its sessions merging, a deploy carrying one of its sessions' commits,
// or one of its sessions pinning done each ask; a burst costs one call; a
// done verdict writes the pass's judged done and the done detector finishes
// the priority; a person's done state and a milestone with tasks or pull
// requests are never judged; the call spends from the pass's daily ceiling.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { performSetThreadState } from "./conversations";
import { pullRequestMoved } from "./lib/priorityLinks";
import { RECHECK_DEBOUNCE_MS, RECHECK_GAP_MS, RECHECK_HOLD_USD, RECHECK_MAX_WAIT_MS, askRecheck, debouncedDue } from "./lib/priorityRecheck";
import { PRIORITY_PASS_DAILY_USD, runBlocker } from "./priorityPassRun";
import { H, stubModel, world } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const model = stubModel();
const fn = internal as any;
type World = Awaited<ReturnType<typeof world>>;

const isRecheck = (prompt: string) => prompt.includes("# The milestone to judge");
const verdict = (done: boolean) => JSON.stringify({ reason: done ? "the work shipped" : "only part of it shipped", done });
const step = (key: string, extra: Record<string, unknown> = {}) => ({ key, title: `Milestone ${key}`, tier: "critical", tier_set_by: "pass", refs: [], done: false, ...extra });

/**
 * Ana's priority in Acme: s1 judged (no task or pull request), s2 done, s3 on
 * a task, s4 on a pull request, s5 the person marked not done. Her team
 * session sits on s1.
 */
async function recheckWorld() {
  const w = await world();
  const prio = await w.t.run(async (ctx) => {
    await ctx.db.insert("tasks", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "ct-1", title: "Grader retries", task_type: "task", priority: "medium", source: "human", status: "in_progress", created_at: 1, updated_at: 1 } as any);
    const id = await ctx.db.insert("priorities", {
      user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Trusted evals", summary: "Grader faults falling", status: "active", ai_rank: 1,
      steps: [
        step("s1"),
        step("s2", { done: true, done_at: 1 }),
        step("s3", { tier: "polish", refs: [{ kind: "task", id: "ct-1" }] }),
        step("s4", { tier: "polish", refs: [{ kind: "pr", id: "acme/app#3" }] }),
        step("s5", { tier: "polish", done_set_by: "person" }),
      ],
      first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: 1,
    } as any);
    await ctx.db.patch(w.teamConv, { priority_id: id, priority_step_key: "s1", priority_set_by: "pass" } as any);
    return id;
  });
  model.reply = (prompt) => (isRecheck(prompt) ? verdict(true) : JSON.stringify({ priorities: [], unassigned: [] }));
  return { ...w, prio };
}
type RW = Awaited<ReturnType<typeof recheckWorld>>;

const rechecks = (w: World) => w.t.run((ctx) => ctx.db.query("priority_rechecks").collect());
const priority = (w: RW) => w.t.run((ctx) => ctx.db.get(w.prio));
const onStep = (w: RW, conv: Id<"conversations">, key: string) => w.t.run((ctx) => ctx.db.patch(conv, { priority_id: w.prio, priority_step_key: key } as any));
const donePin = (w: World, conv: Id<"conversations">) => w.t.run(async (ctx: any) => performSetThreadState(ctx, (await ctx.db.get(conv))!, "Shipped the grader", "done"));
/** Runs a recheck now, as its job would once due. */
const runDue = async (w: World, id: Id<"priority_rechecks">) => {
  await w.t.run((ctx) => ctx.db.patch(id, { due_at: Date.now() - 1 }));
  await w.t.action(fn.priorityRecheck.check, { recheck_id: id });
};

describe("what asks", () => {
  test("a pull request of one of its sessions merging", async () => {
    const w = await recheckWorld();
    await w.t.run(async (ctx) => {
      const pr = await ctx.db.insert("pull_requests", { team_id: w.acme, github_pr_id: 1, repository: "acme/app", number: 7, title: "Grader", body: "", state: "merged", merged_at: w.now - H, author_github_username: "ana", linked_session_ids: [w.teamConv], created_at: 1, updated_at: 1 } as any);
      await pullRequestMoved(ctx, (await ctx.db.get(pr))!);
    });
    expect(await rechecks(w)).toMatchObject([{ priority_id: w.prio, step_key: "s1", status: "pending", events: [{ kind: "pr_merged", at: w.now - H, ref: "acme/app#7" }] }]);
  });

  test("a pull request closed unmerged asks nothing", async () => {
    const w = await recheckWorld();
    await w.t.run(async (ctx) => {
      const pr = await ctx.db.insert("pull_requests", { team_id: w.acme, github_pr_id: 1, repository: "acme/app", number: 7, title: "Grader", body: "", state: "closed", author_github_username: "ana", linked_session_ids: [w.teamConv], created_at: 1, updated_at: 1 } as any);
      await pullRequestMoved(ctx, (await ctx.db.get(pr))!);
    });
    expect(await rechecks(w)).toHaveLength(0);
  });

  test("a deploy going live with one of its sessions' commits", async () => {
    const w = await recheckWorld();
    const deploy = await w.t.run((ctx) => ctx.db.insert("deploys", {
      short_id: "dp-1", workspace: w.team, team_id: w.acme, target: "web", status: "live", trigger: "person", source: "deploy.sh", event_ids: [], carries: [],
      repository: "acme/app", sha: "abc1234", commits: [{ sha: "abc1234", subject: "Grader", conversation_id: w.teamConv }], created_at: 1, live_at: w.now - 1000, updated_at: 1,
    } as any));
    expect(await w.t.mutation(fn.priorityRecheck.onDeployLive, { deploy })).toBe(1);
    expect(await rechecks(w)).toMatchObject([{ step_key: "s1", events: [{ kind: "shipped", at: w.now - 1000, ref: "dp-1" }] }]);
  });

  test("one of its sessions pinning done; a working pin asks nothing", async () => {
    const w = await recheckWorld();
    await w.t.run(async (ctx: any) => performSetThreadState(ctx, (await ctx.db.get(w.teamConv))!, "Still going", "working"));
    expect(await rechecks(w)).toHaveLength(0);
    await donePin(w, w.teamConv);
    expect(await rechecks(w)).toMatchObject([{ step_key: "s1", events: [{ kind: "done_pin" }] }]);
  });

  test("a re-pin of the same done words asks nothing more", async () => {
    const w = await recheckWorld();
    await donePin(w, w.teamConv);
    await donePin(w, w.teamConv);
    const rows = await rechecks(w);
    expect(rows).toHaveLength(1);
    expect(rows[0].events).toHaveLength(1);
  });

  test("a done pin from a worker, a workflow station, a role's seat or a trigger's run asks nothing", async () => {
    const w = await recheckWorld();
    const sessions = await w.t.run(async (ctx) => {
      const make = (short_id: string, fields: Record<string, unknown>) =>
        ctx.db.insert("conversations", {
          user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, team_id: w.acme, is_private: false, team_visibility: "full",
          started_at: 1, updated_at: 1, message_count: 3, status: "active", priority_id: w.prio, priority_step_key: "s1", priority_set_by: "pass", ...fields,
        } as any);
      const seat = await ctx.db.insert("org_roles", { team_id: w.acme, title: "Head of Evals", created_at: 1 } as any);
      const trigger = await ctx.db.insert("agent_tasks", { user_id: w.ana, title: "Nightly", prompt: "check", status: "scheduled", created_at: 1 } as any);
      const run = await ctx.db.insert("workflow_runs", { user_id: w.ana, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any);
      const log = await make("jx7log", { workflow_run_id: run, is_workflow_primary: true, priority_id: undefined, priority_step_key: undefined });
      return {
        worker: await make("jx7work", { parent_conversation_id: w.teamConv }),
        station: await make("jx7stat", { is_subagent: true, parent_conversation_id: log }),
        "workflow sub": await make("jx7sub", { workflow_run_id: run, is_workflow_sub: true }),
        role: await make("jx7role", { standing_role_id: seat }),
        trigger: await make("jx7trig", { agent_task_id: trigger }),
      };
    });
    for (const [kind, id] of Object.entries(sessions)) {
      await donePin(w, id);
      expect({ kind, rechecks: (await rechecks(w)).length }).toEqual({ kind, rechecks: 0 });
    }
  });
});

describe("a burst costs one call", () => {
  test("later asks join the pending recheck and move it on, never past the max wait; it calls the model once and the done detector finishes the priority", async () => {
    const w = await recheckWorld();
    await donePin(w, w.teamConv);
    const [first] = await rechecks(w);
    expect(first.due_at - first.first_at).toBe(RECHECK_DEBOUNCE_MS);
    await w.t.run((ctx) => askRecheck(ctx, { priority_id: w.prio, priority_step_key: "s1" }, { kind: "pr_merged", at: w.now, ref: "acme/app#7" }));
    await w.t.run((ctx) => askRecheck(ctx, { priority_id: w.prio, priority_step_key: "s1" }, { kind: "shipped", at: w.now + 1, ref: "dp-1" }));
    const rows = await rechecks(w);
    expect(rows).toHaveLength(1);
    expect(rows[0].events.map((e) => e.kind)).toEqual(["done_pin", "pr_merged", "shipped"]);
    expect(rows[0].due_at).toBeGreaterThanOrEqual(first.due_at);
    expect(debouncedDue({ first_at: 0, due_at: RECHECK_DEBOUNCE_MS }, RECHECK_MAX_WAIT_MS)).toBe(RECHECK_MAX_WAIT_MS);

    await runDue(w, rows[0]._id);
    expect(model.prompts.filter(isRecheck)).toHaveLength(1);
    const prompt = model.prompts.filter(isRecheck)[0];
    expect(prompt).toContain("s1: Milestone s1");
    // Dated against now, so an old done pin reads as old.
    expect(prompt).toMatch(/Now: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(prompt).toMatch(/"Session jx7team" \(last active \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)\n  Pinned \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC: Shipped the grader/);
    const [settled] = await rechecks(w);
    expect(settled).toMatchObject({ status: "done", reason: "the work shipped" });
    const p = (await priority(w))!;
    const s1 = p.steps.find((s) => s.key === "s1")!;
    // The pass's provenance: judged done, no done_set_by, at its newest event's time.
    expect(s1).toMatchObject({ done: true, done_at: Math.max(...rows[0].events.map((e) => e.at)) });
    expect(s1.done_set_by).toBeUndefined();
    expect(p.steps.find((s) => s.key === "s5")).toMatchObject({ done: false, done_set_by: "person" });
    expect(p.status).toBe("done");
  });

  test("an ask after a call waits out the gap; a not-done verdict writes nothing", async () => {
    const w = await recheckWorld();
    model.reply = (prompt) => (isRecheck(prompt) ? verdict(false) : JSON.stringify({ priorities: [], unassigned: [] }));
    await donePin(w, w.teamConv);
    await runDue(w, (await rechecks(w))[0]._id);
    const [ran] = await rechecks(w);
    expect(ran.status).toBe("not_done");
    expect((await priority(w))!.steps.find((s) => s.key === "s1")!.done).toBe(false);
    expect((await priority(w))!.status).toBe("active");
    await w.t.run((ctx) => askRecheck(ctx, { priority_id: w.prio, priority_step_key: "s1" }, { kind: "done_pin", at: Date.now() }));
    const next = (await rechecks(w)).find((r) => r.status === "pending")!;
    expect(next.due_at).toBeGreaterThanOrEqual(ran.ran_at! + RECHECK_GAP_MS);
  });
});

describe("what it never judges", () => {
  test("a milestone with a task or a pull request, one the person marked, a done one, or one on a set-aside priority", async () => {
    const w = await recheckWorld();
    for (const key of ["s2", "s3", "s4", "s5"]) {
      await onStep(w, w.teamConv, key);
      await donePin(w, w.teamConv);
    }
    await onStep(w, w.teamConv, "s1");
    await w.t.run((ctx) => ctx.db.patch(w.prio, { status: "set_aside" } as any));
    await donePin(w, w.teamConv);
    expect(await rechecks(w)).toHaveLength(0);
  });

  test("a done state the person set while the model read stands", async () => {
    const w = await recheckWorld();
    await donePin(w, w.teamConv);
    const id = (await rechecks(w))[0]._id;
    await w.t.run((ctx) => ctx.db.patch(id, { due_at: Date.now() - 1 }));
    expect(await w.t.mutation(fn.priorityRecheck.claim, { recheck_id: id })).toHaveProperty("input");
    await w.t.run(async (ctx) => {
      const p = (await ctx.db.get(w.prio))!;
      await ctx.db.patch(w.prio, { steps: p.steps.map((s) => (s.key === "s1" ? { ...s, done: false, done_set_by: "person" as const } : s)) });
    });
    expect(await w.t.mutation(fn.priorityRecheck.settle, { recheck_id: id, cost_usd: 0.01, done: true, reason: "shipped" })).toBe("skipped");
    expect((await priority(w))!.steps.find((s) => s.key === "s1")).toMatchObject({ done: false, done_set_by: "person" });
  });
});

describe("what the call reads", () => {
  /** What claim hands the model for Ana's milestone `step` of `prio`, asked now. */
  const claimed = async (w: RW, prio: Id<"priorities">, step = "s1") => {
    await w.t.run((ctx) => askRecheck(ctx, { priority_id: prio, priority_step_key: step }, { kind: "pr_merged", at: Date.now() }));
    const row = (await rechecks(w)).find((r) => r.priority_id === prio && r.status === "pending")!;
    await w.t.run((ctx) => ctx.db.patch(row._id, { due_at: Date.now() - 1 }));
    const c = await w.t.mutation(fn.priorityRecheck.claim, { recheck_id: row._id });
    return c.input as { sessions: Array<{ title: string; typed: Array<{ text: string }> }> };
  };

  test("never a teammate's session on the milestone", async () => {
    const w = await recheckWorld();
    await onStep(w, w.benConv, "s1");
    expect((await claimed(w, w.prio)).sessions.map((s) => s.title)).toEqual(["Session jx7team"]);
  });

  test("never a session that left the priority's workspace", async () => {
    const w = await recheckWorld();
    // Moved to Ana's other team since: it reads there now, not in Acme.
    await onStep(w, w.oldConv, "s1");
    await w.t.run((ctx) => ctx.db.patch(w.oldConv, { team_id: w.other } as any));
    expect((await claimed(w, w.prio)).sessions.map((s) => s.title)).toEqual(["Session jx7team"]);
  });

  test("never a session filed under a team whose data may not go to the model vendor", async () => {
    const w = await recheckWorld();
    const personal = await w.t.run(async (ctx) => {
      await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: w.acme, role: "member", joined_at: 1 } as any);
      const clinic = await ctx.db.insert("teams", { name: "Clinic", invite_code: "clinic", created_at: 1, policy: { regulated_data: true } } as any);
      const clinicConv = await ctx.db.insert("conversations", {
        user_id: w.ana, team_id: clinic, is_private: true, agent_type: "claude_code", session_id: "jx7clin", short_id: "jx7clin", title: "Patient intake",
        started_at: 1, updated_at: 1, message_count: 1, status: "active",
      } as any);
      const id = await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: `user:${w.ana}`, short_id: "pri-2", title: "Laptop", summary: "going", status: "active", ai_rank: 1, steps: [step("s1")],
        first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: 2,
      } as any);
      for (const c of [clinicConv, w.personalConv]) await ctx.db.patch(c, { priority_id: id, priority_step_key: "s1" } as any);
      return id;
    });
    expect((await claimed(w, personal)).sessions.map((s) => s.title)).toEqual(["Session jx7mine"]);
  });

  test("what the person typed is only the priority owner's own messages, never a teammate's in the same session", async () => {
    const w = await recheckWorld();
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "ship the grader");
    await w.send(w.ben, w.teamConv, w.now - H, "looks finished to me");
    const [s] = (await claimed(w, w.prio)).sessions;
    expect(s.typed.map((t) => t.text)).toEqual(["ship the grader"]);
  });
});

describe("the daily ceiling", () => {
  test("a pair whose passes spent the day's ceiling gets no call; rechecks' spend counts toward the pass's ceiling", async () => {
    const w = await recheckWorld();
    await w.t.run((ctx) => ctx.db.insert("priority_pass_runs", { user_id: w.ana, workspace: w.team, started_at: Date.now() - H, finished_at: Date.now() - H, status: "ok", cursor_at: 1, model: "m", cost_usd: PRIORITY_PASS_DAILY_USD - RECHECK_HOLD_USD / 2, counts: { created: 0, updated: 0, merged: 0, mapped_sessions: 0 } }));
    await donePin(w, w.teamConv);
    await runDue(w, (await rechecks(w))[0]._id);
    expect(model.prompts.filter(isRecheck)).toHaveLength(0);
    expect((await rechecks(w))[0]).toMatchObject({ status: "skipped", error: "daily ceiling" });

    // A recheck that spent the rest blocks the next pass.
    await w.t.run((ctx) => ctx.db.insert("priority_rechecks", { user_id: w.ana, workspace: w.team, priority_id: w.prio, step_key: "s1", status: "done", first_at: Date.now() - H, due_at: Date.now() - H, events: [], model: "m", held_usd: 0, cost_usd: RECHECK_HOLD_USD }));
    expect(await w.t.run((ctx) => runBlocker(ctx, w.ana, w.team, Date.now(), false))).toMatchObject({ kind: "daily_ceiling" });
  });
});
