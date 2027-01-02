// What a selection of decisions can have done to it at once, through the
// palette: assign them, take the assignment back, pass them with a note,
// escalate them, answer them with an option they all offer, dismiss them. Every verb writes through
// the store's own decision actions, one row at a time, so each paints at once
// and rides the same dispatch a single row's press does.

import { approvesPersonsAct } from "@codecast/shared/contracts/commandRun";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";
import { useInboxStore, type SessionDecisionItem } from "../../store/inboxStore";
import { isOpen, type DecisionOwner } from "./decisionRows";

type Rows = ReadonlyArray<SessionDecisionItem>;

/**
 * The open rows a bulk verb may act on. A priority card is its person's alone
 * and is acted on only through the card (THE RULE on isPriorityCard): no
 * selection assigns, passes, escalates, answers or dismisses it.
 */
const handable = (rows: Rows) => rows.filter((d) => isOpen(d) && !isPriorityCard(d));

/** The rows a selection may answer with an option: a plan review's card is answered on the plan's page (Approve there names the round and takes the notes), so a pick never reaches it. */
const answerable = (rows: Rows) => handable(rows).filter((d) => !d.plan_review);

export function assignDecisions(rows: Rows, to: DecisionOwner): number {
  const { passDecision } = useInboxStore.getState();
  const targets = handable(rows);
  for (const d of targets) passDecision(d._id, to);
  return targets.length;
}

export function unassignDecisions(rows: Rows): number {
  const { unassignDecision } = useInboxStore.getState();
  const targets = handable(rows).filter((d) => !!d.passed_to);
  for (const d of targets) unassignDecision(d._id);
  return targets.length;
}

/**
 * The answers every selected open decision offers by the same label, each a
 * plain pick (an Ask first approval confirms with a passkey one at a time, on
 * its own card, so it is left out), in the first decision's order.
 */
export function sharedAnswers(rows: Rows): string[] {
  const targets = answerable(rows);
  if (targets.length === 0 || targets.some((d) => d.kind && d.kind !== "single")) return [];
  const pickable = (d: SessionDecisionItem) => new Set(d.options.filter((_, i) => !approvesPersonsAct(d, i)).map((o) => o.label));
  const [first, ...rest] = targets.map(pickable);
  return targets[0].options.map((o) => o.label).filter((l) => first.has(l) && rest.every((s) => s.has(l)));
}

export function answerDecisions(rows: Rows, label: string): number {
  const { answerDecision } = useInboxStore.getState();
  let n = 0;
  for (const d of answerable(rows)) {
    const index = d.options.findIndex((o) => o.label === label);
    if (index < 0 || approvesPersonsAct(d, index)) continue;
    void answerDecision(d._id, { index });
    n++;
  }
  return n;
}

export function dismissDecisions(rows: Rows): number {
  const { answerDecision } = useInboxStore.getState();
  const targets = handable(rows);
  for (const d of targets) void answerDecision(d._id, { dismiss: true });
  return targets.length;
}

/** Pass with a note: each moves to the new owner's queue, the note with it. */
export function passDecisions(rows: Rows, to: DecisionOwner, note: string): number {
  const { passDecision } = useInboxStore.getState();
  const targets = handable(rows);
  for (const d of targets) passDecision(d._id, to, note);
  return targets.length;
}

/** Escalate with a note: each goes up to its owner's manager, else the workspace's admins (store escalateDecision). */
export function escalateDecisions(rows: Rows, note: string): number {
  const { escalateDecision } = useInboxStore.getState();
  const targets = handable(rows);
  for (const d of targets) escalateDecision(d._id, note);
  return targets.length;
}
