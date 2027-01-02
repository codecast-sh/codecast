// What a list of changes asks for at the level of its page (docs/architecture/changes.md CH13): each repository's pull
// requests, where the workspace's recorded changes stand (one read for them all), and how far each recent landing no
// record holds got. Where a change stands decides its group, so a folded group and a row past the ones drawn are asked
// for too. The page mounts the feeders (components/changes/ChangeListFeeds), and each says here when its answer is in.
import { useCallback, useMemo, useState } from "react";

export type ReadKind = "pulls" | "reach" | "standing";
export type ReadAnswer = "read" | "failed";
type Said = Record<ReadKind, ReadonlyMap<string, ReadAnswer>>;
/** What has answered since the page opened: `pulls` by repository, `reach` by landing, `standing` by workspace. */
export type ChangeListReads = Said & { report: (kind: ReadKind, key: string, answer: ReadAnswer) => void };

const NOTHING: Said = { pulls: new Map(), reach: new Map(), standing: new Map() };

export function useChangeListReads(): ChangeListReads {
  const [said, setSaid] = useState(NOTHING);
  const report = useCallback((kind: ReadKind, key: string, answer: ReadAnswer) => setSaid((was) => (was[kind].get(key) === answer ? was : { ...was, [kind]: new Map(was[kind]).set(key, answer) })), []);
  return useMemo(() => ({ ...said, report }), [said, report]);
}
