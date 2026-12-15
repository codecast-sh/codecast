// The inbox's priority chips and Priorities order. Every card filed under one
// of the viewer's priorities names its rank and title (priorityPlaceReader,
// rankLabelOf); the Priorities view also sorts: each status section by the viewer's
// priority a session serves, by its rank in whichever workspace holds it (the
// active workspace's first on a tie), every other session after, in the
// order it already had. With Weighted on (ui.inbox_priority_weighted), each
// rank carries its workspace's handicap, which a mod publishes
// (priorityHandicapsOf), and everything that orders or cuts by rank reads
// rank + handicap. A leaf (no store imports)
// so the store and the panel share it without a cycle.
import { priorityPositions, type PriorityRow } from "@codecast/shared/contracts/priorities";
import { workspaceFeatureEnabled } from "@codecast/shared/contracts";
import { isOpen } from "../lib/priorityFilters";
import { activeWorkspaceKey, workspaceDisplayName, workspaceRefOf } from "../lib/workspaceScope";
import { makeCollectionSig } from "./wakeSig";

type PriorityLinked = { priority_id?: string | null };
type RankedRow = Pick<PriorityRow, "_id" | "short_id" | "title" | "status" | "person_pos" | "ai_rank" | "last_active_at" | "user_id" | "workspace" | "mine" | "session_id">;
type Ranks = Map<string, number>;

/** One of the viewer's active priorities with its rank, id, title and own session, in any workspace they hold (convex priorityRanks.mine). */
export type PriorityRankEntry = { _id: string; workspace: string; rank: number; short_id: string; title: string; session_id?: string };

/**
 * Where a session sits in the viewer's order: the priority's rank, and the
 * priority's workspace when that is not the active one (null when it is);
 * with the priority's `pri-N` and title, which its chip names. `own`: the
 * session is the one that runs the priority (its session_id).
 */
export type PriorityPlace = { rank: number; workspace: string | null; shortId: string; title: string; own: boolean; handicap?: number };

/** A session's place, or null: no link, or no rank of the viewer's (a teammate's priority, one not active). */
export type PriorityStanding = PriorityPlace | null;

/** What a card's priority chip shows: the rank and title, the `pri-N` it opens, the other workspace it is in, and the ranks Weighted adds (0: none). null: no chip. */
export type PriorityRankLabel = { rank: number; workspace: string | null; shortId: string; title: string; own: boolean; handicap?: number } | null;

/** A place's rank as everything that orders or cuts by rank reads it: its rank plus its workspace's handicap while Weighted is on. */
export function weightedRank(p: { rank: number; handicap?: number }): number {
  return p.rank + (p.handicap ?? 0);
}

/**
 * The key a mod's local half publishes ($.publish) to weight the viewer's
 * priorities: { [workspace key ("team:<id>", "user:<id>")]: ranks added }.
 * The day balancer's mod publishes its time-of-day handicaps under it.
 */
export const PRIORITY_HANDICAPS_KEY = "priority_handicaps";

type ModStateRow = { mod_id?: string; user_id?: string; key?: string; value?: unknown; updated_at?: number };

/** What the order reads off the store. */
export type PriorityOrderState = {
  priorities?: Record<string, RankedRow>;
  priorityRanks?: Record<string, PriorityRankEntry>;
  sessions?: Record<string, PriorityLinked | undefined>;
  currentUser?: { _id?: unknown } | null;
  clientState?: { ui?: { active_team_id?: string | null; inbox_priority_weighted?: boolean } };
  /** What mods' local halves published, and the mods (whether each is on): the handicaps' source. */
  modState?: Record<string, ModStateRow | undefined>;
  mods?: Record<string, { enabled?: boolean } | undefined>;
};

/**
 * The handicaps the viewer's own enabled mod publishes, each rounded to whole
 * ranks (a chip shows "+2", and Top N cuts on the same number), by workspace
 * key; null when none does. The newest wins when two mods publish.
 */
export function publishedHandicaps(state: PriorityOrderState): Record<string, number> | null {
  const viewer = state.currentUser?._id ? String(state.currentUser._id) : null;
  if (!viewer || !state.modState) return null;
  let best: ModStateRow | null = null;
  for (const row of Object.values(state.modState)) {
    if (!row || row.key !== PRIORITY_HANDICAPS_KEY || String(row.user_id) !== viewer) continue;
    if (!row.mod_id || !state.mods?.[row.mod_id]?.enabled) continue;
    if (!best || (row.updated_at ?? 0) > (best.updated_at ?? 0)) best = row;
  }
  const value = best?.value;
  if (!value || typeof value !== "object") return null;
  const out: Record<string, number> = {};
  for (const [ws, n] of Object.entries(value as Record<string, unknown>)) {
    if (typeof n === "number" && Number.isFinite(n)) out[ws] = Math.round(n);
  }
  return out;
}

/** The handicaps the order applies: the published ones while Weighted is on, else null. */
export function priorityHandicapsOf(state: PriorityOrderState): Record<string, number> | null {
  return state.clientState?.ui?.inbox_priority_weighted ? publishedHandicaps(state) : null;
}

/** Whether any workspace the viewer works in has priorities on: then every card's chip is fed and read. */
export function prioritiesAnywhere(s: { teams?: readonly unknown[] | null }): boolean {
  return workspaceFeatureEnabled((s.teams ?? []) as never, null, "priorities");
}

/** The one reader of a session's priority link (the conversation's priority_id). */
export function sessionPriorityOf(s: PriorityLinked): { priorityId: string } | null {
  return s.priority_id ? { priorityId: s.priority_id } : null;
}

/** Every loaded open priority's position among its owner's open ones (1 = first), by _id, as /priorities numbers them (lib/priorities withLiveRanks): a completed one holds no rank. */
export function priorityRanks(priorities: Record<string, RankedRow> | undefined): Ranks {
  return priorityPositions(Object.values(priorities ?? {}).filter(isOpen), (r) => String(r._id));
}

/**
 * The standing reader the Priorities view sorts and labels by. The active
 * workspace's ranks are read off its `priorities` rows, so a move paints at
 * once, while those rows are fed (`activeRowsLive`: web feeds them in every
 * view, the phone only in its Priorities view); else, and for another
 * workspace, off `priorityRanks`, which holds only active priorities, so a
 * cached row never labels a card with a stale rank or a retired priority.
 * Ranks count open priorities only (priorityRanks), as /priorities does.
 * Links are read from the state's current session rows by id: a placed row
 * can be an older copy kept while nothing it draws changed.
 */
export function priorityPlaceReader(state: PriorityOrderState, { activeRowsLive = true }: { activeRowsLive?: boolean } = {}): (s: PriorityLinked & { _id?: string }) => PriorityStanding {
  const viewer = state.currentUser?._id ? String(state.currentUser._id) : null;
  const active = activeWorkspaceKey(state.clientState?.ui?.active_team_id, viewer);
  const ranks = priorityRanks(state.priorities);
  const handicaps = priorityHandicapsOf(state);
  // Only a non-zero handicap rides on the place, so an unweighted place reads as it always has.
  const handicapOf = (workspace: string) => (handicaps?.[workspace] ? { handicap: handicaps[workspace] } : null);
  return (s) => {
    const link = sessionPriorityOf((s._id && state.sessions?.[s._id]) || s);
    if (!link || !viewer) return null;
    const row = state.priorities?.[link.priorityId];
    if (row && row.workspace === active && activeRowsLive) {
      const rank = String(row.user_id) === viewer ? ranks.get(String(row._id)) : undefined;
      return rank == null ? null : { rank, workspace: null, shortId: row.short_id, title: row.title, own: !!s._id && String(row.session_id ?? "") === s._id, ...handicapOf(row.workspace) };
    }
    const entry = state.priorityRanks?.[link.priorityId];
    if (!entry) return null;
    // The server's rank still counts completed priorities, so a live loaded row's rank wins (none once completed); an unloaded one keeps the server's number.
    const rank = row && activeRowsLive && String(row.user_id) === viewer ? ranks.get(String(row._id)) : entry.rank;
    if (rank == null) return null;
    return { rank, workspace: entry.workspace === active ? null : entry.workspace, shortId: entry.short_id, title: entry.title, own: !!s._id && (entry.session_id ?? "") === s._id, ...handicapOf(entry.workspace) };
  };
}

const labels = new Map<string, NonNullable<PriorityRankLabel>>();

/** A standing's chip label, one object per rank, workspace and priority, so a card's prop keeps its identity while its label does. */
export function rankLabelOf(standing: PriorityStanding): PriorityRankLabel {
  if (!standing) return null;
  const handicap = standing.handicap ?? 0;
  const key = `${standing.rank}|${standing.workspace ?? ""}|${standing.shortId}|${standing.title}|${standing.own ? 1 : 0}|${handicap}`;
  let label = labels.get(key);
  if (!label) labels.set(key, (label = { rank: standing.rank, workspace: standing.workspace, shortId: standing.shortId, title: standing.title, own: standing.own, ...(handicap ? { handicap } : null) }));
  return label;
}

/** The workspace a rank from outside the active one carries on its chip: a team's icon, colour and name, or the viewer's personal workspace. */
export type WorkspaceMark = { personal: true; name: string } | { personal: false; name: string; icon: string | null; color: string | null };

export function workspaceMarkOf(
  workspace: string,
  teams: ReadonlyArray<{ _id?: string; name?: string; icon?: string | null; icon_color?: string | null }> | null | undefined,
  viewerId: string | null | undefined,
): WorkspaceMark | null {
  const ref = workspaceRefOf({ workspace });
  if (!ref) return null;
  const name = workspaceDisplayName(ref, teams, viewerId);
  if (ref.kind !== "team") return { personal: true, name };
  const team = (teams ?? []).find((t) => t?._id === ref.id);
  return { personal: false, name, icon: team?.icon ?? null, color: team?.icon_color ?? null };
}

/** The chip's accessible name. */
export function rankTitle(label: NonNullable<PriorityRankLabel>, mark: WorkspaceMark | null): string {
  return `${label.own ? "Runs your" : "Your"} priority #${label.rank}${label.title ? `: ${label.title}` : ""}${mark ? ` in ${mark.name}` : ""}${label.handicap ? `, ${handicapText(label.handicap)} for the hour` : ""}`;
}

/** A handicap as its chip shows it: "+2", "−1". */
export function handicapText(n: number): string {
  return n > 0 ? `+${n}` : `−${-n}`;
}

/** Stable: ranked rows by rank in any workspace (weightedRank), the active workspace's first on a tie; every other row after in its given order. */
export function sortByPriority<T>(items: readonly T[], placeOf: (s: T) => PriorityStanding): T[] {
  const tier = (p: PriorityStanding) => (!p ? 2 : p.workspace ? 1 : 0);
  const keyed = items.map((s, i) => ({ s, i, p: placeOf(s) }));
  keyed.sort((a, b) =>
    (a.p && b.p ? weightedRank(a.p) - weightedRank(b.p) : 0)
    || tier(a.p) - tier(b.p)
    || a.i - b.i);
  return keyed.map((k) => k.s);
}

/**
 * The decision queue in the inbox's Priorities view: each session's asks stay
 * together and in their order, the sessions sorted by the rank of the
 * viewer's priority they serve as the inbox sorts them (sortByPriority), the
 * rest after in queue order. The one order the panel numbers and the stepper
 * walks (hooks/useDecisionQueue).
 */
export function sortQueueByPriority<T extends { conversationId: string }>(items: readonly T[], placeOf: (conversationId: string) => PriorityStanding): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const g = groups.get(item.conversationId);
    if (g) g.push(item);
    else groups.set(item.conversationId, [item]);
  }
  return sortByPriority([...groups], ([id]) => placeOf(id)).flatMap(([, asks]) => asks);
}

/**
 * Ctrl+I's pick from one walk (walkOrder). A fresh press takes the first row;
 * a press that continues a streak of presses (`walking`) takes the first row
 * after the open session, wrapping. Neither ever picks the open session itself,
 * so a walk holding only it gives nothing and Ctrl+I falls through to the next.
 */
export function walkPick<T extends { _id: string }>(order: readonly T[], currentId: string | null | undefined, walking: boolean): T | undefined {
  const at = walking && currentId ? order.findIndex((s) => s._id === currentId) : -1;
  const from = at === -1 ? order : [...order.slice(at + 1), ...order.slice(0, at)];
  return from.find((s) => s._id !== currentId);
}

// What the order reads, as digests for a list's wake deps: each session's
// link; each loaded priority's owner, what its rank is read from and what
// its chip names; each ranked entry; the viewer and
// active workspace.
const EMPTY = {};
const sessionPriorityLinkSig = makeCollectionSig((s: PriorityLinked) => (s.priority_id ? s.priority_id : null));
const priorityRowsSig = makeCollectionSig((p: RankedRow) =>
  `${p.user_id}:${p.workspace}:${p.status}:${isOpen(p) ? 1 : 0}:${p.person_pos ?? ""}:${p.ai_rank ?? ""}:${p.last_active_at}:${p.short_id}:${p.title}:${p.session_id ?? ""}`);
const priorityRankEntriesSig = makeCollectionSig((e: PriorityRankEntry) => `${e.workspace}:${e.rank}:${e.short_id}:${e.title}:${e.session_id ?? ""}`);

export function priorityOrderSig(s: PriorityOrderState): string {
  return [
    sessionPriorityLinkSig((s.sessions ?? EMPTY) as Record<string, PriorityLinked>),
    priorityRowsSig(s.priorities ?? EMPTY),
    priorityRankEntriesSig(s.priorityRanks ?? EMPTY),
    String(s.currentUser?._id ?? ""),
    s.clientState?.ui?.active_team_id ?? "",
    JSON.stringify(priorityHandicapsOf(s) ?? null),
  ].join("|");
}
