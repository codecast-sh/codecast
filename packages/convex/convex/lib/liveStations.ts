// Which stopped sessions are live workflow stations. Recovery wakes those as
// themselves and never dismisses them with the workers.
import type { Doc } from "../_generated/dataModel";
import { isWorkflowRunLog } from "../ccAccountsShared";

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
