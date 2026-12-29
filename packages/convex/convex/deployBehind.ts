// A deploy target that stays behind main says so (ct-112966). A target can stop moving with nothing failing: one that
// deploys itself on a push has no deploy of ours to fail (a box ran day-old code for 24 hours), and an automatic one
// whose send never comes only reads "4 commits waiting". Every 10 minutes the commit each target runs is held against
// main: once it lacks a commit that ships to it and passed CI longer ago than the target's deadline, one event is
// raised (`cast events ls`) and the person who publishes the target is told, once. Catching up raises a second event
// and clears it. A pause quiets the targets it holds, and its lift gives
// them their whole deadline again. This only
// reads and tells: nothing here sends, retries or pauses a deploy.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { commitCiState, decidingCi, deployDeadlineMs } from "@codecast/shared/contracts/deployTargets";
import { liveDeployOf } from "@codecast/shared/contracts/deploys";
import { activePauseOf } from "./deployPause";
import { sendersOf } from "./deploySenders";
import { deployCiRows } from "./deployTargetsCi";
import { QUEUE_UNKNOWN, runningOf, targetDeploys, waitingOn } from "./deployTargetsState";
import { recordExternalEventOnce } from "./externalEvents";
import { emitNotification } from "./notificationRouter";
import { runsForWorkspace } from "./lib/accessKeys";

/** Whether the automatic pass sends this target (autoDeployTargetsCore), and so says why it sent nothing. */
export const sentByPass = (t: Doc<"deploy_targets">): boolean => t.policy === "auto" && t.runs === "here" && !t.retired_at && !!t.command && sendersOf(t).length > 0;

/** Keep why an automatic pass sent this target nothing, from when it first said so; cleared when a pass gives no reason. */
export async function noteAutoHeld(ctx: any, t: Doc<"deploy_targets">, why: string | undefined): Promise<void> {
  if (t.auto_held?.why === why) return;
  await ctx.db.patch(t._id, { auto_held: why ? { why, at: Date.now() } : undefined });
}

/** When a commit's deciding CI passed, or null. A commit pushed under a later one reads that one's CI (main_push). */
async function passedAt(ctx: any, t: Doc<"deploy_targets">, c: Doc<"commits">, now: number): Promise<number | null> {
  for (const sha of c.main_push && c.main_push !== c.sha ? [c.sha, c.main_push] : [c.sha]) {
    const rows = await deployCiRows(ctx, t.workspace, t.repository, sha, t.ci_workflow, now);
    const state = commitCiState(rows.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, url: null, at: r.started_at })));
    if (state === "none") continue;
    return state === "passed" ? Math.max(...rows.map((r) => r.updated_at)) : null;
  }
  return null;
}

type Judged = {
  /** The commit the target runs, and the deploy that put it there. */
  running: string;
  deploy: string | null;
  /** The oldest passed commit the target lacks past its deadline. */
  late: { sha: string; passed_at: number } | null;
  waiting: boolean;
  /** Production is paused, or was within the deadline, and the pause is what holds this target. */
  quiet: boolean;
  /** Why what waits cannot be told: what it runs is not placed on main. Nothing else is judged then. */
  unknown?: string;
};

/** Whether a target is past its deadline behind main; null when what it runs is not known. */
export async function judgeTarget(ctx: any, t: Doc<"deploy_targets">, now: number): Promise<Judged | null> {
  const deploys = (await targetDeploys(ctx, t.workspace, t.name)).filter((d) => !d.repository || d.repository === t.repository);
  const live = liveDeployOf(deploys) ?? null;
  const { sha, version, live_by } = runningOf(t, live);
  if (!sha) return null;
  const { after, waiting } = await waitingOn(ctx, t, sha, version, live_by);
  const deploy = (deploys.find((d) => d.sha === sha) ?? live)?.short_id ?? null;
  if (!after.known) return { running: sha, deploy, late: null, waiting: false, quiet: true, unknown: QUEUE_UNKNOWN };
  const since = now - deployDeadlineMs(t, t.runs === "here" && t.policy === "press");
  // A runner tests the whole tree, so any later main commit it passed vouches for the oldest waiting one; a GitHub
  // workflow vouches only for the commit it ran on (greenCommitHolding).
  const deciding = decidingCi(t.ci_workflow);
  const vouching = !waiting.length ? [] : deciding && "runner" in deciding ? after.commits.slice(after.commits.indexOf(waiting[0])) : waiting;
  let late: Judged["late"] = null;
  for (const c of vouching) {
    if ((c.main_at ?? c.timestamp) > since) break;
    const at = await passedAt(ctx, t, c, now);
    if (at !== null && at <= since) { late = { sha: c.sha, passed_at: at }; break; }
  }
  // A pause stops only what codecast sends: a target that deploys itself on a push is not held by one.
  const lifted = () => ctx.db.query("deploy_pauses").withIndex("by_workspace_repository_lifted", (q: any) => q.eq("workspace", t.workspace).eq("repository", t.repository).gt("lifted_at", since)).first();
  return {
    running: sha,
    deploy,
    late,
    waiting: waiting.length > 0,
    quiet: t.runs === "here" && (!!(await activePauseOf(ctx, t.workspace, t.repository)) || !!(await lifted())),
  };
}

const hours = (ms: number) => (ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 3_600_000)} hours`);

/** Raise a target's event and tell its owner, once, or clear it once the target caught up. */
export async function noteBehind(ctx: any, t: Doc<"deploy_targets">, j: Judged, now: number): Promise<"raised" | "cleared" | null> {
  // A target the automatic pass sends says this for itself. Not knowing is neither late nor caught up, so an alert stands.
  const ours = !sentByPass(t) && (j.unknown || t.auto_held?.why === QUEUE_UNKNOWN);
  if (ours) await noteAutoHeld(ctx, t, j.unknown);
  if (j.unknown) return null;
  const held = ours ? undefined : t.auto_held;
  const event = (kind: string, title: string, sha: string, at: number) => recordExternalEventOnce(ctx, {
    ...(t.team_id ? { team_id: t.team_id } : {}), workspace: t.workspace, source: "codecast", repository: t.repository,
    kind, title, sha, dedupe_key: `${kind}:${t._id}:${at}`, created_at: now,
  });
  if (t.behind) {
    if (j.late) {
      // It moved partway, or a later commit is the late one now: the row follows, and nobody is told again.
      if (j.late.sha !== t.behind.sha || j.running !== t.behind.running) await ctx.db.patch(t._id, { behind: { ...j.late, running: j.running, told_at: t.behind.told_at } });
      return null;
    }
    // A verdict that changed under it is not catching up: the target moved, or nothing waits for it any more.
    if (j.waiting && j.running === t.behind.running) return null;
    await ctx.db.patch(t._id, { behind: undefined });
    await event("deploy_caught_up", `${t.name} ${j.waiting ? "is back within its deadline behind main" : "caught up with main"}: it runs ${j.running.slice(0, 7)}`, j.running, t.behind.told_at);
    return "cleared";
  }
  if (!j.late || j.quiet) return null;
  await ctx.db.patch(t._id, { behind: { ...j.late, running: j.running, told_at: now } });
  const title = `${t.name} is behind main: it runs ${j.running.slice(0, 7)}, and ${j.late.sha.slice(0, 7)} passed CI ${hours(now - j.late.passed_at)} ago`;
  await event("deploy_behind", title, j.late.sha, now);
  await emitNotification(ctx, {
    event_type: "deploy_behind",
    entity_type: "deploy",
    entity_id: j.deploy ?? t.name,
    link: `/deploys?target=${encodeURIComponent(t.name)}&repo=${encodeURIComponent(t.repository)}`,
    message: `${title}.${held ? ` The automatic deploy last said: ${held.why}.` : ""}`,
    recipient_ids: (await runsForWorkspace(ctx, t.publisher_user_id, t.workspace)) ? [t.publisher_user_id] : [],
  });
  return "raised";
}

export const targets = internalQuery({
  args: {},
  handler: async (ctx): Promise<Id<"deploy_targets">[]> => (await ctx.db.query("deploy_targets").take(500)).filter((t) => !t.retired_at).map((t) => t._id),
});

export const judge = internalQuery({
  args: { target_id: v.id("deploy_targets"), now: v.number() },
  handler: async (ctx, args): Promise<Judged | null> => {
    const t = await ctx.db.get(args.target_id);
    return t ? await judgeTarget(ctx, t, args.now) : null;
  },
});

export const note = internalMutation({
  args: { target_id: v.id("deploy_targets"), now: v.number(), judged: v.object({ running: v.string(), deploy: v.union(v.null(), v.string()), late: v.union(v.null(), v.object({ sha: v.string(), passed_at: v.number() })), waiting: v.boolean(), quiet: v.boolean(), unknown: v.optional(v.string()) }) },
  handler: async (ctx, args): Promise<"raised" | "cleared" | null> => {
    const t = await ctx.db.get(args.target_id);
    return t ? await noteBehind(ctx, t, args.judged, args.now) : null;
  },
});

/** Every target judged in a query of its own (a waiting commit's row carries its patch); only one with news to write is written. */
export const check = internalAction({
  args: { dry: v.optional(v.boolean()) },
  handler: async (ctx, { dry }): Promise<Array<{ target_id: Id<"deploy_targets">; judged: Judged; did?: "raised" | "cleared" | null }>> => {
    const out: Array<{ target_id: Id<"deploy_targets">; judged: Judged; did?: "raised" | "cleared" | null }> = [];
    const now = Date.now();
    for (const target_id of await ctx.runQuery(internal.deployBehind.targets, {})) {
      try {
        const judged = await ctx.runQuery(internal.deployBehind.judge, { target_id, now });
        if (!judged) continue;
        out.push({ target_id, judged, ...(dry ? {} : { did: await ctx.runMutation(internal.deployBehind.note, { target_id, now, judged }) }) });
      } catch (err) {
        console.error(`deployBehind: ${target_id} not judged: ${err instanceof Error ? err.message : err}`);
      }
    }
    return out;
  },
});
