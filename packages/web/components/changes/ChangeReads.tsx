"use client";
// Keeps a few changes' own reads live while a surface needs what only they say (a run on one of them), and their rows in
// the store meanwhile. Draws nothing.
import { useSyncCodeChange } from "../../hooks/useCodeChanges";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { pinDetailRows } from "../../lib/detailRows";

function Read({ id }: { id: string }) {
  useSyncCodeChange(id);
  useWatchEffect(() => pinDetailRows("codeChangeDetails", [id]), [id]);
  return null;
}

export const ChangeReads = ({ ids }: { ids: ReadonlyArray<string> }) => <>{ids.map((id) => <Read key={id} id={id} />)}</>;
