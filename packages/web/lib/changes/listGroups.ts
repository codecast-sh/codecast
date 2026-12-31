// The changes list's groups, filters and names (docs/architecture/changes.md CH13), which the Deploys page's Shipping
// column reads too: grouped by who acts next as the board is, with everything that has ended behind it. The words and
// tones are the lifecycle's; nothing here names a state. Pure, with relative imports only.
import type { RepoChange } from "../../hooks/useChangesOf";
import { RECENT_FINISHED_MS } from "./assemble";
import { landingAsHistory, lifecycleSettled, vehicleName, type ChangeTone } from "./lifecycle";
import { isMine, type ChangeOwners } from "./owner";
import { codeChangeEndedAt, codeChangeOpen } from "./record";
import { changeRowOf, groupTone, isParked } from "./rows";

export type ChangeListGroupId = "you" | "moving" | "waiting" | "shipped" | "closed";

export const LIST_GROUPS: ReadonlyArray<{ id: ChangeListGroupId; label: string; tone: ChangeTone; folded?: true }> = [
  { id: "you", label: "Needs attention", tone: "blue" },
  { id: "moving", label: "Moving", tone: "yellow" },
  { id: "waiting", label: "Waiting", tone: "muted" },
  { id: "shipped", label: "Shipped", tone: "green" },
  { id: "closed", label: "Closed", tone: "dim", folded: true },
];

/** When a change reached main; null for one that has not. */
export const landedAt = (c: RepoChange): number | null => (c.facts.land?.state === "landed" ? c.record?.landed_at ?? c.facts.land.at ?? c.updated_at : null);

/** Over without landing. */
export const isClosed = (c: RepoChange): boolean => landedAt(c) === null && (c.record ? !codeChangeOpen(c.record) : !!c.facts.closed) && c.lifecycle.now.state === "stopped";

/** On main long enough that how its own deploy went is history: every deploy since carried it too. */
export const landedLongAgo = (c: RepoChange, now: number): boolean => { const at = landedAt(c); return at !== null && now - at > RECENT_FINISHED_MS; };

/** A change as the list draws it: one that landed long ago by what it settled as, so Shipped never says a row did not ship. */
export function asListed(c: RepoChange, now: number): RepoChange {
  const lifecycle = landedLongAgo(c, now) ? landingAsHistory(c.lifecycle) : c.lifecycle;
  return lifecycle === c.lifecycle ? c : { ...c, lifecycle };
}

/** Where a change sits: by who acts next until it is out, then with what shipped or closed. */
export function listGroupOf(c: RepoChange, now: number): ChangeListGroupId {
  if (isClosed(c)) return "closed";
  const n = c.lifecycle.now;
  const tone = groupTone(c.lifecycle);
  // Out, or on main and nothing read says more.
  if (landedAt(c) !== null && (lifecycleSettled(c.lifecycle) || n.state === "unknown" || landedLongAgo(c, now))) return "shipped";
  if (tone === "red" || tone === "blue") return "you";
  if (tone === "yellow" || tone === "orange") return "moving";
  return "waiting";
}

const TONE_RANK: Record<ChangeTone, number> = { red: 0, blue: 1, orange: 2, yellow: 3, muted: 4, green: 5, dim: 6 };
const endedAt = (c: RepoChange) => landedAt(c) ?? (c.record && codeChangeEndedAt(c.record)) ?? c.facts.closed?.at ?? c.updated_at;

/** How many changes an open group says it has: the ones known to be in it. A row still being read may turn out to have closed long ago. */
export const saidCount = (group: { changes: ReadonlyArray<RepoChange> }, reading: ReadonlySet<string>): number =>
  group.changes.reduce((n, c) => n + (reading.has(c.key) ? 0 : 1), 0);

/** Every group in reading order, the empty ones too. What needs someone puts failures first; what waits puts the parked last. */
export function groupList(changes: ReadonlyArray<RepoChange>, now: number, groupOf: (c: RepoChange) => ChangeListGroupId = (c) => listGroupOf(c, now)) {
  const held = new Map<ChangeListGroupId, RepoChange[]>(LIST_GROUPS.map((g) => [g.id, []]));
  for (const c of changes) held.get(groupOf(c))!.push(c);
  const parked = new Map((held.get("waiting") ?? []).map((c) => [c, isParked(changeRowOf(c), now)]));
  const newest = (a: RepoChange, b: RepoChange) => b.updated_at - a.updated_at || a.key.localeCompare(b.key);
  const order: Record<ChangeListGroupId, (a: RepoChange, b: RepoChange) => number> = {
    you: (a, b) => TONE_RANK[groupTone(a.lifecycle)] - TONE_RANK[groupTone(b.lifecycle)] || newest(a, b),
    moving: newest,
    waiting: (a, b) => Number(parked.get(a)) - Number(parked.get(b)) || newest(a, b),
    shipped: (a, b) => endedAt(b) - endedAt(a) || a.key.localeCompare(b.key),
    closed: (a, b) => endedAt(b) - endedAt(a) || a.key.localeCompare(b.key),
  };
  return LIST_GROUPS.map((g) => ({ ...g, changes: held.get(g.id)!.sort(order[g.id]) }));
}

/** When a row was last where it is: a finished change's end, else the last work on it. */
export const rowTime = (c: RepoChange): number => (landedAt(c) !== null || isClosed(c) ? endedAt(c) : c.updated_at);

/** What a change is called: its record's title, else what its run, its pull request or its commit is for, else the code it is on. */
export function changeTitle(c: RepoChange): string {
  const v = c.lifecycle.vehicle;
  return c.record?.title || c.ship?.change_title || c.ship?.task_title || (v.kind === "pr" ? v.title : null) || c.subject || vehicleName(v);
}

/** The writers this reader can open, the one at it last first. */
export const readableWriters = (c: RepoChange) => c.writers.filter((w) => w.title && w.href);

/** Where a row opens: the change's page, else its pull request, branch or commit, else the session at its shared checkout last. */
export const changeHref = (c: RepoChange): string | null => c.links.href ?? readableWriters(c)[0]?.href ?? null;

export type ChangeListFilters = { mine: boolean; repository: string | null; task: string | null };

export const NO_FILTERS: ChangeListFilters = { mine: false, repository: null, task: null };
/** What the list goes by: in a personal workspace every change is the reader's, so Mine is not offered there and says nothing. */
export const effectiveFilters = (f: ChangeListFilters, personal: boolean): ChangeListFilters => (personal && f.mine ? { ...f, mine: false } : f);
/** Where the filters last chosen in a workspace are remembered (lib/rememberedFilters' bag): one's repositories and tasks say nothing in another. */
export const filtersPage = (workspace: string | null): string => `changes:${workspace ?? ""}`;
export const filtering = (f: ChangeListFilters) => f.mine || !!f.repository || !!f.task;

/** The task a change is for, as its record or its run names it. */
export type ChangeTaskRef = { id: string | null; short_id: string | null; title: string | null };

/** `asked`: the id of the task the filter names by `ct-N`, for a change whose task this window does not hold. */
export function passes(c: RepoChange, f: ChangeListFilters, who: { me: string | null; owners: ChangeOwners; task: ChangeTaskRef | null; asked?: string | null }): boolean {
  if (f.mine && !isMine(who.owners, who.me)) return false;
  if (f.repository && c.repository !== f.repository) return false;
  return !f.task || (!!who.task && (who.task.short_id === f.task || who.task.id === f.task || (!!who.asked && who.task.id === who.asked)));
}

/** Whether nothing held says where a recorded change stands, which the list's read of them all would (`codeChanges.standing`). */
export function wantsStanding(c: RepoChange, now: number): boolean {
  if (!c.record) return false;
  if (codeChangeOpen(c.record)) return !!c.record.started_at && c.lifecycle.now.state === "unknown";
  return !!c.record.landed_at && !landedLongAgo(c, now) && c.facts.reach_read === "loading";
}

/** The address the list reads: `mine=1`, `repo=owner/name`, `task=ct-N`. */
export const LIST_PARAMS = ["mine", "repo", "task"] as const;
type Params = { get(name: string): string | null };
export const filtersOf = (p: Params): ChangeListFilters => ({
  mine: p.get("mine") === "1",
  repository: p.get("repo")?.trim().toLowerCase() || null,
  task: p.get("task")?.trim().toLowerCase() || null,
});
export const filterParams = (f: ChangeListFilters): Record<(typeof LIST_PARAMS)[number], string | null> => ({ mine: f.mine ? "1" : null, repo: f.repository, task: f.task });
