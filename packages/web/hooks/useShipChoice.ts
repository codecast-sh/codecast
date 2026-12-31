"use client";
// Which change a Ship press on a session is for (docs/architecture/changes.md CH10, rule 13): its open changes in its own
// repository, less any a run is taking out now. One is named without asking, several wait for the person to pick, and
// none leaves the press to make one. Mount ChangeReads over `reads` wherever this is shown: a change's own read is what
// says whether a run has it.
import { useMemo, useState } from "react";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { codeChangeOpen, codeChangeReserved, type CodeChangeDetailRow, type CodeChangeView } from "../lib/changes/record";
import { useInboxStore } from "../store/inboxStore";
import { useLiveCodeChanges, useMayHaveChanges, useSessionCodeChanges } from "./useCodeChanges";
import { useCollectionRows } from "./useCollectionRows";
import { repositoryOfRemote, sessionRemoteOf } from "./useRepoFlows";
import { beingShipped } from "./useSessionChangeChip";
import { useStays } from "./useStays";

export type ShipChoice = {
  /** The changes a press could be for, newest first. */
  options: CodeChangeRow[];
  /** The one it is for: the only one, or the one picked. */
  change: CodeChangeRow | null;
  pick: (shortId: string) => void;
  /** What a press waits for. */
  waits: "reading" | "pick" | null;
  /** The changes to keep read while this is shown. */
  reads: string[];
};

/** A session's changes past these are not read on their own. */
const READS = 8;
/** How long a press waits for a read that does not come. */
const READ_MS = 4_000;
const NO_IDS: string[] = [];
const runsSig = (d: CodeChangeDetailRow) => (beingShipped(d as unknown as CodeChangeView) ? "1" : "");

export function useShipChoice(conversationId: string, enabled: boolean): ShipChoice {
  const { changes, ready, answer } = useSessionCodeChanges(enabled ? conversationId : null);
  const repository = useInboxStore((s) => (enabled ? repositoryOfRemote(sessionRemoteOf(s as any, conversationId))?.toLowerCase() ?? null : null));
  const [picked, setPicked] = useState<string | null>(null);
  const open = useMemo(
    () => (enabled ? changes.filter((c) => codeChangeOpen(c) && !codeChangeReserved(c) && !!c.repository && (!repository || c.repository === repository)) : []),
    [enabled, changes, repository],
  );
  const reads = useMemo(() => (open.length ? open.slice(0, READS).map((c) => c._id) : NO_IDS), [open]);
  const live = useLiveCodeChanges(reads);
  const inOpen = useMemo(() => { const ids = new Set(reads); return (d: CodeChangeDetailRow) => ids.has(d._id); }, [reads]);
  const details = useCollectionRows<CodeChangeDetailRow>("codeChangeDetails", { where: inOpen, sig: runsSig });
  const options = useMemo(() => {
    const fresh = new Set(live ? live.split(",") : []);
    const shipping = new Set(details.filter((d) => fresh.has(d._id) && runsSig(d)).map((d) => d._id));
    return open.filter((c) => !shipping.has(c._id));
  }, [open, details, live]);
  // The answer is here a render before the store holds its rows: until each one it names is held, nothing is known to be open or not.
  const arriving = useMemo(() => { const held = new Set(changes.map((c) => c._id)); return !!answer?.some((c) => !held.has(c._id)); }, [answer, changes]);
  // Where the session can have no change, a press waits for no answer.
  const may = useMayHaveChanges(enabled ? conversationId : null);
  const unread = enabled && ((may && !ready) || arriving || reads.length > (live ? live.split(",").length : 0));
  const slow = useStays(unread, READ_MS);
  const change = options.length === 1 ? options[0]! : options.find((c) => c.short_id === picked) ?? null;
  const waits = unread && !slow ? "reading" as const : options.length > 1 && !change ? "pick" as const : null;
  return { options, change, pick: setPicked, waits, reads };
}
