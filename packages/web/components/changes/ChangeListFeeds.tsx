// The feeders behind a list of changes (hooks/useChangeListReads), one to each thing it asks for, drawing nothing. The
// page mounts them, never a row: a folded group still needs to know where its changes stand. The phone reaches this file.
import { useDeployReachRead } from "../../hooks/useDeployReach";
import { useSyncChangeStandings } from "../../hooks/useCodeChanges";
import type { ChangeListReads } from "../../hooks/useChangeListReads";
import { useSyncOpenPullRequests } from "../../hooks/useSyncTimeline";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import type { StrictWorkspaceKey } from "../../lib/workspaceScope";

type Report = ChangeListReads["report"];

function PullsFeed({ repository, report }: { repository: string; report: Report }) {
  const { live, failed } = useSyncOpenPullRequests(repository);
  useWatchEffect(() => { if (live || failed) report("pulls", repository, live ? "read" : "failed"); }, [repository, live, failed, report]);
  return null;
}

function ReachFeed({ refId, report }: { refId: string; report: Report }) {
  const { ready, failed } = useDeployReachRead(refId);
  useWatchEffect(() => { if (ready) report("reach", refId, failed ? "failed" : "read"); }, [refId, ready, failed, report]);
  return null;
}

function StandingFeed({ workspace, report }: { workspace: StrictWorkspaceKey; report: Report }) {
  const { ready, failed } = useSyncChangeStandings(workspace);
  useWatchEffect(() => { if (ready || failed) report("standing", workspace, failed ? "failed" : "read"); }, [workspace, ready, failed, report]);
  return null;
}

export type ListFeeds = { pulls?: ReadonlyArray<string>; reach?: ReadonlyArray<string>; standing?: StrictWorkspaceKey | null };

export function ChangeListFeeds({ feeds, report }: { feeds: ListFeeds; report: Report }) {
  return (
    <>
      {feeds.pulls?.map((r) => <PullsFeed key={`pulls ${r}`} repository={r} report={report} />)}
      {feeds.reach?.map((r) => <ReachFeed key={`reach ${r}`} refId={r} report={report} />)}
      {feeds.standing ? <StandingFeed key={feeds.standing} workspace={feeds.standing} report={report} /> : null}
    </>
  );
}
