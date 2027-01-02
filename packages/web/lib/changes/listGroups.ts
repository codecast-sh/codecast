// The changes list's groups, filters and names (docs/architecture/changes.md CH13), which the Deploys page's Shipping
// column reads too: grouped by who acts next as the board is, with everything that has ended behind it. The words and
// tones are the lifecycle's; nothing here names a state. Pure, with relative imports only.
import type { RepoChange } from "../../hooks/useChangesOf";
import { RECENT_FINISHED_MS } from "./assemble";
import { landedAt } from "./landed";
import { landingAsHistory, lifecycleSettled, vehicleName, type ChangeTone } from "./lifecycle";
import { isMine, type ChangeOwners } from "./owner";
import { codeChangeEndedAt, codeChangeOpen } from "./record";
import { PARKED_AFTER_MS, changeRowOf, groupTone, isParked } from "./rows";
import { landTurn, placeOfChange, type ChangePlace } from "./stand";

export { landedAt };
export type ChangeListGroupId = "you" | ChangePlace | "parked" | "shipped" | "closed";

export const LIST_GROUPS: ReadonlyArray<{ id: ChangeListGroupId; label: string; tone: ChangeTone; folded?: true }> = [
  { id: "you", label: "Needs attention", tone: "blue" },
  { id: "deploy", label: "Going live", tone: "yellow" },
  { id: "land", label: "Landing", tone: "yellow" },
  { id: "check", label: "In check", tone: "yellow" },
  { id: "work", label: "In work", tone: "muted" },
  { id: "parked", label: "Parked", tone: "dim", folded: true },
  { id: "shipped", label: "Shipped", tone: "green" },
  { id: "closed", label: "Closed", tone: "dim", folded: true },
];

/** Over without landing. */
export const isClosed = (c: RepoChange): boolean => landedAt(c) === null && (c.record ? !codeChangeOpen(c.record) : !!c.facts.closed) && c.lifecycle.now.state === "stopped";

/** On main long enough that how its own deploy went is history: every deploy since carried it too. */
export const landedLongAgo = (c: RepoChange, now: number): boolean => { const at = landedAt(c); return at !== null && now - at > RECENT_FINISHED_MS; };

/** A change as the list draws it: one that landed long ago by what it settled as, so Shipped never says a row did not ship. */
export function asListed(c: RepoChange, now: number): RepoChange {
  const lifecycle = landedLongAgo(c, now) ? landingAsHistory(c.lifecycle) : c.lifecycle;
  return lifecycle === c.lifecycle ? c : { ...c, lifecycle };
}

/** Whether its run waits on a named person, the reader or another, as its facts record it. */
const asksSomeone = ({ facts: { run }, lifecycle: { now } }: RepoChange): boolean => now.state === "waiting" && !!run && !run.unheard && (run.state === "gate" || run.state === "asks");

/** Whether nothing moves a change until someone acts: a failure, a person's turn (the reader's or another's), or a run nothing will wake. */
export const needsSomeone = (c: RepoChange): boolean => { const tone = groupTone(c.lifecycle); return tone === "red" || tone === "blue" || c.stand?.kind === "stalled" || c.stand?.kind === "person" || asksSomeone(c); };

/** Where a change sits: with what waits on someone, else where it is on its way to live, else with what shipped or closed. */
export function listGroupOf(c: RepoChange, now: number): ChangeListGroupId {
  if (isClosed(c)) return "closed";
  // Out, or on main and nothing read says more.
  if (landedAt(c) !== null && (lifecycleSettled(c.lifecycle) || c.lifecycle.now.state === "unknown" || landedLongAgo(c, now))) return "shipped";
  // One held or stopped on purpose goes nowhere until what it waits for clears.
  if (c.stand?.kind === "held" && c.lifecycle.now.tone !== "blue") return "parked";
  if (needsSomeone(c)) return "you";
  // Work nobody has sent is parked once nobody is at it.
  return (isParked(changeRowOf(c), now) && now - c.updated_at > PARKED_AFTER_MS) ? "parked" : placeOfChange(c);
}

const TONE_RANK: Record<ChangeTone, number> = { red: 0, blue: 1, orange: 2, yellow: 3, muted: 4, green: 5, dim: 6 };
const endedAt = (c: RepoChange) => landedAt(c) ?? (c.record && codeChangeEndedAt(c.record)) ?? c.facts.closed?.at ?? c.updated_at;

/** How many changes an open group says it has: the ones known to be in it. A row still being read may turn out to have closed long ago. */
export const saidCount = (group: { changes: ReadonlyArray<RepoChange> }, reading: ReadonlySet<string>): number =>
  group.changes.reduce((n, c) => n + (reading.has(c.key) ? 0 : 1), 0);

/** Every group in reading order, the empty ones too. What needs someone puts failures first; what lands goes in its turn. */
export function groupList(changes: ReadonlyArray<RepoChange>, now: number, groupOf: (c: RepoChange) => ChangeListGroupId = (c) => listGroupOf(c, now)) {
  const held = new Map<ChangeListGroupId, RepoChange[]>(LIST_GROUPS.map((g) => [g.id, []]));
  for (const c of changes) held.get(groupOf(c))!.push(c);
  const newest = (a: RepoChange, b: RepoChange) => b.updated_at - a.updated_at || a.key.localeCompare(b.key);
  const ended = (a: RepoChange, b: RepoChange) => endedAt(b) - endedAt(a) || a.key.localeCompare(b.key);
  // One landing with no turn read goes before the line.
  const turn = (c: RepoChange) => landTurn(c) ?? (c.lifecycle.now.state === "active" ? 0 : Infinity);
  const order: Partial<Record<ChangeListGroupId, (a: RepoChange, b: RepoChange) => number>> = {
    you: (a, b) => TONE_RANK[groupTone(a.lifecycle)] - TONE_RANK[groupTone(b.lifecycle)] || newest(a, b),
    // Each repository has a line of its own, so two with the same turn stand side by side.
    land: (a, b) => (turn(a) === turn(b) ? a.repository.localeCompare(b.repository) || newest(a, b) : turn(a) - turn(b)),
    shipped: ended,
    closed: ended,
  };
  return LIST_GROUPS.map((g) => ({ ...g, changes: held.get(g.id)!.sort(order[g.id] ?? newest) }));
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
