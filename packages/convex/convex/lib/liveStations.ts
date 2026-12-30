// Which stopped sessions are live workflow stations. Recovery wakes those as
// themselves and never dismisses them with the workers.
import type { Doc } from "../_generated/dataModel";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import { autoRecoveryEnabled, blockedAt, isWorkflowRunLog } from "../ccAccountsShared";
import { runsOnClaudeProfile } from "../sessionLaunch";
import { keepsToBrief } from "./recordsHold";

// Each conversation's parent, read once.
export async function parentsOf(
  ctx: { db: any },
  convs: Doc<"conversations">[],
): Promise<Map<string, Doc<"conversations"> | null>> {
  const parents = new Map<string, Doc<"conversations"> | null>();
  for (const conv of convs) {
    const parentId = conv.parent_conversation_id;
    if (parentId && !parents.has(parentId)) parents.set(parentId, await ctx.db.get(parentId));
  }
  return parents;
}

// A workflow station nests under its run's log (lib/runLog.ts), where no agent
// runs, and is a process of its own: it is revived as itself (jx73gnf,
// 2026-10-23) and never dismissed with the workers. Its run waits on the park,
// so a cleared flag reads a hand stopped on its limit as one that finished:
// eleven onefix correctness reviews passed on nothing but Codex's limit reply,
// and their changes went to a person to approve (2026-11-14). A station whose
// row was dismissed or killed has left its run.
export function isLiveStation(conv: Doc<"conversations">, parents: Map<string, Doc<"conversations"> | null>): boolean {
  const parent = conv.parent_conversation_id ? parents.get(conv.parent_conversation_id) : null;
  return !!parent && isWorkflowRunLog(parent) && !conv.inbox_dismissed_at && !conv.inbox_killed_at;
}

// A provider profile session runs on its provider's credentials, so its limit or
// sign-in park says nothing about a Claude account and no account switch,
// sign-in or notice about one concerns it. The session shows its own error.
export const onClaudeAccount = (c: Doc<"conversations">): boolean => !runsOnClaudeProfile(c);

// Limit-parked workers routed to their parents. A worker runs inside its
// parent's process, so no message reaches it, and a worker that hit a limit
// has already handed the error back to its parent as its result. The parent
// is the session that can redo the work, so it takes the worker's place in
// the recovery: its park stamp and model are the worker's, and the continue
// a switch sends goes to it. Without this, a fleet whose only parks are
// workers (an orchestrator waiting on a workflow) never switched at all.
// Fleet-store machines only. The switch restarts the parent onto the store;
// its workers share its process and the spent account it started on, so the
// restart ends nothing that could still make a request. A Codex worker spent
// its own Codex login's window, which says nothing about its parent's Claude
// account, so it never routes.
// A workflow station is the exception (isLiveStation): it is revived as
// itself on any machine, whatever agent it runs.
export async function workerParks(
  ctx: { db: any },
  primary: Doc<"devices"> | undefined,
  skipped: Doc<"conversations">[],
  blocked: Doc<"conversations">[],
): Promise<{ workers: Doc<"conversations">[]; parents: Doc<"conversations">[]; stations: Doc<"conversations">[] }> {
  const fetched = await parentsOf(ctx, skipped);
  const stations = skipped.filter((c) => c.pending_api_error_kind === "limit" && isLiveStation(c, fetched));
  const workers: Doc<"conversations">[] = [];
  const parents = new Map<string, Doc<"conversations"> | null>(blocked.map((c) => [c._id, null]));
  if (!primary?.cc_accounts?.fleet_store || !autoRecoveryEnabled(primary)) return { workers, parents: [], stations };
  for (const worker of skipped) {
    const parentId = worker.parent_conversation_id;
    const parent = parentId ? fetched.get(parentId) ?? null : null;
    // A run's log has no agent to take a station's place.
    if (worker.pending_api_error_kind !== "limit" || worker.agent_type === "codex" || !parentId || (parent && (isWorkflowRunLog(parent) || !onClaudeAccount(parent)))) continue;
    if (!parents.has(parentId)) {
      parents.set(parentId, parent && !runsInParentProcess(parent) && !parent.inbox_dismissed_at && !keepsToBrief(parent)
        ? {
            ...parent,
            pending_api_error: true,
            pending_api_error_kind: "limit",
            pending_api_error_at: blockedAt(worker),
            model: worker.model ?? parent.model,
          }
        : null);
    }
    // A parent parked on its own already carries the recovery.
    if (parents.get(parentId)) workers.push(worker);
  }
  return { workers, parents: [...parents.values()].filter((p): p is Doc<"conversations"> => !!p), stations };
}
