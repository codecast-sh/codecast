// Filing a session under a priority (linkSession) and a child inheriting its
// parent's (inheritLink). A leaf without the read-side access rules, so the
// session writers that call these (conversations, ownership changes) do not
// load lib/priorityAccess and the call rooms behind it.
import type { Doc, Id } from "../_generated/dataModel";
import { prioritiesOn, passOn, machineSession } from "./priorityPassSchedule";
import { sessionVisibility, inOwnTeamFolder } from "./prioritySessionVisibility";
import { rerankQueued } from "./startQueueRank";
import { moveSessionCount } from "./prioritySessionCount";
import { isRunLog } from "@codecast/shared/contracts";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;

// ── Links ───────────────────────────────────────────────────────────────────

/**
 * Who linked a session, weakest first: the pass (unmarked) and the classifier, alike; a known link; the person. A
 * classifier's filing is a first guess: the pass may move it, and the classifier itself never moves a filed session.
 */
export const STRENGTH = { pass: 0, classifier: 0, link: 2, person: 3 } as const;

export type LinkedBy = "link" | "classifier" | "pass";

export const strengthOf = (by: Conv["priority_set_by"]) => STRENGTH[by ?? "pass"];

/**
 * Map a session to a priority in the session's own workspace, keeping both
 * priorities' session counts, and mark who linked it: a known link ("link"),
 * the classifier (priorityClassifier.ts), or the pass's strength (unmarked,
 * for a fork of a session the pass placed). Precedence: the person > a known
 * link > the classifier and the pass, alike, so a link never overwrites a
 * stronger one, the classifier maps only a session mapped nowhere, and the
 * pass moves a classifier's filing but never a link's (priorityPassRun
 * applyPlan). `teammate` lets a session map to a priority of someone else's
 * that its owner can read (linkFromStart judges that). Refused (false) for a
 * session the person placed, someone else's priority (without `teammate`), a
 * merged one, one the person said the session is not part of, or another
 * workspace, unless a link follows a parent the person filed there across
 * (`follows`, inheritLink) or the classifier files a private session onto its
 * owner's priority in the team it sits in (inOwnTeamFolder), marked
 * `priority_across` (prioritySessionVisibility placedAcrossWorkspaces). The
 * session's folder decides its workspace, so nothing else inferred crosses it:
 * not the pass, not a Start (decision qd7bn3m). A no-op when the session is
 * already there, linked the same way.
 */
export async function linkSession(ctx: Ctx, conv: Conv, priorityId: Id<"priorities">, by: LinkedBy = "link", { teammate = false, follows = false }: { teammate?: boolean; follows?: boolean } = {}): Promise<boolean> {
  if (strengthOf(conv.priority_set_by) > STRENGTH[by] || (by === "classifier" && conv.priority_id)) return false;
  if ((conv.priority_not ?? []).some((id) => String(id) === String(priorityId))) return false;
  const priority: Priority | null = await ctx.db.get(priorityId);
  if (!priority || priority.status === "merged" || (!teammate && String(priority.user_id) !== String(conv.user_id)) || !(await prioritiesOn(ctx, priority.workspace))) return false;
  const set_by = by === "pass" ? undefined : by;
  if (String(conv.priority_id ?? "") === String(priority._id) && (conv.priority_set_by ?? "pass") === by) return false;
  // Across workspaces (placedAcrossWorkspaces) only the owner's own session following a parent the person filed across,
  // or the classifier filing a private session onto a priority of the team it sits in (inOwnTeamFolder), onto a
  // priority in a workspace they still work in.
  const across = (await sessionVisibility(ctx).workspaceOf(conv)) !== priority.workspace;
  const mayCross = (by === "link" && follows) || (by === "classifier" && inOwnTeamFolder(conv, priority.workspace));
  if (across && (!mayCross || String(priority.user_id) !== String(conv.user_id) || !(await passOn(ctx, conv.user_id, priority.workspace)))) return false;
  await ctx.db.patch(conv._id, { priority_id: priority._id, priority_set_by: set_by, priority_across: across || undefined, priority_step_key: undefined });
  // A session still waiting to start takes its new priority's rank in the work queue.
  if (conv.start_queue_key !== undefined) await rerankQueued(ctx, conv._id);
  await moveSessionCount(ctx, conv.priority_id, priority._id);
  return true;
}

/**
 * A fork or a handoff of `parentId`, the person's own thread going on, starts
 * under the parent's priority, as strongly as the parent holds it: the
 * person's placement or a known link becomes a known link, the classifier's
 * stays the classifier's, and the pass's stays the pass's to move. A worker
 * (`cast spawn --subagent`, a ship session, a Task-tool subagent) and a
 * workflow's station or run take nothing: priorities read only the places
 * the person types (personTyped), and the classifier asks about one once
 * they type there. A worker a person takes over (parent_released_at) or
 * joins as an owner (owner_user_id) is their own thread from then, so it
 * takes its parent's priority at that change (lib/ownersChange
 * writeOwnersChange).
 *
 * A peer (`peer`: a plain `cast spawn`, its own thread in the person's inbox)
 * usually carries on its spawner's work, but is sometimes a side quest the
 * spawner found on the way, so it takes the spawner's priority only as a
 * first guess, the classifier's strength at most: the pass moves it once the
 * person types there, and any explicit placement or task or plan link
 * overrides it.
 */
export async function inheritLink(ctx: Ctx, childId: Id<"conversations">, parentId: Id<"conversations"> | undefined, ownerId: Id<"users">, { peer = false }: { peer?: boolean } = {}): Promise<boolean> {
  // The flag first: with priorities on in none of the owner's workspaces, the parent is never read.
  if (!parentId || !(await prioritiesOn(ctx, `user:${ownerId}`))) return false;
  const parent: Conv | null = await ctx.db.get(parentId);
  if (!parent?.priority_id) return false;
  const child: Conv | null = await ctx.db.get(childId);
  if (!child) return false;
  if ((child.is_subagent && child.parent_released_at == null && !child.owner_user_id) || child.workflow_run_id || child.is_workflow_sub || child.is_workflow_primary || isRunLog(parent) || parent.is_workflow_sub) return false;
  if (peer && machineSession(child)) return false;
  const held = parent.priority_set_by === "person" || parent.priority_set_by === "link";
  const by: LinkedBy = held && !peer ? "link" : held || parent.priority_set_by === "classifier" ? "classifier" : "pass";
  return linkSession(ctx, child, parent.priority_id, by, { follows: !!parent.priority_across });
}
