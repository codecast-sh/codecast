// The changes list (docs/architecture/changes.md CH13): every change of the active workspace, on every repository its
// rows name, filtered and grouped. It paints what the store holds and mounts the feeders the repository pages mount. What
// else it needs it names in `feeds`: a page that mounts them (components/changes/ChangeListFeeds) hands in what they
// said as `reads`, and the list then says which rows are still being read rather than file them by a guess.
import { useMemo, useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { RECENT_FINISHED_MS } from "../lib/changes/assemble";
import { RECENT_CHANGES_READ } from "../lib/changes/listAnswer";
import { asListed, groupList, landedAt, listGroupOf, passes, wantsStanding, type ChangeListFilters, type ChangeListGroupId, type ChangeTaskRef } from "../lib/changes/listGroups";
import { LANDED_SHOWN } from "../lib/changes/rows";
import { placeOfChange, withStand } from "../lib/changes/stand";
import { projectTiles, targetTiles, type TargetTile } from "../lib/changes/targetStrip";
import { projectsOf } from "../lib/deploys/projects";
import { recordTargets } from "../lib/deploys/targets";
import { activeWorkspaceKeyOf, type StrictWorkspaceKey } from "../lib/workspaceScope";
import type { ChangeListReads } from "./useChangeListReads";
import { useChangePeople, type ChangePeople } from "./useChangePeople";
import { useChangesOf, type RepoChange } from "./useChangesOf";
import { useChangeStandings, useTaskCodeChanges } from "./useCodeChanges";
import { useCoarseNow } from "./useCoarseNow";
import { useCheckouts, useSyncCheckouts } from "./useSyncCheckouts";
import { useDeployTargets } from "./useSyncDeployTargets";
import { useShipping } from "./useSyncShipping";
import { useStands } from "./useStands";
import { useWatchEffect } from "./useWatchEffect";

/** The repositories whose pull requests a list reads: the one picked, then the most recently worked on. */
const REPOSITORIES_READ = 12;
/** How long a list that opens cold keeps its rows where they are while the first reads say where each belongs. */
const SETTLE_MS = 2_500;
const NONE: ReadonlySet<string> = new Set();

export type ChangeList = {
  groups: ReturnType<typeof groupList>;
  /** Where the code runs: a tile per deploy target, or per project in a personal workspace. */
  tiles: TargetTile[];
  /** Rows the filters keep, and rows there are. */
  shown: number;
  total: number;
  /** The repositories and tasks the rows name, for the filters. */
  repositories: string[];
  tasks: ChangeTaskRef[];
  people: ChangePeople;
  /** What the page is to feed: pull requests by repository, where the workspace's recorded changes stand, and reaches by landing for those with no record. */
  feeds: { pulls: ReadonlyArray<string>; reach: ReadonlyArray<string>; standing: StrictWorkspaceKey | null };
  /** The rows whose state is still being read: they say so and claim nothing. */
  reading: ReadonlySet<string>;
  /** Every read has answered or failed, so an empty list is empty. */
  ready: boolean;
  /** The same, the picked task's own changes among them. */
  answered: boolean;
  /** The records could not be read. */
  failed: boolean;
  /** Something else the rows are worked out from could not be. */
  partial: boolean;
  /** The store already holds every change that ended, so there is nothing older to page to. */
  whole: boolean;
  personal: boolean;
};

/** A pull request no record holds, as a cache may still have it: open. */
const openPull = (c: RepoChange) => !c.record && c.facts.vehicle.kind === "pr" && !c.facts.closed && c.facts.land?.state !== "landed";

export function useChangeList(filters: ChangeListFilters, reads?: ChangeListReads): ChangeList {
  const workspace = useInboxStore(activeWorkspaceKeyOf) as StrictWorkspaceKey | null;
  const checkoutsFeed = useSyncCheckouts(workspace);
  const checkouts = useCheckouts(workspace);
  const targets = useDeployTargets(workspace);
  const { shipping, error: shippingError, failed: shippingFailed } = useShipping(workspace);
  const standingSaid = workspace ? reads?.standing.get(workspace) : undefined;
  const standing = useChangeStandings(workspace, standingSaid === "read");
  const { changes: assembled, repositories, feed } = useChangesOf({ workspace, repositories: null, checkouts, targets: targets.ready ? targets.targets : undefined, shipping, history: true, reachSaid: reads?.reach, standing });
  // Groups turn on days, not seconds: on a ten-minute clock a ticking row stays where it is.
  const clock = Math.floor(useCoarseNow(60_000) / 600_000) * 600_000;

  const pulls = useMemo(() => [...new Set([...(filters.repository && repositories.includes(filters.repository) ? [filters.repository] : []), ...repositories])].slice(0, REPOSITORIES_READ), [repositories, filters.repository]);
  // A pull request closed while nobody looked stays open in the cache until its repository answers. Until then its row says
  // nothing of where it stands, and one of a repository this list never asks about is not drawn.
  const pullsSaid = reads?.pulls;
  const stands = useStands(workspace, assembled, shipping, targets.deploys);
  const changes = useMemo(() => {
    const asked = new Set(pulls);
    return assembled.filter((c) => !pullsSaid || !openPull(c) || pullsSaid.has(c.repository) || asked.has(c.repository)).map((c) => withStand(asListed(c, clock), stands.get(c.key)));
  }, [assembled, pulls, pullsSaid, clock, stands]);
  const people = useChangePeople(changes);
  const me = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));

  const tasks = useMemo(() => {
    const seen = new Map<string, ChangeTaskRef>();
    for (const c of changes) {
      const task = people.taskOf(c);
      if (task?.short_id && !seen.has(task.short_id)) seen.set(task.short_id, task);
    }
    return [...seen.values()];
  }, [changes, people]);
  // One task's changes are read whole, however long ago they ended.
  const picked = useTaskCodeChanges(filters.task);
  const kept = useMemo(() => changes.filter((c) => passes(c, filters, { me, owners: people.ownersOf(c), task: people.taskOf(c), asked: picked.id })), [changes, filters, me, people, picked.id]);

  const landings = useMemo(() => kept.filter((c) => !c.record && c.reach_ref && landedAt(c) !== null && clock - landedAt(c)! <= RECENT_FINISHED_MS).sort((a, b) => landedAt(b)! - landedAt(a)!).slice(0, LANDED_SHOWN), [kept, clock]);
  const reachSaid = reads?.reach;
  const loading = useMemo(() => new Set(reachSaid ? [
    ...(standingSaid ? [] : kept.filter((c) => wantsStanding(c, clock)).map((c) => c.key)),
    ...landings.filter((c) => c.facts.reach_read === "loading" && !reachSaid.has(c.reach_ref!)).map((c) => c.key),
  ] : []), [kept, clock, standingSaid, landings, reachSaid]);

  const ready = feed.ready && checkoutsFeed.ready && (targets.ready || targets.failed) && (!!shipping || shippingError || shippingFailed) && (!pullsSaid || pulls.every((r) => pullsSaid.has(r)));

  // A list that opens cold regroups once: the rows still being read stay put until all have answered, or long enough passed.
  const [settledFor, setSettledFor] = useState<string | null>(null);
  const settling = !!reads && settledFor !== workspace;
  const [put, setPut] = useState(NONE);
  if (settling && [...loading].some((k) => !put.has(k))) setPut(new Set([...put, ...loading]));
  const done = ready && !loading.size;
  useWatchEffect(() => {
    if (!settling) return;
    // An answer counts a moment before the store draws it, and what it brings may have more to read.
    const wait = setTimeout(() => setSettledFor(workspace), done ? 50 : SETTLE_MS);
    return () => clearTimeout(wait);
  }, [settling, done, workspace]);

  const waits = settling ? put : loading;
  const groups = useMemo(() => {
    // A landing nobody has read yet is where most of them end while the list opens, and on its way once it is open.
    const groupOf = (c: RepoChange): ChangeListGroupId => (!waits.has(c.key) ? listGroupOf(c, clock) : settling && landedAt(c) !== null ? "shipped" : placeOfChange(c));
    return groupList(kept, clock, groupOf);
  }, [kept, clock, waits, settling]);
  const reading = useMemo(() => (pullsSaid ? new Set([...waits, ...kept.filter((c) => openPull(c) && !pullsSaid.has(c.repository)).map((c) => c.key)]) : NONE), [waits, kept, pullsSaid]);

  // A deploy's time left moves by the minute; a tile's place never does.
  const now = useCoarseNow(60_000);
  const personal = !!workspace?.startsWith("user:");
  const runs = shipping?.runs;
  const tiles = useMemo(() => {
    if (!workspace) return [];
    const { deploys, productions } = targets;
    const all = [...targets.targets, ...recordTargets(targets.targets, deploys, personal ? "" : workspace.slice(5))];
    return personal ? projectTiles(projectsOf(all, deploys, runs ?? [], checkouts, workspace, now), deploys, now) : targetTiles({ targets: all, deploys, productions, now });
  }, [workspace, personal, targets, runs, checkouts, now]);

  const feeds = useMemo(() => ({ pulls, reach: [...new Set(landings.map((c) => c.reach_ref!))], standing: workspace }), [pulls, landings, workspace]);
  const records = useMemo(() => changes.reduce((n, c) => n + (c.record ? 1 : 0), 0), [changes]);
  return {
    groups, tiles, shown: kept.length, total: changes.length, repositories, tasks, people, feeds, reading,
    ready, answered: ready && (!filters.task || picked.ready),
    failed: !!feed.error || !!picked.error, partial: !!checkoutsFeed.error || shippingError || shippingFailed || targets.failed || standingSaid === "failed" || pulls.some((r) => pullsSaid?.get(r) === "failed"),
    whole: feed.ready && !feed.error && records < RECENT_CHANGES_READ, personal,
  };
}
