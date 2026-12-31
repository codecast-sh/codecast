// One code change by `chg-N` or id from the store's state, as every surface reads it (lib/changes/record). Its own file:
// the registry reads record.ts, and this one reaches the store's lookups. Relative imports only: the phone reads it too.
import { isPrivateLink, type CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { lookup } from "../liveEntities";
import { codeChangeView, type CodeChangeDetailRow, type CodeChangeView } from "./record";

type TaskRow = { _id: string; short_id?: string; title?: string; status?: string };
export type CodeChangeState = {
  codeChanges?: Record<string, CodeChangeRow>;
  codeChangeDetails?: Record<string, CodeChangeDetailRow>;
  tasks?: Record<string, TaskRow>;
  sessionDecisions?: Record<string, { status?: string }>;
};

type Kept = { detail: CodeChangeDetailRow | undefined; live: string; view: CodeChangeView | undefined };
const views = new WeakMap<CodeChangeRow, Kept>();

/** The same object until the change, its detail, or what either names of its task and its card moves. */
export function codeChangeInStore(state: CodeChangeState, ref: string): CodeChangeView | undefined {
  const row = lookup(state.codeChanges, ref) as CodeChangeRow | undefined;
  if (!row) return undefined;
  const detail = state.codeChangeDetails?.[String(row._id)];
  const task = row.task_id ? state.tasks?.[row.task_id] : undefined;
  const card = detail?.decision && !isPrivateLink(detail.decision) ? state.sessionDecisions?.[detail.decision._id] : undefined;
  const live = `${task?.short_id ?? ""}|${task?.status ?? ""}|${card?.status ?? ""}|${task?.title ?? ""}`;
  const kept = views.get(row);
  if (kept && kept.detail === detail && kept.live === live) return kept.view;
  const view = codeChangeView(row, detail, { task, decision: card });
  views.set(row, { detail, live, view });
  return view;
}
