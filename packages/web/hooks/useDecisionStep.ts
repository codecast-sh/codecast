"use client";

import { useMemo, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { DECISION_SET_PARAM, decisionNav, decisionSetHref, parseDecisionSet, setPosition, useDecisionListOrder, type DecisionSlot } from "../lib/decisions/decisionSet";
import { useDecisionQueue } from "./useDecisionQueue";

export type DecisionStep = { pos: { at: number; prev: string | null; next: string | null }; total: number; go: (ref: string | null) => void };

const SESSION_REF = "s:";

/** The queue the sidebar counts, in its own order: a decision by its id, a session parked on a terminal question as
 *  `s:<conversation>`, which opens that session (a terminal prompt is answered there). */
function useQueueOrder(enabled: boolean): string[] {
  const queue = useDecisionQueue(enabled);
  return useMemo(() => queue.map((q) => (q.decisionId ? q.shortId ?? q.decisionId : `${SESSION_REF}${q.conversationId}`)), [queue]);
}

// Where this decision sits in the set the address names, else the Decisions
// list beside it (so next is the row under it there), else the queue the
// sidebar counts, so the page always has a way through. A
// decision answered off its set keeps its slot, so next is the one that slid
// into it. Call it once per page, from before the answer, so the slot is
// known when the decision leaves the set.
export function useDecisionStep(ids: readonly (string | undefined)[]): DecisionStep {
  const router = useRouter();
  const params = useSearchParams();
  const named = parseDecisionSet(params?.get(DECISION_SET_PARAM));
  const listOrder = useDecisionListOrder();
  const last = useRef<DecisionSlot | null>(null);
  // The queue is read only when no named set or list places the decision: on the Decisions page the list beside it
  // does, so a session or decision changing elsewhere never re-renders the open page.
  const placed = named.length > 1 || !!setPosition(listOrder, ids) || (last.current?.src === "list" && last.current.key === ids.filter(Boolean).join("|"));
  const queueOrder = useQueueOrder(!placed);
  const { src, set, at, prev, next, slot } = decisionNav({ named, list: listOrder, queue: queueOrder }, ids, last.current);
  last.current = slot;
  const go = (ref: string | null) => {
    if (!ref) return;
    if (ref.startsWith(SESSION_REF)) router.push(`/conversation/${ref.slice(SESSION_REF.length)}`);
    else router.replace(src === "named" ? decisionSetHref(ref, named) : `/decisions/${ref}`);
  };
  return { pos: { at, prev, next }, total: set.length, go };
}
