// A change as another surface names it (docs/architecture/changes.md CH3): its row and what may be said of where it
// stands. The row of a task, a search's hit and the phone's pill read this one, so none claims more than the rest. The
// phone's bundle reaches this file: relative imports, nothing DOM-only.
import { useMemo } from "react";
import { changeReference, type ChangeReference } from "../lib/changes/reference";
import type { CodeChangeView } from "../lib/changes/record";
import { useChangeReader, useCodeChange, useLiveCodeChanges } from "./useCodeChanges";

const NONE: ReadonlyArray<string> = [];

/**
 * `feed`: this surface keeps the change's own read live, and while it is on its way (`reading`) a word the record alone
 * would say is held back. Without it, where a change on its way stands is said only while something else keeps that read
 * live, never from an old answer.
 */
export function useChangeReference(ref: string | null | undefined, feed: boolean): { change: CodeChangeView | undefined; refused: boolean; at: ChangeReference | null } {
  const { change, ready, refused, error } = useCodeChange(ref, { feed });
  const id = change?._id;
  const live = !!useLiveCodeChanges(useMemo(() => (id ? [id] : NONE), [id]));
  const reader = useChangeReader();
  const reading = feed && !ready && !error;
  const at = useMemo(() => {
    const said = change ? changeReference(change, reader, feed || live) : null;
    return said?.draws === "end" && reading ? null : said;
  }, [change, reader, feed, live, reading]);
  return useMemo(() => ({ change, refused, at }), [change, refused, at]);
}
