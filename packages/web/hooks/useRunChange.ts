"use client";
import { useMemo } from "react";
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { ChangeRunReader, Lifecycle } from "@codecast/shared/changeLifecycle";
import { codeChangeLifecycle } from "../lib/changes/record";
import { lookup } from "../lib/liveEntities";
import type { SessionAsk } from "../lib/ship/sessionAsk";
import { useInboxStore } from "../store/inboxStore";
import { useChangeReader, useCodeChange } from "./useCodeChanges";

/**
 * Where a run's change is, from its record with this run as its newest; null when the store holds no record or the
 * record cannot say. Read from what the list feeds, never one subscription to a card.
 */
export function useRunChange(run: ShippingRun | null, ask: SessionAsk | null): Lifecycle | null {
  const { change } = useCodeChange(run?.change_short_id ?? null, { feed: false });
  const viewer = useChangeReader();
  // Its card is the viewer's to answer only when their own queue holds it and says so.
  const card = run?.status === "paused" ? run.gate_decision_short_id : null;
  const decision = useInboxStore((s) => (card ? (lookup(s.sessionDecisions as Record<string, any>, card) as ChangeRunReader["decision"]) : null)) ?? null;
  const holder = run?.ask?.people.join(", ") || null;
  return useMemo(() => (run ? codeChangeLifecycle(change, { ...viewer, ask, decision, holder }, { runs: [run] }) : null), [change, viewer, ask, decision, holder, run]);
}
