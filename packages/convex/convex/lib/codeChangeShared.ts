// A change as a stranger with its link reads it (docs/architecture/changes.md CH14): the words a person confirmed, the
// stages and the times. Its rows are read here to say where it stands, and only that comes out: no session, machine, path,
// branch, repository, target or person.
import type { Doc } from "../_generated/dataModel";
import { PUBLIC_CHANGE_TITLE, type PrivateRun, type SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import type { DeployReach, TargetReach } from "@codecast/shared/contracts/deployReach";
import { changeLifecycle, publicNote, publicWord, storedChangeFacts, type ChangeRunRow, type LifecycleNow } from "@codecast/shared/changeLifecycle";
import { canAccessPullRequest } from "./access";
import { workspaceGrantsAccess } from "./accessKeys";
import { changeReach, landingRows, privateRun, runsOf, slimRun } from "./codeChangeDetail";
import { canReadChange, type CodeChange } from "./codeChangeRead";
import { prByNumber } from "./gitRefs";
import { withPrParts } from "./prParts";

const latest = (times: ReadonlyArray<number | undefined>): number | null => {
  const known = times.filter((t): t is number => !!t);
  return known.length === times.length && known.length ? Math.max(...known) : null;
};

/** The targets that say where the change stands (contracts/deployReach: a dormant one speaks only when all are). */
const speaking = (reach: DeployReach): TargetReach[] => { const on = reach.targets.filter((t) => !t.dormant); return on.length ? on : reach.targets; };

/** When every place it goes to had had it live: the last of them, whatever happened since. */
function liveAt(now: LifecycleNow, reach: DeployReach | null): number | null {
  if (!reach?.targets.length) return now.word === "live" ? now.since : null;
  const targets = speaking(reach);
  return targets.every((t) => t.state === "live" || t.state === "rolled_back") ? latest(targets.map((t) => t.deploy?.at)) : null;
}

/** When a now that failed, was stopped or went back began. */
function stoppedAt(now: LifecycleNow, reach: DeployReach | null): number | null {
  if (now.word === "rolled back") return latest(speaking(reach!).filter((t) => t.state === "rolled_back").map((t) => t.now?.at));
  if (now.state !== "failed" && now.state !== "stopped" && now.word !== "stopped") return null;
  return now.since ?? (now.word === "deploy failed" && reach ? latest(speaking(reach).filter((t) => t.state === "failed").map((t) => t.deploy?.at)) : null);
}

export async function sharedChange(ctx: { db: any }, change: CodeChange): Promise<SharedCodeChange> {
  const pull = change.repository && change.pr_number ? await prByNumber(ctx as any, change.repository, change.pr_number) : null;
  // The link's owner stands behind it: a pull request or a run the owner cannot read says nothing here either.
  const pr = pull && (await canAccessPullRequest(ctx, change.user_id, pull)) ? await withPrParts(ctx as any, pull, ["checks"]) : null;
  const runs: Doc<"workflow_runs">[] = await runsOf(ctx, change);
  const shown = await Promise.all(runs.map(async (r) => (r.user_id === change.user_id || (r.workspace && (await workspaceGrantsAccess(ctx, change.user_id, r.workspace))) ? slimRun(ctx, r) : privateRun(r))));
  const reads = await canReadChange(ctx, change.user_id, change);
  const reach = await changeReach(ctx, async (workspace) => reads && workspace === change.workspace, change, await landingRows(ctx, change));
  const facts = storedChangeFacts(change, { runs: shown as Array<ChangeRunRow | PrivateRun>, pr: pr as any, ...reach });
  const { stages, now } = changeLifecycle(facts);
  const live_at = change.landed_at ? liveAt(now, reach.reach) : null;
  const stopped_at = stoppedAt(now, reach.reach);
  return {
    short_id: change.short_id,
    // Never the words the record holds now: a later run, pull request or task may have replaced what was confirmed.
    title: change.shared_words?.title ?? PUBLIC_CHANGE_TITLE,
    summary: change.shared_words?.summary ?? null,
    created_at: change.created_at, started_at: change.started_at ?? null, landed_at: change.landed_at ?? null, closed_at: change.closed_at ?? null, reverted_at: change.reverted_at ?? null,
    ...(live_at ? { live_at } : {}), ...(stopped_at ? { stopped_at } : {}),
    // Labels, states and a note from a closed list. A stage's line and the now's second word name checks, targets and machines.
    stages: stages.map((s) => { const note = publicNote(s, facts); return { id: s.id, label: s.label, state: s.state, ...(note ? { note } : {}) }; }),
    now: { stage: now.stage, state: now.state, word: publicWord(now.word), tone: now.tone, since: now.since },
  };
}
