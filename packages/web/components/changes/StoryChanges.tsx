// The code changes a daily edition's story covers (docs/architecture/changes.md CH13): the records whose landing holds
// one of its commits. A change this window does not hold is left out; the story's sessions and pull requests stay.
import { useMemo } from "react";
import type { StoryRow } from "../../hooks/useSyncChanges";
import { useLandedChanges } from "../../hooks/useChangeOfCode";
import { EntityIdPill } from "../EntityIdPill";

const SHOWN = 4;

export function StoryChanges({ story }: { story: Pick<StoryRow, "commit_shas" | "repository"> }) {
  const landed = useLandedChanges();
  const ids = useMemo(() => [...new Set(story.commit_shas.flatMap((sha) => landed(sha, story.repository)?.short_id ?? []))], [story, landed]);
  return (
    <>
      {ids.slice(0, SHOWN).map((id) => <EntityIdPill key={id} type="change" id={id} compact />)}
      {ids.length > SHOWN && <span className="text-sol-text-dim">+{ids.length - SHOWN}</span>}
    </>
  );
}
