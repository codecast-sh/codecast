"use client";

import { useMemo, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { DECISION_SET_PARAM, decisionNav, decisionSetHref, markDecisionOpened, parseDecisionSet, useDecisionListOrder, wasDecisionOpened, type DecisionSlot } from "../lib/decisions/decisionSet";
import { useDecisionQueue } from "./useDecisionQueue";
import { useDecisionsLater } from "./useDecisionsLater";

/** `aside`: whether the person set a decision aside (stepped past it in this tab, or put it off), the one rule every Next reads. */
export type DecisionStep = { pos: { at: number; prev: string | null; next: string | null }; total: number; go: (ref: string | null) => void; aside: (ref: string) => boolean };

const SESSION_REF = "s:";

/** The queue the sidebar counts, in its own order: a decision by its id, a session parked on a terminal question as
 *  `s:<conversation>`, which opens that session (a terminal prompt is answered there). */
function useQueueOrder(): string[] {
  const queue = useDecisionQueue();
  return useMemo(() => queue.map((q) => (q.decisionId ? q.shortId ?? q.decisionId : `${SESSION_REF}${q.conversationId}`)), [queue]);
}

// Where this decision sits in the set the address names, else the queue the
// sidebar counts, else the Decisions list's order (a team or answered one),
// so the page always has a way through and its count is the badge's. A
// decision answered off its set keeps its slot, so next is the one that slid
// into it. Call it once per page, from before the answer, so the slot is
// known when the decision leaves the set.
export function useDecisionStep(ids: readonly (string | undefined)[]): DecisionStep {
  const router = useRouter();
  const params = useSearchParams();
  const named = parseDecisionSet(params?.get(DECISION_SET_PARAM));
  const listOrder = useDecisionListOrder();
  const queueOrder = useQueueOrder();
  const aside = useAside();
  const last = useRef<DecisionSlot | null>(null);
  // Opening a decision is what makes leaving it unsettled a step past it; the page's own ids are never its next.
  markDecisionOpened(ids);
  const { src, set, at, prev, next, slot } = decisionNav({ named, list: listOrder, queue: queueOrder }, ids, last.current, aside);
  last.current = slot;
  const go = (ref: string | null) => {
    if (!ref) return;
    if (ref.startsWith(SESSION_REF)) router.push(`/conversation/${ref.slice(SESSION_REF.length)}`);
    else router.replace(src === "named" ? decisionSetHref(ref, named) : `/decisions/${ref}`);
  };
  return { pos: { at, prev, next }, total: set.length, go, aside };
}

/** Stepped past in this tab (opened and left unsettled), or put off with Later, by short id or row id. */
function useAside(): (ref: string) => boolean {
  const queue = useDecisionQueue();
  const later = useDecisionsLater();
  return useMemo(() => {
    const putOff = new Set<string>();
    for (const q of queue) if (q.decisionId && later.has(q.decisionId)) for (const r of [q.decisionId, q.shortId]) if (r) putOff.add(r.toLowerCase());
    return (ref: string) => wasDecisionOpened(ref) || putOff.has(ref.toLowerCase());
  }, [queue, later]);
}
