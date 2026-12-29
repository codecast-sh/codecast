// Rolling production back (docs/architecture/deploys.md DP19): pause first, so nothing sends the change again, then
// redeploy the earlier commit through codecast's queue (DP18), or as the target's rollback command on the machine that
// publishes it, behind whatever is going out there, and name the commit that will end it, filed as a task to whoever's
// change it took off: a revert of each commit the rollback took off, or a fix forward when one of them carries a
// migration. The pause lifts itself once that commit is green on main, not when it merges: a deploy of main's head
// while its CI runs would ship the change again.

import { v } from "convex/values";
import { internalMutation, mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { workspaceGrantsAccess } from "./lib/accessKeys";
import { teamKey, ciOf } from "./deployTargetsCi";
import { commitBySha, mainCommitsAfter, repositoryArg, targetRows } from "./deployTargetsState";
import { deployTeamFor } from "./changesDeploy";
import { requestTargetDeployCore } from "./deployTargetRequest";
import { activePauseOf, liftCore, pauseViewOf, requirePauseHolder } from "./deployPause";
import { cancelForPause, kickDispatch, sendsThroughGithub } from "./deployDispatch";
import { createTaskAs } from "./tasks";
import { emitNotification } from "./notificationRouter";
import { teamTimezone } from "./lib/teamDay";
import { ownerOfCommit, tellOwnerSession, type ChangeOwner } from "./lib/changeOwners";
import { MAX_BRIEFED_CANDIDATES } from "./lib/mainRedBrief";
import { personName } from "./lib/deployProjects";
import { PAUSE_REMIND_MS, inWorkingHours, rollbackEnding } from "@codecast/shared/contracts/deployPause";

export type RollbackResult = {
  deploy: string;
  target: string;
  sha: string;
  task: string;
  ending: "revert" | "fix_forward";
  commits: number;
  migrations: string[];
  cancelled: string[];
};

/** The owners of the newest commits a rollback took off, newest first, each session or sessionless person once with the
 *  newest of their commits. Read no further than a red main briefs: each session told is an agent turn. */
async function ownersTakenOff(ctx: any, commits: Doc<"commits">[], scope: { workspace: string; team_id?: Id<"teams"> }): Promise<Array<ChangeOwner & { sha: string }>> {
  const out: Array<ChangeOwner & { sha: string }> = [];
  for (const c of commits.slice(-MAX_BRIEFED_CANDIDATES).reverse()) {
    const o = await ownerOfCommit(ctx, c, scope);
    if (o && !out.some((x) => String(x.session?._id ?? x.user_id) === String(o.session?._id ?? o.user_id))) out.push({ ...o, sha: c.sha });
  }
  return out;
}

/**
 * Roll a repository's production back to an earlier live deploy (`of`, else the one before the current), as `by`:
 * pause, queue the rollback behind whatever is going out, cancel what the pause catches, and file what ends it.
 */
export async function rollbackCore(ctx: any, userId: Id<"users">, args: { team_id: Id<"teams">; repository: string; target?: string; of?: string; reason: string; from_session?: string; client_key?: string }): Promise<RollbackResult> {
  const workspace = teamKey(args.team_id);
  const by = await requirePauseHolder(ctx, userId, args.team_id, args.from_session);
  const reason = args.reason.trim();
  if (!reason) throw new Error("Say why production is rolled back (--reason)");
  // A target codecast can send a rollback to: one whose deploys run as a workflow (dispatched with its rollback_inputs),
  // or one a machine publishes with a rollback command (run there).
  const rollsBack = (t: Doc<"deploy_targets">) => sendsThroughGithub(t) || (!!t.rollback && !!t.device_id && !!t.root);
  const targets = (await targetRows(ctx, workspace, args.repository)).filter((t) => rollsBack(t) && (!args.target || t.name === args.target.toLowerCase()));
  if (targets.length !== 1) throw new Error(targets.length ? `More than one target of ${args.repository} can roll back; name the target` : `No target of ${args.repository} names the workflow its deploys run as, or a rollback command a machine runs, so codecast cannot send a rollback`);
  const t = targets[0];

  const asked = await requestTargetDeployCore(ctx, userId, { team_id: args.team_id, target: t.name, repository: t.repository, action: "rollback", ...(args.of ? { of: args.of } : {}), ...(args.client_key ? { client_key: args.client_key } : {}), actor: by.name.split(/\s+/)[0], paused: true });
  const row: Doc<"deploys"> = await ctx.db.get(asked._id as Id<"deploys">);
  // What it takes off production: the commits on main after the commit it puts back, up to what was live.
  const range = row.previous_sha ? await mainCommitsAfter(ctx, t.workspace, t.repository, asked.sha!, row.previous_sha) : { commits: [], known: false, truncated: false };
  // A range codecast could not read whole (unknown, or past its scan) is never called a safe revert.
  const readWhole = range.known && !range.truncated;
  const ending = readWhole ? rollbackEnding(range.commits.map((c) => ({ files: (c.files ?? []).map((f: any) => f.filename) }))) : { kind: "fix_forward" as const, migrations: [] };
  const lines = range.commits.map((c) => `- ${c.sha.slice(0, 10)} ${c.message.split("\n")[0].slice(0, 120)}`);
  // The newest change taken off answers for the task; with no owner codecast knows, whoever rolled back does.
  const owners = await ownersTakenOff(ctx, range.commits, { workspace, team_id: args.team_id });
  const lead = owners[0];
  const task = await createTaskAs(ctx, userId, {
    title: ending.kind === "revert" ? `Revert what the ${t.name} rollback took off` : `Fix forward what the ${t.name} rollback took off`,
    description: [
      `${by.name} rolled ${t.repository}'s ${t.name} back to ${asked.sha!.slice(0, 10)} (${asked.short_id}): ${reason}`,
      "",
      ending.kind === "revert"
        ? "End it with a revert of each commit below, merged to main naming this task."
        : readWhole
          ? `End it with a fix forward merged to main naming this task: a revert cannot take back the migrations in its range (${ending.migrations.join(", ")}).`
          : "End it with a fix forward merged to main naming this task: codecast could not read the range it took off, so a revert is not known to be safe.",
      "Production stays paused until that commit is green on main, then the pause lifts itself and production deploys again.",
      ...(lines.length ? ["", "Taken off production:", ...lines] : []),
    ].join("\n"),
    team_id: args.team_id,
    workspace: "team",
    priority: "high",
    assignee: String(lead?.user_id ?? userId),
  });
  const taskId = ctx.db.normalizeId("tasks", String(task.id)) as Id<"tasks">;
  const leadName = lead ? await personName(ctx, lead.user_id) : null;
  for (const o of owners) {
    if (!o.session) continue;
    const taken = `Rollback ${asked.short_id} took your change ${o.sha.slice(0, 10)} off production (${t.repository}).`;
    if (o === lead) await tellOwnerSession(ctx, o.session, `${taken} ${task.short_id} ends it and is yours: ${ending.kind === "revert" ? "a revert" : "a fix forward"} merged to main naming ${task.short_id}. Production stays paused until that commit is green on main. Read it with cast task show ${task.short_id}.`, `rollback:${asked.short_id}`);
    else await tellOwnerSession(ctx, o.session, `${taken} ${task.short_id} ends it and is with ${leadName}, whose change was the newest taken off. If yours is the cause, say so on the task.`, `rollback:${asked.short_id}`, "inform");
  }

  // A pause already standing is replaced by the rollback's, which says what ends it.
  const standing = await activePauseOf(ctx, workspace, t.repository);
  if (standing) await liftCore(ctx, standing, `rollback ${asked.short_id}`);
  const head = (await mainCommitsAfter(ctx, t.workspace, t.repository, row.previous_sha ?? null)).commits.at(-1)?.sha ?? row.previous_sha ?? asked.sha!;
  await ctx.db.insert("deploy_pauses", {
    workspace,
    team_id: args.team_id,
    repository: t.repository,
    by,
    reason: `Rollback ${asked.short_id}: ${reason}`.slice(0, 500),
    rollback: asked.short_id,
    until: { task_id: taskId, kind: ending.kind, from_sha: head, shas: range.commits.map((c) => c.sha), migrations: ending.migrations },
    created_at: Date.now(),
  });
  const cancelled = await cancelForPause(ctx, workspace, t.repository, by.name, `rolled back: ${reason}`, asked.short_id);
  return { deploy: asked.short_id, target: t.name, sha: asked.sha!, task: task.short_id, ending: ending.kind, commits: range.commits.length, migrations: ending.migrations, cancelled };
}

export const rollback = mutation({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string(), target: v.optional(v.string()), of: v.optional(v.string()), reason: v.string(), from_session: v.optional(v.string()) },
  handler: async (ctx, args) => rollbackFor(ctx, await requireUserOrToken(ctx, args.api_token), args),
});

/** Roll back as the caller (the CLI, the Deploys page): the team it names, else the repository's. */
export async function rollbackFor(ctx: any, userId: Id<"users">, args: { team_id?: Id<"teams">; repository: string; target?: string; of?: string; reason: string; from_session?: string; client_key?: string }): Promise<RollbackResult> {
  const repository = repositoryArg(args.repository);
  const team_id = args.team_id ?? (await deployTeamFor(ctx, userId, repository));
  if (!(await workspaceGrantsAccess(ctx, userId, teamKey(team_id)))) throw new Error("Not a member of that team");
  return await rollbackCore(ctx, userId, { ...args, team_id, repository });
}

// ── what ends a rollback ─────────────────────────────────────────────────────

/** Whether a commit's CI passed on main, as the target's deciding CI reads it (`ci_workflow`: a runner, a workflow, or all of GitHub's). */
async function greenOnMain(ctx: any, workspace: string, repository: string, sha: string, ciWorkflow?: string): Promise<boolean> {
  return (await ciOf(ctx, workspace, repository, sha, ciWorkflow)).state === "passed";
}

async function standingPauses(ctx: any, repository?: string): Promise<Doc<"deploy_pauses">[]> {
  const rows: Doc<"deploy_pauses">[] = await ctx.db.query("deploy_pauses").withIndex("by_lifted", (q: any) => q.eq("lifted_at", undefined)).take(200);
  return repository ? rows.filter((p) => p.repository === repository) : rows;
}

/**
 * What ends a rollback's pause, as main reads now: the green commit (the first commit after the rollback that names
 * its task, or a commit after it, whose CI passed; a newer push can cancel the ending commit's own run), still
 * waiting, or unreadable: main's commits after the rollback are more than codecast reads at once and the task's commit
 * is not among those it read, or the commit they are counted from is not on main as the team has it, so the ending may
 * be missed. An unreadable pause stays, and its reminder says so.
 */
export async function endingOf(ctx: any, p: Doc<"deploy_pauses">): Promise<{ green: string } | "waiting" | "unreadable"> {
  if (!p.until) return "waiting";
  const after = await mainCommitsAfter(ctx, p.workspace, p.repository, p.until.from_sha);
  if (!after.known) return "unreadable";
  const at = after.commits.findIndex((c) => (c.task_ids ?? []).some((id) => String(id) === String(p.until!.task_id)));
  if (at < 0) return after.truncated ? "unreadable" : "waiting";
  const ciWorkflow = (await targetRows(ctx, p.workspace, p.repository)).find((t) => t.ci_workflow)?.ci_workflow;
  for (const c of after.commits.slice(at).reverse()) if (await greenOnMain(ctx, p.workspace, p.repository, c.sha, ciWorkflow)) return { green: c.sha };
  return "waiting";
}

/** Lift each rollback's pause whose ending commit is green on main. */
export async function liftEndedPauses(ctx: any, repository?: string): Promise<string[]> {
  const lifted: string[] = [];
  for (const p of await standingPauses(ctx, repository)) {
    const ending = await endingOf(ctx, p);
    if (typeof ending === "string") continue;
    await liftCore(ctx, p, "green on main", ending.green);
    for (const t of (await targetRows(ctx, p.workspace, p.repository)).filter(sendsThroughGithub)) await kickDispatch(ctx, p.workspace, t.name);
    lifted.push(p.repository);
  }
  return lifted;
}

// ── reminders ────────────────────────────────────────────────────────────────

/**
 * Who a rollback's reminder goes to: the session behind the newest change it took off while the task is still its
 * person's (or was never a person's), else the person the task is assigned to.
 */
async function rollbackOwner(ctx: any, p: Doc<"deploy_pauses">): Promise<ChangeOwner> {
  const until = p.until!;
  const task: Doc<"tasks"> | null = await ctx.db.get(until.task_id);
  const assigneeId = task?.assignee ? ctx.db.normalizeId("users", task.assignee) : null;
  const assignee: Doc<"users"> | null = assigneeId ? await ctx.db.get(assigneeId) : null;
  const commits: Doc<"commits">[] = [];
  for (const sha of until.shas.slice(-MAX_BRIEFED_CANDIDATES)) {
    const c = await commitBySha(ctx, p.workspace, p.repository, sha);
    if (c) commits.push(c);
  }
  const lead = (await ownersTakenOff(ctx, commits, { workspace: p.workspace, team_id: p.team_id }))[0];
  if (lead && (!assignee || String(assignee._id) === String(lead.user_id))) return lead;
  return { user_id: assignee?._id ?? p.by.user_id, session: null };
}

/**
 * Remind each standing pause's owner, inside the team's working hours and at most every PAUSE_REMIND_MS: a rollback's
 * pause reminds whoever its task is with (rollbackOwner), any other the person who paused. A rollback's pause that
 * will not lift by itself also reminds the person who paused, since only they can lift it.
 */
export async function remindCore(ctx: any, now = Date.now()): Promise<number> {
  let told = 0;
  for (const p of await standingPauses(ctx)) {
    if (now - (p.reminded_at ?? p.created_at) < PAUSE_REMIND_MS) continue;
    if (!inWorkingHours(now, p.team_id ? await teamTimezone(ctx, p.team_id) : "UTC")) continue;
    const view = await pauseViewOf(ctx, p);
    const unreadable = (await endingOf(ctx, p)) === "unreadable";
    const lost = unreadable
      ? ` Codecast could not find the commit naming ${view.until?.task ?? "its task"} in what it can read of main since the rollback, so this pause may not lift by itself: lift it by hand once that commit is green on main.`
      : "";
    const message = `Production is still paused (${p.repository}): ${p.reason}. ${view.lifts}${lost}`;
    const owner: ChangeOwner = p.until ? await rollbackOwner(ctx, p) : { user_id: p.by.user_id, session: null };
    if (owner.session) await tellOwnerSession(ctx, owner.session, message, `production-paused:${p._id}:${now}`);
    const people = [...(owner.session ? [] : [owner.user_id]), ...(unreadable ? [p.by.user_id] : [])];
    if (people.length) await emitNotification(ctx, { event_type: "production_paused", entity_type: "deploy", entity_id: p.rollback ?? String(p._id), link: "/deploys", message, recipient_ids: people });
    await ctx.db.patch(p._id, { reminded_at: now });
    told++;
  }
  return told;
}

/** The pauses' sweep: lift what ended (the backstop for a CI webhook that never came), then remind. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => ({ lifted: await liftEndedPauses(ctx), reminded: await remindCore(ctx) }),
});
