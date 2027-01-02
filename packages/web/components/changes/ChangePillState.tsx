"use client";
// `chg-N` in a sentence, after its name: the five-stage track and the now's glyph (docs/architecture/changes.md CH4). A
// component of its own so only a change's pill reads who is looking.
import { useMemo } from "react";
import { useChangeReader } from "../../hooks/useCodeChanges";
import { changeReference } from "../../lib/changes/reference";
import type { CodeChangeView } from "../../lib/changes/record";
import { ChangeEnd, ChangeSegment, ChangeSegmentRoom } from "./ChangeChip";

/** `reading`: the change's own read is on its way, so what the record alone would say is not drawn only to be replaced. */
export function ChangePillState({ change, reading }: { change: CodeChangeView; reading: boolean }) {
  const reader = useChangeReader();
  const at = useMemo(() => changeReference(change, reader), [change, reader]);
  if (at?.draws === "track") return <ChangeSegment lifecycle={at.lifecycle} />;
  if (reading) return <ChangeSegmentRoom />;
  return at ? <ChangeEnd at={at} /> : null;
}
