// One priority as its page and its reference card draw it, with one home per
// fact. The `priorities` list row (convex priorities.list) is the priority:
// every field it carries is read from it, its rank live from its place
// (withLiveRanks) and its tasks from the store's task rows (lib/priorityLive),
// so the store's own writes (a move, set aside, a task closed) paint on the
// card and the page at once. `priorityDetails` (fed from priorities.show)
// holds only what `show` alone returns: the owner's corrections, which closed
// sessions shipped (one read each, so only `show` asks), and the full items
// where the list row's are partial (a row past the list's link caps, a
// teammate's cut short). Those full items are the priority's one home for
// its items while a page or card holds the answer live, the list row's
// partial ones otherwise (lib/priorities itemsHome): the list and the page
// read the same home and a write paints only there. A priority the list does not hold (another
// workspace's, a teammate's past the list's cap) keeps its row as `base` on
// the detail row, its only home. Imported by the phone too, so it reaches
// nothing DOM-only.
import type { PriorityCallEntry, PriorityCorrection, PriorityDetail, PriorityItem, PriorityProgressEvent, PriorityRow } from "@codecast/shared/contracts/priorities";
import { withLiveRanks } from "./priorities";
import { withLiveTasks } from "./priorityLive";
import { cachedAt } from "./detailRows";
import { lookup } from "./liveEntities";

/** The priority as one surface reads it: the list row with what only `show` has laid on. */
export type PriorityView = PriorityRow & { corrections: PriorityCorrection[]; shipped_sessions: string[]; calls: PriorityCallEntry[]; progress_history: PriorityProgressEvent[] };

/** A `priorityDetails` row: keyed by the priority's _id. */
export type PriorityDetailRow = {
  _id: string;
  short_id: string;
  corrections: PriorityCorrection[];
  /** The closed linked sessions whose work reached main (show's shipped_sessions). */
  shipped_sessions: string[];
  /** The calls that changed it (show's calls, its owner only): its page's History. */
  calls?: PriorityCallEntry[];
  /** Every progress event, oldest first (show's progress_history): its page's History. Its current estimate is the list row's `progress`. */
  progress_history?: PriorityProgressEvent[];
  /** Every item, only for a priority whose list row carries part of them (items_partial, items_cut). */
  items?: PriorityItem[];
  /** The row itself, only for a priority the list does not hold. */
  base?: PriorityRow;
  _cachedAt?: number;
};

/** How one `show` answer lands: only what the list row (if the store holds one) lacks. */
export function detailRowOf(show: PriorityDetail, listed: PriorityRow | undefined, prev: PriorityDetailRow | undefined, now: number): PriorityDetailRow {
  const { corrections, other_sessions: _other, shipped_sessions, calls, progress_history, ...rest } = show;
  const row: PriorityDetailRow = { _id: String(show._id), short_id: show.short_id, corrections, shipped_sessions: shipped_sessions ?? NO_IDS, ...(calls?.length ? { calls } : {}), ...(progress_history?.length ? { progress_history } : {}), _cachedAt: cachedAt(prev, now) };
  if (listed && (listed.items_partial || listed.items_cut || !listed.items)) row.items = show.items;
  // The base keeps a list row's shape. A teammate's rank is the server's (1..n over what the viewer reads), kept as the list keeps it.
  if (!listed) row.base = rest as PriorityRow;
  return row;
}

const NONE: PriorityCorrection[] = [];
const NO_IDS: string[] = [];
const NO_CALLS: PriorityCallEntry[] = [];
const NO_PROGRESS: PriorityProgressEvent[] = [];
const views = new WeakMap<PriorityRow, Map<PriorityDetailRow | null, PriorityView>>();

/** The list row (else the detail's base) with the detail laid on; the same object while neither changes. */
export function priorityView(base: PriorityRow | undefined, detail: PriorityDetailRow | undefined): PriorityView | undefined {
  if (!base) return undefined;
  let byDetail = views.get(base);
  if (!byDetail) views.set(base, (byDetail = new Map()));
  const key = detail ?? null;
  let view = byDetail.get(key);
  if (!view) {
    view = {
      ...base,
      corrections: detail?.corrections ?? NONE,
      shipped_sessions: detail?.shipped_sessions ?? NO_IDS,
      calls: detail?.calls ?? NO_CALLS,
      progress_history: detail?.progress_history ?? NO_PROGRESS,
    };
    // One view per detail row the base has met: a detail row is replaced on every push, so the old entries go.
    byDetail.clear();
    byDetail.set(key, view);
  }
  return view;
}

type TaskRows = Record<string, any> | undefined;
const liveIndex = new WeakMap<object, { tasks: TaskRows; plans: TaskRows; rows: Record<string, PriorityRow> }>();
/** The list's rows by _id with their tasks and ranks read live, the same objects until the collection or the task rows change. */
function liveRows(coll: Record<string, PriorityRow> | undefined, tasks: TaskRows, plans: TaskRows): Record<string, PriorityRow> | undefined {
  if (!coll) return undefined;
  const kept = liveIndex.get(coll);
  if (kept && kept.tasks === tasks && kept.plans === plans) return kept.rows;
  const rows: Record<string, PriorityRow> = {};
  for (const r of withLiveRanks(Object.values(coll).map((x) => withLiveTasks(x, tasks, plans)))) rows[String(r._id)] = r;
  liveIndex.set(coll, { tasks, plans, rows });
  return rows;
}

const fulls = new WeakMap<PriorityRow, { items: PriorityItem[]; ranked: PriorityRow | undefined; out: PriorityRow }>();
/**
 * A list row whose items are partial, with the detail's full items in their
 * place and the store's task rows laid over those (once: the list row's own
 * laying counted only its partial items), its rank the live one. The same
 * object while none of them changes.
 */
function withFullItems(raw: PriorityRow, items: PriorityItem[], ranked: PriorityRow | undefined, tasks: TaskRows, plans?: TaskRows): PriorityRow {
  let kept = fulls.get(raw);
  if (!kept || kept.items !== items || kept.ranked !== ranked) {
    const rank = ranked ? { rank: ranked.rank, rank_source: ranked.rank_source } : {};
    kept = { items, ranked, out: { ...raw, ...rank, items, items_partial: false, items_cut: false } };
    fulls.set(raw, kept);
  }
  return withLiveTasks(kept.out, tasks, plans);
}

/** A list row as the list draws it: its items read from their home (the detail's full ones while a page holds them, else its own), the store's task rows laid over. */
export function withHomeItems(raw: PriorityRow, details: Record<string, PriorityDetailRow> | undefined, tasks: TaskRows, plans?: TaskRows): PriorityRow {
  const items = details?.[String(raw._id)]?.items;
  return items ? withFullItems(raw, items, undefined, tasks, plans) : withLiveTasks(raw, tasks, plans);
}

/** A priority by `pri-N` or _id from the store's state, as every surface reads it. */
export function priorityInStore(state: { priorities?: Record<string, PriorityRow>; priorityDetails?: Record<string, PriorityDetailRow>; tasks?: TaskRows; plans?: TaskRows }, ref: string): PriorityView | undefined {
  const detail = lookup(state.priorityDetails, ref) as PriorityDetailRow | undefined;
  const listed = lookup(liveRows(state.priorities, state.tasks, state.plans), ref) as PriorityRow | undefined;
  const raw = (lookup(state.priorities, ref) as PriorityRow | undefined) ?? detail?.base;
  if (raw && detail?.items) return priorityView(withFullItems(raw, detail.items, listed, state.tasks, state.plans), detail);
  return priorityView(listed ?? (raw && withLiveTasks(raw, state.tasks, state.plans)), detail);
}
