import { useMemo } from "react";
import type { Lifecycle } from "@codecast/shared/changeLifecycle";
import type { ChangePullRequest } from "../lib/changes/pullRequest";
import { codeChangeLifecycle } from "../lib/changes/record";
import type { OpenPr } from "../lib/deploys/board";
import { useChangeReader, useCodeChange } from "./useCodeChanges";

/**
 * Where an open pull request's change is, from its record and the pull request. `runsRead`: the runs on their way are read
 * and none is this change's, so a change whose own runs are not read has nothing in flight.
 */
export function usePullLifecycle(shortId: string | null, pr: OpenPr, runsRead = true): Lifecycle | null {
  const { change } = useCodeChange(shortId, { feed: false });
  const viewer = useChangeReader();
  return useMemo(() => (change ? codeChangeLifecycle({ ...change, runs: change.runs ?? (runsRead ? [] : undefined) }, viewer, { pr: pr as unknown as ChangePullRequest }) : null), [change, viewer, pr, runsRead]);
}
