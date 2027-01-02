// The card a pull request's merge waits at (docs/architecture/changes.md CH10, rule 9): while the run shipping its change
// asks a person whether it ships, the server refuses every merge around that answer, so Merge leads to the card instead.
// Read from the change the store holds, and only while its own read is live: an answer from an hour ago would hold back a
// merge nothing holds. The caller draws `reads` with ChangeReads. The phone's bundle reaches this file: relative imports.
import { useMemo } from "react";
import { mergeCardOf, type MergeCard } from "../lib/prMerge";
import { changeOfPull, useChangesByPull } from "./useChangeOfCode";
import { useHeldCodeChange, useLiveCodeChanges } from "./useCodeChanges";

const NONE: ReadonlyArray<string> = [];

export function useMergeCard(pr: { repository: string; number: number; state: string }): { card: MergeCard | null; reads: ReadonlyArray<string> } {
  const id = changeOfPull(useChangesByPull(), pr.repository, pr.state === "open" ? pr.number : null)?._id ?? null;
  const reads = useMemo(() => (id ? [id] : NONE), [id]);
  const change = useHeldCodeChange(id);
  const live = useLiveCodeChanges(reads) !== "";
  return useMemo(() => ({ card: change && live ? mergeCardOf(change) : null, reads }), [change, live, reads]);
}
