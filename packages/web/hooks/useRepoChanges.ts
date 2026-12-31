// Every change on a repository, each with its lifecycle (docs/architecture/
// changes.md), for the chips the branches, deploys and pipeline pages and a
// message's branch reference draw. Mounts the feeders the pages already mount
// (checkouts, deploy targets, the repository's pull requests; GitHub's branch
// list only when asked), reads the store, and assembles (lib/changes/assemble).
// A landed change's reach is read from the store's deployReach rows; the row
// that draws a change feeds and pins its own with useChangeReach, so a chip
// nobody draws costs no subscription.
// The changes the server holds as objects (chg-N) take in the rows worked out
// here (lib/changes/joinRecords): fed and read as the pages read them, with
// what their own read says while a pill or a page keeps one open, and the runs
// the inbox feeds. A server that has none leaves the worked out rows as they are.
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { activeTeamIdOf } from "../lib/activeTeam";
import type { RepoChangeRows } from "../lib/changes/assemble";
import { teamWorkspaceKey } from "../lib/workspaceScope";
import { useMemo } from "react";
import { useChangesOf, type RepoChange } from "./useChangesOf";
import { useDeployReach, type DeployReachRow } from "./useDeployReach";
import { useCheckouts, useSyncCheckouts } from "./useSyncCheckouts";
import { useDeployTargets } from "./useSyncDeployTargets";
import { useSyncPullRequests } from "./useSyncTimeline";

export type { RepoChange } from "./useChangesOf";

/** How many of the repository's newest pull requests are fed: enough to hold a week's merged ones and every open one touched lately. */
export const PR_LIMIT = 50;

/**
 * Every change on `repository` in flight or finished within the week, freshest first. `teamId` defaults to the active
 * team. `branches`, GitHub's branch list a page already read (the branches page): a pushed branch with commits main lacks
 * that no checkout or pull request names becomes a change of its own.
 */
export function useRepoChanges(repository: string | null | undefined, teamId?: string | null, opts?: { branches?: RepoChangeRows["branches"] }): { ready: boolean; changes: RepoChange[] } {
  const activeTeam = useInboxStore((s) => {
    const id = activeTeamIdOf(s);
    return id && isConvexId(id) ? id : null;
  });
  const team = teamId === undefined ? activeTeam : teamId;
  const repo = repository?.toLowerCase() ?? null;

  const workspace = teamWorkspaceKey(team);

  const checkoutsFeed = useSyncCheckouts(workspace);
  const checkouts = useCheckouts(workspace, repo);
  const { targets, ready: targetsReady } = useDeployTargets(workspace);
  const prsFeed = useSyncPullRequests(repo ? { repository: repo, limit: PR_LIMIT } : "skip");
  const repositories = useMemo(() => (repo ? [repo] : []), [repo]);
  const { changes } = useChangesOf({ workspace, repositories, checkouts, targets: targetsReady ? targets : undefined, branches: opts?.branches });

  const ready = !!repo && checkoutsFeed.ready && targetsReady && prsFeed.ready;
  return { ready, changes };
}

/** Feed and pin a landed change's reach while its row is drawn; useRepoChanges reads it back. Call it in each row. */
export function useChangeReach(reachRef: string | null | undefined): DeployReachRow | undefined {
  return useDeployReach(reachRef ?? null);
}
