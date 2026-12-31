"use client";

import { useMemo, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { decisionNav, decisionQueueHref, decisionScope, decisionSetHref, useDecisionListOrder, type DecisionScope, type DecisionSlot } from "../lib/decisions/decisionSet";
import { withView } from "../lib/decisions/decisionRows";
import { useAddressedDecisionView } from "./useDecisionView";
import { useDecisionQueue } from "./useDecisionQueue";

export type DecisionStep = { scope: DecisionScope; pos: { at: number; prev: string | null; next: string | null }; total: number; go: (ref: string | null) => void };

const SESSION_REF = "s:";

/** The queue the sidebar counts, in its own order: a decision by its id, a session parked on a terminal question as
 *  `s:<conversation>`, which opens that session (a terminal prompt is answered there). */
function useQueueOrder(): string[] {
  const queue = useDecisionQueue();
  return useMemo(() => queue.map((q) => (q.decisionId ? q.shortId ?? q.decisionId : `${SESSION_REF}${q.conversationId}`)), [queue]);
}

// Where this decision sits in what its address holds (lib/decisions/decisionSet):
// the set it names, or the Decisions list beside it (so next is the row under it
// there), else the queue the sidebar counts. A decision opened alone has nothing
// to step to: null. A decision answered off its set keeps its slot, so next is
// the one that slid into it. Call it once per page, from before the answer, so
// the slot is known when the decision leaves the set.
export function useDecisionStep(ids: readonly (string | undefined)[]): DecisionStep | null {
  const router = useRouter();
  const scope = decisionScope(useSearchParams());
  const view = useAddressedDecisionView();
  const listOrder = useDecisionListOrder();
  const queueOrder = useQueueOrder();
  const last = useRef<DecisionSlot | null>(null);
  if (scope.kind === "one") return null;
  const named = scope.kind === "set" ? scope.set : [];
  const { set, at, prev, next, slot } = decisionNav({ named, list: listOrder, queue: queueOrder }, ids, last.current);
  last.current = slot;
  const go = (ref: string | null) => {
    if (!ref) return;
    if (ref.startsWith(SESSION_REF)) router.push(`/conversation/${ref.slice(SESSION_REF.length)}`);
    else router.replace(scope.kind === "set" ? decisionSetHref(ref, named) : withView(decisionQueueHref(ref), view));
  };
  return { scope, pos: { at, prev, next }, total: set.length, go };
}
