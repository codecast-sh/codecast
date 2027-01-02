// Asking for a deploy of one target (docs/architecture/deploys.md DP13): the Deploy button, `cast deploy`, a role's
// release and dispatch all go through requestTargetDeployCore; deployTargets.ts holds the mutation.
import { personNameFor } from "./lib/personNaming";
import type { Doc, Id } from "./_generated/dataModel";
import { runsForWorkspace, workspaceGrantsAccess } from "./lib/accessKeys";
import { nextShortId } from "./counters";
import { enqueueConfigCommand } from "./users";
import { mutation } from "./functions";
import { v } from "convex/values";
import { requireUserOrToken } from "./lib/auth";
import { expireFinalize, CLAIM_MARGIN } from "./lib/deployFinalize";
import { fallBackToGithub, reportingDevice, senderFailing, sendersOf } from "./deploySenders";
import { ownDevice } from "./lib/ownDevice";
import { DEPLOY_SHORT_ID_PREFIX, liveDeploys } from "@codecast/shared/contracts/deploys";
import { canRedeploySha, commitRowFiles, commitTouchesTarget, isLiveVersionBump, NOT_YOUR_MACHINE } from "@codecast/shared/contracts/deployTargets";
import { kickAutoDeploy, teamKey } from "./deployTargetsCi";
import { publishing } from "./deploySendHold";
import { refuseWhilePaused } from "./deployPause";
import { kickDispatch, sendsThroughGithub } from "./deployDispatch";
import { COMMITS_MAX, commitBySha, QUEUE_UNKNOWN, deployCommitsOf, devPushOver, livePlaceOf, mainCommitsAfter, repositoryArg, targetDeploys, targetRows, wentLiveAt } from "./deployTargetsState";

/**
 * Ask for a deploy of one target: main's head (`deploy`), an earlier deploy's
 * sha again (`redeploy`, only for a command that takes `$sha`), or the
 * target's rollback command (`rollback`, back to the live deploy before the
 * current one, or the one named). The machine that published the target runs
 * it (`cast line deploy run dp-N`, the line-deploy graph), and the deploy ends
 * live or failed.
 */
export async function requestTargetDeployCore(
  ctx: any,
  userId: Id<"users">,
  args: { api_token?: string; finalize?: Doc<"deploys">["finalize_inputs"]; team_id: Id<"teams">; target: string; repository?: string; action?: "deploy" | "redeploy" | "rollback"; of?: string; sha?: string; here?: boolean; cli?: boolean; auto?: boolean; client_key?: string; request_id?: string; actor?: string; paused?: boolean },
): Promise<{ _id: string; short_id: string; target: string; action: string; sha: string | null; commits: number }> {
  const workspace = teamKey(args.team_id);
  // An automatic send asks as the publisher, who may have left since (leftTeam below).
  if (!args.auto && !(await workspaceGrantsAccess(ctx, userId, workspace))) throw new Error("Not a member of that team");
  const name = args.target.trim().toLowerCase();
  const candidates = (await targetRows(ctx, workspace, args.repository ? repositoryArg(args.repository) : undefined)).filter((r) => r.name === name);
  if (!candidates.length) throw new Error(`No deploy target ${name}: declare it as a [[target]] in .codecast/deploy.toml and publish (cast line deploy targets --publish)`);
  if (candidates.length > 1) throw new Error(`More than one repository has a target ${name}; name the repository`);
  // The standby may be the first to publish a newly added target. Never invent a
  // checkout for the pin. A later publish by the primary puts it first again.
  const target = candidates[0];
  const t = target.device_id && target.root ? target : { ...target, ...sendersOf(target)[0] };
  if (t.repository === "codecast-sh/codecast" && name === "cli-finalize" && !args.finalize) {
    throw new Error("The CLI cut queues finalize with its signed build manifest");
  }
  const localCut = args.here && t.repository === "codecast-sh/codecast" && name === "cli";
  if (localCut && (!target.device_id || !target.root || target.device_id !== reportingDevice({ api_token: args.api_token }) ||
      !(await ownDevice(ctx, userId, target.device_id)))) {
    throw new Error("Only the published CLI signing machine can start this cut here");
  }
  const action = args.action ?? "deploy";
  if (t.runs === "push") throw new Error(`${name} deploys itself when main moves; there is nothing to send from here`);
  if (!t.command) throw new Error(`${name} names no command`);
  // A pause lets only a rollback through.
  if (action !== "rollback") await refuseWhilePaused(ctx, workspace, t.repository);
  // A target whose deploys run as a workflow is sent through codecast's GitHub app (DP18): a rollback always, any other
  // deploy when no machine publishes the target.
  const viaGithub = !args.here && sendsThroughGithub(t) && (action === "rollback" || !t.device_id || !t.root);
  if (!args.here && !viaGithub && (!t.device_id || !t.root)) throw new Error(`No machine publishes ${name}, so nothing can run it`);
  // Codecast's rollback pauses production first and names what ends it (deployRollback.rollbackCore, DP19).
  if (viaGithub && action === "rollback" && !args.paused) throw new Error(`A rollback of ${name} pauses production first: cast line deploy rollback --reason "<why>", or Roll back on the Deploys page`);
  // Only a machine's owner can send it commands (enqueueConfigCommand), so a send goes as whoever asks, and must be
  // theirs. Codecast's rollback (paused first, by someone deployRollback found holds the pause) goes as the target's
  // publisher, as an automatic send does: whoever holds the pause rolls back from any machine (drill ct-100367).
  // Refused before anything is written: a deploy written first stays "requested" with nothing to run it once an
  // automatic send catches the throw, and refuses every send after it (codecast's cli target, 2026-12-16).
  const sender: Id<"users"> = action === "rollback" && args.paused ? t.publisher_user_id : userId;
  // A target is only its publisher's to run while they are on the team: the machine of someone who left gets nothing.
  if (!args.here && !viaGithub && !(await runsForWorkspace(ctx, sender, workspace))) throw new Error(`${name} runs on the machine of someone who left the team: publish it from a member's machine (cast line deploy targets --publish)`);
  const notYours = (why: string) => new Error(`${name} runs on the machine that published it, ${NOT_YOUR_MACHINE}: ask its owner, or run \`cast line deploy --target ${name} --go\` there (${why})`);
  if (!args.here && !viaGithub && !(await ownDevice(ctx, sender, t.device_id!))) throw notYours("That machine is not yours: only its owner can send it commands");
  const deploys = await targetDeploys(ctx, workspace, name);
  let open: Doc<"deploys"> | undefined;
  for (const d of deploys) {
    if ((d.status !== "requested" && d.status !== "running") || (d.repository && d.repository !== t.repository)) continue;
    if (args.finalize && await expireFinalize(ctx, d, t)) continue;
    // The release Linux publishes now leaves the signing Mac free for the next (deploySendHold.ts publishing).
    if (args.auto && action === "deploy" && publishing(d)) continue;
    open = d;
    break;
  }
  // A rollback queues behind what is going out instead of being refused: on GitHub's queue, or, for codecast's own
  // rollback (paused first), on the machine: the row names the open deploy (waits_for) and its Send waits until that one
  // ends, while the pause cancels it if it has not begun sending (cancelForPause).
  if (open && !(action === "rollback" && (viaGithub || args.paused))) throw new Error(`${open.short_id} is already going out to ${name} (${open.status}); wait for it to finish`);
  // What a deploy goes on from, a rollback goes back from, and "already live" means: the deploy that went live last.
  const lives = liveDeploys(deploys, { repository: t.repository });
  const live = lives[0];
  let sha: string | undefined;
  let rollbackOf: string | undefined;
  if (args.sha !== undefined && action !== "deploy") throw new Error(`A ${action} sends the sha of the deploy it names (of); sha names the commit of a deploy`);
  if (action !== "deploy") {
    const of = args.of
      ? deploys.find((d) => d.short_id === args.of!.toLowerCase())
      : lives.find((d) => d._id !== live?._id && d.sha && d.sha !== live?.sha);
    if (!of?.sha) throw new Error(args.of ? `No deploy ${args.of} of ${name} with a sha` : `No earlier live deploy of ${name} to go back to`);
    if (action === "redeploy" && !canRedeploySha(t)) throw new Error(`${name}'s command sends the tree it runs in, not a sha: it cannot redeploy ${of.short_id}${t.rollback ? "; use its rollback" : ""}`);
    if (action === "rollback" && !viaGithub && !t.rollback) throw new Error(`${name} names no rollback command`);
    if (action === "rollback" && viaGithub && !t.rollback_inputs) throw new Error(`${name} names no rollback_inputs: a rollback dispatches ${t.workflow} with them (.codecast/deploy.toml)`);
    sha = of.sha;
    rollbackOf = of.short_id;
  }
  // A deploy may name the commit it makes live (`cast deploy --sha`): a commit on the default branch, after the live
  // one. Without it the deploy sends main's head, fixed when its first step runs.
  if (args.sha !== undefined) {
    const named = args.sha.trim().toLowerCase();
    const commit = /^[0-9a-f]{7,40}$/.test(named) ? await commitBySha(ctx, t.workspace, t.repository, named) : null;
    if (commit?.main_at == null) throw new Error(`${args.sha} is not a commit on ${t.repository}'s default branch as codecast has read it: push it to the default branch (a push GitHub has not reported yet is read within a minute)`);
    // The live sha is already live only when prod runs its committed tree: a dirty deploy, or a dev push on top of it
    // (what the targets view shows as dev_push), runs someone's working tree, and deploying the sha puts the commit back.
    if (!args.finalize && live?.sha && commit.sha === live.sha && !live.dirty && !(await devPushOver(ctx, t, live))) throw new Error(`${commit.sha.slice(0, 10)} is already live on ${name}`);
    const liveAt = live?.sha ? await livePlaceOf(ctx, t.workspace, t.repository, live.sha, wentLiveAt(live)) : null;
    if (!args.finalize && liveAt != null && commit.main_at < liveAt) throw new Error(`${commit.sha.slice(0, 10)} is older than what is live on ${name} (${live!.sha!.slice(0, 10)}): a rollback puts an earlier deploy back (action rollback)`);
    // A command that sends the tree it runs in (no $sha) ships main's head, so only that commit can be pinned.
    if (!canRedeploySha(t)) {
      const head = (await mainCommitsAfter(ctx, t.workspace, t.repository, commit.sha)).commits.at(-1);
      if (head && head.sha !== commit.sha) throw new Error(`${name}'s command sends the tree it runs in, not a sha, so it ships main's head (${head.sha.slice(0, 10)}), not ${commit.sha.slice(0, 10)}: deploy main's head, or give ${name} a command that takes $sha`);
    }
    sha = commit.sha;
  }
  // What it will send: the commits on main after the live sha that touch the target, up to the sha it makes live, less
  // the live release's own version bump, which carries nothing (isLiveVersionBump, as the targets view's queue).
  let commits: Doc<"deploys">["commits"] & {} = [];
  if (action === "deploy" && commitTouchesTarget(t, null)) {
    const after = await mainCommitsAfter(ctx, t.workspace, t.repository, live?.sha ?? null, sha ?? null, live ? wentLiveAt(live) : undefined);
    commits = await deployCommitsOf(ctx, after.commits
      .filter((c) => commitTouchesTarget(t, commitRowFiles(c)) && !isLiveVersionBump(t, { subject: c.message, files: commitRowFiles(c) }, live?.version))
      .reverse()
      .slice(0, COMMITS_MAX));
  }
  const now = Date.now();
  const user = await ctx.db.get(userId);
  const by = user ? personNameFor(user, null) : "someone";
  // Codecast sends an exact commit: main's head as it has read it, when the deploy names none.
  if (viaGithub && !sha) {
    const after = await mainCommitsAfter(ctx, t.workspace, t.repository, live?.sha ?? null, null, live ? wentLiveAt(live) : undefined);
    if (!after.known) throw new Error(`${name} was sent nothing: ${QUEUE_UNKNOWN}. Name the commit to send, one newer than the live one`);
    sha = after.commits.at(-1)?.sha;
    if (!sha) throw new Error(`Nothing on ${t.repository}'s default branch after what is live on ${name}`);
  }
  const dispatch = viaGithub
    ? { state: "queued" as const, at: now, inputs: { sha: sha!, actor: args.actor ?? by.split(/\s+/)[0], ...(action === "rollback" ? t.rollback_inputs : {}) } }
    : undefined;
  const failing = args.auto && !args.finalize && !args.here && action === "deploy" ? senderFailing(t, deploys.filter((d) => !d.repository || d.repository === t.repository), now) : null;
  const shortId = await nextShortId(ctx.db, DEPLOY_SHORT_ID_PREFIX);
  const id = await ctx.db.insert("deploys", {
    short_id: shortId,
    ...(args.finalize ? { finalize_inputs: args.finalize } : {}),
    ...(args.client_key ? { client_key: args.client_key } : {}),
    workspace,
    team_id: args.team_id,
    target: name,
    status: "requested",
    // A deploy that goes out by itself (policy auto) is asked for as the target's publisher, but nobody pressed it.
    trigger: args.auto ? "schedule" : "person",
    started_by: { kind: args.cli ? "cli" : "person", name: by, user_id: userId },
    source: "codecast",
    event_ids: [],
    repository: t.repository,
    ...(sha ? { sha } : {}),
    ...(live?.sha ? { previous_sha: live.sha } : {}),
    ...(commits.length ? { commits } : {}),
    carries: [],
    action,
    ...(rollbackOf ? { rollback_of: rollbackOf } : {}),
    ...(open && action === "rollback" && !viaGithub ? { waits_for: open.short_id } : {}),
    ...(dispatch ? { dispatch } : {}),
    ...(!viaGithub && !failing && (!args.here || localCut) && t.device_id ? { device_id: t.device_id } : {}),
    created_at: now,
    updated_at: now,
  });
  if (viaGithub) await kickDispatch(ctx, workspace, name);
  else if (failing) await fallBackToGithub(ctx, (await ctx.db.get(id))!, t, null, `Its machine could not send ${failing.short_id}`, now);
  else if (!args.here) {
    try {
      // Named on the deploy, so a send no daemon picks up can move to a standby machine (deploySenders.ts).
      const command = await enqueueConfigCommand(ctx, sender, "line_deploy", JSON.stringify({ deploy: shortId, root: t.root }), t.device_id, args.request_id);
      await ctx.db.patch(id, { send_command: command });
    } catch (err) {
      throw notYours(err instanceof Error ? err.message : String(err));
    }
  }
  return { _id: String(id), short_id: shortId, target: name, action, sha: sha ?? null, commits: commits.length };
}

/** The finalize still going out on the cut's target, if any, so the next waits its turn: one release publishes at a time. */
async function finalizeAhead(ctx: any, cut: Doc<"deploys">): Promise<string | null> {
  const t = (await targetRows(ctx, cut.workspace, cut.repository)).find((r) => r.name === "cli-finalize");
  for (const d of t ? await targetDeploys(ctx, cut.workspace, t.name) : []) {
    if ((d.status === "requested" || d.status === "running") && d.repository === cut.repository && !(await expireFinalize(ctx, d, t!))) return d.short_id;
  }
  return null;
}

/** The signing machine hands the cut to a normal, movable Linux target. Keep the handoff and
 * command in one transaction, so even a lost reply cannot enqueue a second finalize. With `waits`, a cut that
 * finds the release before it still publishing is told which, and asks again. */
export const queueFinalize = mutation({
  args: {
    api_token: v.string(), device_id: v.string(), deploy: v.string(), waits: v.optional(v.boolean()),
    inputs: v.object({
      workflow_ref: v.string(), version: v.string(), source_commit: v.string(), artifact_manifest: v.string(),
      uploaded_after: v.string(), ci_verdict: v.string(), dry_run: v.boolean(),
    }),
  },
  handler: async (ctx, args): Promise<string | { waiting: string }> => {
    const user = await requireUserOrToken(ctx, args.api_token);
    const cut = await ctx.db.query("deploys").withIndex("by_short_id", q => q.eq("short_id", args.deploy)).first();
    if (!cut?.team_id || !await workspaceGrantsAccess(ctx, user, cut.workspace) ||
        cut.repository !== "codecast-sh/codecast" || cut.target !== "cli" || cut.status !== "running" ||
        cut.entered !== "send" || cut.dispatch || !cut.device_id || cut.device_id !== reportingDevice(args) ||
        cut.started_by?.user_id !== user || cut.sha !== args.inputs.source_commit) {
      throw new Error("Only the machine sending this CLI cut can queue its finalize");
    }
    if (cut.finalize_deploy) return cut.finalize_deploy;
    const deadline = (cut.send_deadline ?? 0) - CLAIM_MARGIN;
    if (deadline <= Date.now()) throw new Error("Too little time left in the CLI Send for finalize");
    const inputs = args.inputs;
    if (JSON.stringify(inputs).length > 64_000) throw new Error("Release inputs are too large");
    const manifest = JSON.parse(inputs.artifact_manifest);
    if (!/^[a-f0-9]{40}$/.test(inputs.workflow_ref) || manifest.workflow_ref !== inputs.workflow_ref || manifest.source_commit !== cut.sha || manifest.version !== inputs.version) throw new Error("Manifest does not match the cut");
    const ahead = args.waits ? await finalizeAhead(ctx, cut) : null;
    if (ahead) return { waiting: ahead };
    const job = await requestTargetDeployCore(ctx, user, {
      team_id: cut.team_id, repository: cut.repository, target: "cli-finalize", sha: inputs.workflow_ref, auto: true, finalize: inputs,
    });
    await ctx.db.patch(job._id as Id<"deploys">, { finalize_parent: cut._id, finalize_deadline: deadline });
    // Signing already ran. If the Mac dies now a failed Linux build still holds this commit.
    await ctx.db.patch(cut._id, { finalize_deploy: job.short_id, sent_at: cut.sent_at ?? Date.now() });
    await kickAutoDeploy(ctx, cut.repository);
    return job.short_id;
  },
});
