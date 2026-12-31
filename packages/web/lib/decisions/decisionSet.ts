import { useSyncExternalStore } from "react";

// What a decision's address holds, and so what its page shows and flips through:
//   /decisions/sd-1                 that decision alone
//   /decisions/sd-1?set=sd-1,sd-2   those decisions, listed beside it, and no others
//   /decisions/sd-1?in=queue        the Decisions page: its list beside it, and ‹ › down
//                                   the list (which publishes its order here while it is
//                                   drawn), else down the viewer's queue
// A reference, a notification or a shared link names a decision, so the bare address is
// the decision alone; only the Decisions list and the inbox's queue open the third.

export const DECISION_SET_PARAM = "set";
export const DECISION_IN_PARAM = "in";

export type DecisionScope = { kind: "one" } | { kind: "set"; set: readonly string[] } | { kind: "queue" };

export function decisionScope(params: { get: (key: string) => string | null } | null | undefined): DecisionScope {
  const set = parseDecisionSet(params?.get(DECISION_SET_PARAM));
  if (set.length > 1) return { kind: "set", set };
  return params?.get(DECISION_IN_PARAM) === "queue" ? { kind: "queue" } : { kind: "one" };
}

/** A decision opened as part of the viewer's queue or the Decisions list. */
export function decisionQueueHref(ref: string): string {
  return `/decisions/${ref}?${DECISION_IN_PARAM}=queue`;
}

let listOrder: readonly string[] = [];
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const read = () => listOrder;

export function publishDecisionOrder(refs: readonly string[]): void {
  if (refs.length === listOrder.length && refs.every((r, i) => r === listOrder[i])) return;
  listOrder = refs;
  for (const l of listeners) l();
}

export function useDecisionListOrder(): readonly string[] {
  return useSyncExternalStore(subscribe, read, read);
}

export function parseDecisionSet(param: string | null | undefined): string[] {
  if (!param) return [];
  return [...new Set(param.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

export function decisionSetHref(ref: string, set: readonly string[]): string {
  return set.length > 1 ? `/decisions/${ref}?${DECISION_SET_PARAM}=${set.join(",")}` : `/decisions/${ref}`;
}

/** Where a decision sits in a set, matched by short id or row id; null when it is not in it. */
export function setPosition(set: readonly string[], ids: readonly (string | undefined)[]): { at: number; prev: string | null; next: string | null } | null {
  const keys = ids.filter((x): x is string => !!x).map((x) => x.toLowerCase());
  const at = set.findIndex((r) => keys.includes(r.toLowerCase()));
  if (at < 0) return null;
  return { at, prev: at > 0 ? set[at - 1] : null, next: at < set.length - 1 ? set[at + 1] : null };
}

/** The next decision of a set still open, after this one and then from the top; null when the rest are settled. */
export function nextOpenInSet(set: readonly string[], ids: readonly (string | undefined)[], isOpen: (ref: string) => boolean): string | null {
  const at = setPosition(set, ids)?.at ?? -1;
  return [...set.slice(at + 1), ...set.slice(0, Math.max(at, 0))].find(isOpen) ?? null;
}

type ScopedNeed = { counted: boolean; kind: string; decisionRef: string | null; decisionId?: string | null };

/** The Line's old Decisions address (`view=foryou`) on the Decisions page. A decision it names opens; a line's or a
 *  flow's count (`needs`, already narrowed to that line or flow) opens exactly the decisions it counted, as a set to
 *  flip through; with nothing narrowed, the flows' decisions. */
export function flowDecisionsHref(sel: { who?: string | null; need?: string | null; decision?: string | null }, scoped: ReadonlyArray<ScopedNeed> | null = null): string {
  const open = [sel.need, sel.decision].find((r) => r && /^sd-\d+$/i.test(r));
  if (open) return `/decisions/${open.toLowerCase()}`;
  if (scoped) {
    const refs = [...new Set(scoped.filter((n) => n.counted && n.kind === "decision").map((n) => n.decisionRef ?? n.decisionId).filter((r): r is string => !!r))];
    if (refs.length) return decisionSetHref(refs[0], refs);
  }
  return `/decisions?${sel.who === "me" ? "" : "tab=team&"}source=flows`;
}

export type DecisionSetSource = "named" | "queue" | "list";
export type DecisionSlot = { key: string; at: number; src: DecisionSetSource };

/** Which set a decision page flips through, and where in it: the named set, else the Decisions list beside the page
 *  when it holds the decision (the rows the person is looking at, in their order), else the viewer's queue (the
 *  sidebar's count) when that does, else the queue; a decision that left its set (answered) keeps the slot it had. */
export function decisionNav(
  sets: Record<DecisionSetSource, readonly string[]>,
  ids: readonly (string | undefined)[],
  last: DecisionSlot | null,
): { src: DecisionSetSource; set: readonly string[]; at: number; prev: string | null; next: string | null; slot: DecisionSlot | null } {
  const key = ids.filter(Boolean).join("|");
  const kept = last?.key === key ? last : null;
  const src: DecisionSetSource = sets.named.length > 1 ? "named"
    : setPosition(sets.list, ids) ? "list"
    : setPosition(sets.queue, ids) ? "queue"
    : kept?.src ?? "queue";
  const set = sets[src];
  const pos = setPosition(set, ids);
  if (pos) return { src, set, ...pos, slot: { key, at: pos.at, src } };
  const at = kept ? Math.min(kept.at, set.length) : 0;
  return { src, set, at: -1, prev: at > 0 ? set[at - 1] : null, next: at < set.length ? set[at] : null, slot: kept };
}
