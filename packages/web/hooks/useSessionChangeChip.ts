"use client";
// What the session header's Ship chip says of the session's change (docs/architecture/changes.md CH2, CH13): the word and
// tone its inbox card and its own page say, for the change its run is an attempt at. A session with no run on its way
// takes the change another session is shipping with its edits in it, so nobody is asked to ship work already on its way.
import { useMemo } from "react";
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import { runIsLive } from "../lib/ship/journey";
import { codeChangeOpen, type CodeChangeView } from "../lib/changes/record";
import { useCodeChange, useCodeChangeLifecycle, useMayHaveChanges, useSessionCodeChanges } from "./useCodeChanges";
import { useSessionShip } from "./useSessionShipState";

type OwnRun = { change_short_id?: string | null; created_at?: number; status?: string } | null | undefined;
export type ChangeChipWords = { words: string; tone: string };

/** Pure: a run is taking this change out right now, one the reader may not see included. */
export const beingShipped = (c: CodeChangeView | undefined): boolean => !!c && codeChangeOpen(c) && !!c.runs?.some((r) => (isPrivateLink(r) ? r.live !== false : runIsLive(r)));

/** `run`: the session's own, null when it has none and undefined while that is read. `open`: its panel is, which reads
 *  the session's changes whatever this window holds. Every session's header calls this, so closed it asks only where there may be one. */
export function useSessionChangeChip(conversationId: string, run: OwnRun, open = false): { chip: ChangeChipWords | null; elsewhere: string | null } {
  const ship = useSessionShip(conversationId);
  const looks = run !== undefined && !runIsLive(run as any);
  const may = useMayHaveChanges(looks ? conversationId : null);
  const { changes } = useSessionCodeChanges(looks && (may || open) ? conversationId : null);
  // The newest one still open that its own run was not about, and that came after that run.
  const other = useMemo(() => (looks ? changes.find((c) => codeChangeOpen(c) && c.short_id !== run?.change_short_id && c.created_at > (run?.created_at ?? 0))?.short_id ?? null : null), [looks, changes, run?.change_short_id, run?.created_at]);
  const { change } = useCodeChange(other);
  const lifecycle = useCodeChangeLifecycle(other, { feed: false });
  const elsewhere = other && beingShipped(change) ? other : null;
  const now = elsewhere ? lifecycle?.now : run?.change_short_id && ship?.change === run.change_short_id ? ship.now : null;
  const word = now?.word ?? null;
  const tone = now?.tone ?? null;
  return useMemo(() => ({ chip: word && tone ? { words: word, tone } : null, elsewhere }), [word, tone, elsewhere]);
}
