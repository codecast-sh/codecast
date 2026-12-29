// One Ship control (docs/architecture/ship.md): the one server action every
// Ship press reaches, from a task, a session, a pull request, a change card or
// `cast ship run`. It gathers the facts for the target, resolves the plan with
// the shared resolver (shared/contracts/shipPlan.ts), and either answers the
// line's change card (a line run parked at its card ships through its own
// ship station) or starts a ship session nested under the work it lands.
import { v } from "convex/values";
import { mutation, query } from "./functions";
import type { Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { accessJudgeFor, canAccessConversation, canAccessProject, canAccessPullRequest, canAccessTask } from "./lib/access";
import { findTaskByRef } from "./taskEvidence";
import { trialProjectOf } from "./lib/trialDecision";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { pullRequestsLinkedToConversation } from "./lib/prSessions";
import { spawnSessionCore } from "./spawn";
import { resolveSessionLaunchDevice } from "./sessionLaunch";
import { addConversationToWorkItem } from "./conversationLinks";
import { resolveTaskGitContext } from "./lib/taskLaunch";
import { answerCore } from "./sessionDecisions";
import { roleOfRun } from "./lib/actor";
import { roleMergeAllowance } from "./lib/regretRead";
import { repositoryFromRemote, normalizeSubagentCaps } from "@codecast/shared/contracts";
import { cardVerdictIndexes } from "@codecast/shared/contracts/changeCard";
import {
  SHIP_DEFAULT_MERGE,
  resolveShipPlan,
  shipBrief,
  type ShipFacts,
  type ShipPlan,
  type ShipProfileFacts,
  type ShipTarget,
  type ShipTargetKind,
} from "@codecast/shared/contracts/shipPlan";

type Ctx = { db: any; scheduler?: any };

export const shipTargetValidator = v.object({
  kind: v.union(v.literal("task"), v.literal("conversation"), v.literal("pull_request")),
  id: v.string(),
});

/** The store key and ship_runs.target_key of a target: one row per thing Ship was pressed on. */
export const shipTargetKey = (t: { kind: ShipTargetKind; id: string }) => `${t.kind}:${t.id}`;

type Gathered = {
  facts: ShipFacts;
  task: any | null;
  /** The session doing the work: the ship session nests under it when it is still in the inbox. */
  work: any | null;
  pr: any | null;
  gate: any | null;
  /** The change is part of a trial, whether or not this person may open its task. */
  trial: boolean;
};

/** The ship session's name: the change in words. The target's label opens with its id, which a title never carries. */
export function shipTitle(got: Pick<Gathered, "facts" | "task" | "work" | "pr">): string {
  const named = { pull_request: got.pr, task: got.task, conversation: got.work }[got.facts.target.kind];
  return ["Ship", named?.title?.trim()].filter(Boolean).join(" · ").slice(0, 80);
}

function profileFacts(project: any): ShipProfileFacts | null {
  const p = project?.line_profile;
  if (!p?.commands) return null;
  return { check: p.commands.check ?? null, ship: p.commands.ship ?? null, merge: p.merge ?? SHIP_DEFAULT_MERGE };
}

/** The project whose published profile covers a checkout: a task's own, else the one whose profile root holds the path.
 *  by_team_id is ROUTING: a project routed to the team can be private to its owner, so only one the shipper may read counts. */
async function projectForPath(ctx: Ctx, userId: Id<"users">, conversation: any): Promise<any | null> {
  const root = conversation?.git_root ?? conversation?.project_path;
  if (!root || !conversation.team_id) return null;
  const projects = await ctx.db.query("projects").withIndex("by_team_id", (q: any) => q.eq("team_id", conversation.team_id)).take(200);
  const judge = await accessJudgeFor(ctx as any, userId);
  for (const p of projects) {
    if (!p.line_profile?.default || !p.line_profile.root || !(root === p.line_profile.root || root.startsWith(`${p.line_profile.root}/`))) continue;
    if (await judge("projects", p)) return p;
  }
  return null;
}

const branchOf = (c: any): string | null => c?.worktree_branch ?? c?.git_branch ?? null;
const checkoutOf = (c: any): string | null => c?.worktree_path ?? c?.git_root ?? c?.project_path ?? null;
const openFirst = (prs: any[]) => [...prs].sort((a, b) => Number(b.state === "open") - Number(a.state === "open") || b.updated_at - a.updated_at)[0] ?? null;

async function readable(ctx: Ctx, userId: Id<"users">, id: any): Promise<any | null> {
  const c = id ? await ctx.db.get(id).catch(() => null) : null;
  return c && (await canAccessConversation(ctx as any, userId, c)) ? c : null;
}

/** The session a task's change lives in: the newest linked session on a branch of its own, else the newest linked one.
 *  A session on the base branch is not where a change lives: a line task links a dozen sessions (ground, analyze,
 *  review, a person's chat) that sit on main, and only the build session holds the fix, on its worktree branch. */
export async function workSessionOfTask(ctx: Ctx, userId: Id<"users">, task: any, base = "main"): Promise<any | null> {
  const ids = [...(task.conversation_ids ?? [])].reverse().slice(0, 16);
  let fallback: any = null;
  for (const id of ids) {
    const c = await readable(ctx, userId, id);
    if (!c || c.ship_target_key) continue;
    const branch = branchOf(c);
    if (branch && branch !== base) return c;
    fallback ??= c;
  }
  return fallback;
}

/**
 * `decisionId` names the change card a web press already answered on the
 * decision rail (the store's answerDecision patch lands before this runs), so
 * the gate is found even though it is no longer pending.
 */
export async function gatherShipFacts(ctx: Ctx, userId: Id<"users">, target: ShipTarget, decisionId?: string, committedBranch?: string): Promise<Gathered | { error: string }> {
  let task: any = null;
  let work: any = null;
  let pr: any = null;
  let gate: any = null;

  if (target.kind === "task") {
    task = await findTaskByRef(ctx, target.id);
    if (!task || !(await canAccessTask(ctx as any, userId, task))) return { error: "Task not found" };
    const pending = await ctx.db.query("session_decisions").withIndex("by_task", (q: any) => q.eq("task_id", task._id).eq("status", "pending")).collect();
    const isCard = (d: any) => d && d.card && d.workflow_run_id && String(d.task_id) === String(task._id) && cardVerdictIndexes(d.options ?? []);
    const named = decisionId && ctx.db.normalizeId("session_decisions", decisionId) ? await ctx.db.get(decisionId as Id<"session_decisions">) : null;
    gate = (isCard(named) ? named : pending.find(isCard)) ?? null;
    work = await workSessionOfTask(ctx, userId, task);
  } else if (target.kind === "conversation") {
    const id = ctx.db.normalizeId("conversations", target.id);
    work = id ? await readable(ctx, userId, id) : await findConversationByAnyRef(ctx as any, target.id, userId);
    if (!work || !(await canAccessConversation(ctx as any, userId, work))) return { error: "Session not found" };
    task = work.active_task_id ? await ctx.db.get(work.active_task_id).catch(() => null) : null;
  } else {
    const id = ctx.db.normalizeId("pull_requests", target.id);
    pr = id ? await ctx.db.get(id) : null;
    if (!pr || !(await canAccessPullRequest(ctx as any, userId, pr))) return { error: "Pull request not found" };
    // The session that wrote the change, not an earlier ship session shepherding it.
    const candidates = [...(pr.linked_session_ids ?? [])].reverse();
    if (pr.shepherd_conversation_id) candidates.unshift(pr.shepherd_conversation_id);
    let shepherd: any = null;
    for (const id of candidates.slice(0, 12)) {
      const c = await readable(ctx, userId, id);
      if (!c) continue;
      if (!c.ship_target_key) { work = c; break; }
      shepherd ??= c;
    }
    work ??= shepherd;
    task = pr.task_ids?.length ? await ctx.db.get(pr.task_ids[0]).catch(() => null) : (work?.active_task_id ? await ctx.db.get(work.active_task_id).catch(() => null) : null);
  }
  // A task found through its session or pull request is named only to a person who may open it. Its trial still refuses
  // the press, and its project's profile is not replaced by the one its folder would give.
  const trial = !!gate?.trial || !!(await trialProjectOf(ctx, task));
  const inProject = !!task?.project_id;
  if (target.kind !== "task" && task && !(await canAccessTask(ctx, userId, task))) task = null;
  if (!pr && work) pr = openFirst(await pullRequestsLinkedToConversation(ctx, work._id));

  const taskProject = task?.project_id ? await ctx.db.get(task.project_id).catch(() => null) : null;
  const project = inProject
    ? (taskProject && (await canAccessProject(ctx as any, userId, taskProject)) ? taskProject : null)
    : await projectForPath(ctx, userId, work);
  let projectPath = checkoutOf(work);
  if (!projectPath && task) {
    const mappings = await ctx.db.query("directory_team_mappings").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
    const g = await resolveTaskGitContext(ctx, userId, task, mappings);
    projectPath = g.git_root ?? g.project_path ?? null;
  }
  const repository = pr?.repository ?? repositoryFromRemote(work?.git_remote_url) ?? null;
  const label = target.kind === "pull_request"
    ? `${pr.repository}#${pr.number} ${pr.title}`
    : target.kind === "task"
      ? `${task.short_id} ${task.title}`
      : `session ${work.short_id ?? String(work._id).slice(0, 7)}${work.title ? ` ${work.title}` : ""}`;

  const facts: ShipFacts = {
    line: task ? await lineOfTask(ctx, task, gate) : null,
    target: { kind: target.kind, id: String(target.kind === "task" ? task._id : target.kind === "conversation" ? work._id : pr._id) },
    label,
    repository,
    branch: branchOf(work),
    base: "main",
    projectPath,
    taskShortId: task?.short_id ?? null,
    profile: profileFacts(project),
    pr: pr ? { repository: pr.repository, number: pr.number, state: pr.state, head_ref: pr.head_ref ?? null, base_ref: pr.base_ref ?? null } : null,
    lineGate: gate ? { decisionId: String(gate._id) } : null,
    sessionShortId: work ? (work.short_id ?? String(work._id).slice(0, 7)) : null,
  };
  // A flow run names the branch its change was frozen on: that snapshot ships, never the work session's live edits.
  if (committedBranch && !pr) Object.assign(facts, { branch: committedBranch, committed: true, sessionShortId: null });
  return { facts, task, work, pr, gate, trial };
}

/**
 * The line run a task is on (the card's run, else its newest) and the role
 * that owns that line, with its merge grant read the way the merge step reads
 * it (lib/regretRead roleMergeAllowance), so the grant allows a Ship merge too.
 */
async function lineOfTask(ctx: Ctx, task: any, gate: any): Promise<ShipFacts["line"]> {
  const run = gate?.workflow_run_id
    ? await ctx.db.get(gate.workflow_run_id).catch(() => null)
    : await ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", task._id)).order("desc").first();
  if (!run) return null;
  const role = await roleOfRun(ctx, run);
  if (!role) return { runId: String(run._id), role: null };
  const a = await roleMergeAllowance(ctx, role, Date.now());
  return { runId: String(run._id), role: { handle: role.handle, on: a.on, allowed: a.allowed, reason: a.reason, used: a.used, limit: a.limit } };
}

/** The latest ship run for a target, as the control renders it. */
async function latestRun(ctx: Ctx, key: string) {
  const run = await ctx.db.query("ship_runs").withIndex("by_target", (q: any) => q.eq("target_key", key)).order("desc").first();
  if (!run) return null;
  return {
    id: String(run._id),
    client_key: run.client_key ?? null,
    procedure: run.plan?.procedure ?? null,
    conversation_id: run.conversation_id ? String(run.conversation_id) : null,
    short_id: run.conversation_id ? String(run.conversation_id).slice(0, 7) : null,
    decision_id: run.decision_id ? String(run.decision_id) : null,
    workflow_run_id: run.workflow_run_id ? String(run.workflow_run_id) : null,
    created_at: run.created_at,
  };
}

/** The line run's ship and merge stations, for a Ship that answered a change card. */
async function lineStations(ctx: Ctx, runId: string | null) {
  if (!runId) return null;
  const run = await ctx.db.get(runId as Id<"workflow_runs">).catch(() => null);
  if (!run) return null;
  const node = (id: string) => run.node_statuses?.find((n: any) => n.node_id === id) ?? null;
  return {
    status: run.status,
    ship: node("ship") ? { status: node("ship").status, outcome: node("ship").outcome ?? null, preview: node("ship").result_preview ?? null } : null,
    merge: run.merge ? { branch: run.merge.branch, into: run.merge.into, pr_url: run.merge.pr_url ?? null } : null,
    fail_reason: run.fail_reason ?? null,
  };
}

/**
 * Where a ship session nests: under the work's session, else under the session
 * that asked. A worker is as good a parent as a top-level session (a ship run
 * started inside a worker tree stays in that tree); a hidden or killed one
 * hands the run up to its own parent. Null only when no live session is left,
 * and then the run is a top-level card.
 */
export async function shipParent(ctx: Ctx, userId: Id<"users">, start: any): Promise<any | null> {
  let c = start;
  for (let hops = 0; c && hops < 8; hops++) {
    const mine = String(c.user_id) === String(userId);
    if (mine && !c.inbox_killed_at && !c.inbox_dismissed_at && !c.inbox_stashed_at && !c.ship_target_key) return c;
    c = c.parent_conversation_id ? await ctx.db.get(c.parent_conversation_id).catch(() => null) : null;
  }
  return null;
}

export type StartShipResult = { run_id: string; plan: ShipPlan; conversation_id: string | null; short_id: string | null; answered_card: boolean };

export async function startShipCore(
  ctx: Ctx,
  userId: Id<"users">,
  target: ShipTarget,
  opts: { clientKey?: string; requester?: any; decisionId?: string; branch?: string; signed_in?: boolean; /** The recorded route (lib/answerRoute.ts). */ agentTab?: boolean } = {},
): Promise<StartShipResult> {
  const got = await gatherShipFacts(ctx, userId, target, opts.decisionId, opts.branch);
  if ("error" in got) throw new Error(got.error);
  // A trial's change never ships: its card's answer only records what the person would have done (learning-loop.md LL12).
  if (got.trial) throw new Error("This change is part of a trial: answering records the choice, and nothing ships");
  const plan = resolveShipPlan(got.facts);
  if (plan.blocked) throw new Error(plan.blocked);
  const key = shipTargetKey(got.facts.target);
  const now = Date.now();

  if (plan.procedure === "line_gate") {
    const index = cardVerdictIndexes(got.gate.options)!.ship;
    // The web already answered the card on its own rail (the store's
    // answerDecision, same settle); answer here only when it is still open.
    if (got.gate.status === "pending") {
      const out = await answerCore(ctx as any, { userId, signed_in: opts.signed_in }, { decision_id: String(got.gate._id), answer_index: index, agent_tab: opts.agentTab });
      if (out?.error && !/already/.test(out.error)) throw new Error(out.error);
    }
    const runId = await ctx.db.insert("ship_runs", {
      target_key: key, target_kind: target.kind, user_id: userId, plan,
      decision_id: got.gate._id, workflow_run_id: got.gate.workflow_run_id,
      ...(opts.clientKey ? { client_key: opts.clientKey } : {}), created_at: now,
    });
    return { run_id: String(runId), plan, conversation_id: null, short_id: null, answered_card: true };
  }

  const parent = (await shipParent(ctx, userId, got.work)) ?? (await shipParent(ctx, userId, opts.requester));
  // The ship session runs where the change is: a line run's branch lives in a worktree on the machine that built it
  // (often a cloud host), and its path means nothing on any other. Only a machine this person may launch on.
  const workDevice: string | null = got.work?.owner_device_id ?? null;
  const targetDeviceId = workDevice && (await resolveSessionLaunchDevice(ctx, userId, workDevice).catch(() => null)) ? workDevice : null;
  const { conversationId, shortId } = await spawnSessionCore(ctx, userId, {
    targetDeviceId,
    projectPath: got.facts.projectPath ?? undefined,
    gitRoot: got.work?.git_root ?? got.facts.projectPath ?? undefined,
    title: shipTitle(got),
    prompt: shipBrief(plan, got.facts),
    subagentFields: parent ? { parent_conversation_id: parent._id, is_subagent: true } : null,
    spawnerConversationId: opts.requester?._id,
    fleet: parent ? { device: null, caps: normalizeSubagentCaps(undefined) } : undefined,
  });
  await ctx.db.patch(conversationId, { ship_target_key: key });
  if (got.task) await addConversationToWorkItem(ctx, userId, "task", got.task, conversationId);
  const runId = await ctx.db.insert("ship_runs", {
    target_key: key, target_kind: target.kind, user_id: userId, plan, conversation_id: conversationId,
    ...(opts.clientKey ? { client_key: opts.clientKey } : {}), created_at: now,
  });
  return { run_id: String(runId), plan, conversation_id: String(conversationId), short_id: shortId, answered_card: false };
}

/**
 * The feeder of the store's shipTargets row for one target: the plan a press
 * would run now, and the latest run with what it has done. The id is the
 * target key, so the row the control reads never changes identity.
 */
export const forTarget = query({
  args: { target: shipTargetValidator },
  handler: async (ctx, { target }) => {
    const userId = await getAuthenticatedUserId(ctx);
    if (!userId) return null;
    const got = await gatherShipFacts(ctx, userId, target);
    if ("error" in got) return null;
    const key = shipTargetKey(got.facts.target);
    const run = await latestRun(ctx, key);
    return {
      _id: key,
      target: got.facts.target,
      plan: resolveShipPlan(got.facts),
      pr_id: got.pr ? String(got.pr._id) : null,
      run,
      line: run?.workflow_run_id ? await lineStations(ctx, run.workflow_run_id) : null,
    };
  },
});

const cliTargetArgs = {
  api_token: v.string(),
  task: v.optional(v.string()),
  session: v.optional(v.string()),
  pull_request_id: v.optional(v.string()),
  requester_session: v.optional(v.string()),
  // The branch that holds the change as committed (a flow run's frozen snapshot): it ships as it is.
  branch: v.optional(v.string()),
};

async function cliTarget(ctx: Ctx, userId: Id<"users">, args: { task?: string; session?: string; pull_request_id?: string }): Promise<ShipTarget> {
  if (args.task) return { kind: "task", id: args.task };
  if (args.pull_request_id) return { kind: "pull_request", id: args.pull_request_id };
  if (args.session) {
    const c = await findConversationByAnyRef(ctx as any, args.session, userId);
    if (!c) throw new Error(`Session "${args.session}" not found among your sessions`);
    return { kind: "conversation", id: String(c._id) };
  }
  throw new Error("Name what to ship: --task, --pr or --session");
}

/** `cast ship run --dry-run`: the plan, without starting it. */
export const previewFromCli = mutation({
  args: cliTargetArgs,
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    const got = await gatherShipFacts(ctx, userId, await cliTarget(ctx, userId, args), undefined, args.branch);
    if ("error" in got) throw new Error(got.error);
    return { plan: resolveShipPlan(got.facts) };
  },
});

/** `cast ship run`: the same action the web's Ship buttons dispatch. */
export const startFromCli = mutation({
  args: cliTargetArgs,
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    const requester = args.requester_session ? await findConversationByAnyRef(ctx as any, args.requester_session, userId) : null;
    return await startShipCore(ctx, userId, await cliTarget(ctx, userId, args), { requester, branch: args.branch });
  },
});
