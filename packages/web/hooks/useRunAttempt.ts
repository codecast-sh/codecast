// A run as one attempt at its change, read live (lib/changes/attempt).
import { useMemo } from "react";
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import type { CodeChangeRun } from "@codecast/shared/contracts/codeChange";
import { runAttemptOf, type RunAttempt } from "../lib/changes/attempt";
import { useCodeChange } from "./useCodeChanges";

export { attemptWords, runAttemptOf, type AttemptEntry, type RunAttempt } from "../lib/changes/attempt";

export function useRunAttempt(run: { _id: string; change_short_id?: string | null; change_title?: string | null } | null | undefined): RunAttempt | null {
  const { change } = useCodeChange(run?.change_short_id ?? null);
  return useMemo(() => (run ? runAttemptOf(run, change) : null), [run, change]);
}

/** The change's other attempts the reader may open; null until the change is read, and for a run with none. */
export function useOtherAttempts(run: { _id: string; change_short_id?: string | null } | null | undefined): CodeChangeRun[] | null {
  const { change } = useCodeChange(run?.change_short_id ?? null);
  return useMemo(() => (run && change?.runs ? change.runs.filter((r): r is CodeChangeRun => !isPrivateLink(r) && r._id !== run._id) : null), [run, change]);
}
