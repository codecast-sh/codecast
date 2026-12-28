// What a Needs You row is asking the person to do. The rail groups by this,
// the keyboard walks that order, and the card's second line uses the same
// word. A row with none of these is a turn that ended without an ask.

import { isHostedAgentType } from "@codecast/shared/contracts";
import { awaitingOkIds } from "./decisionQueue";
import { undeliveredLine, type WaitRow } from "./machineWait";

export const NEEDS_YOU_KINDS = ["decision", "question", "access", "step", "blocked", "fix", "replied"] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];

export const NEEDS_YOU_KIND_LABEL: Record<NeedsYouKind, string> = {
  decision: "Decision",
  question: "Question",
  access: "Access",
  step: "Your step",
  blocked: "Blocked",
  fix: "Fix",
  replied: "Replied",
};

const RANK: Record<NeedsYouKind, number> = {
  decision: 0,
  question: 1,
  access: 2,
  step: 3,
  blocked: 4,
  fix: 5,
  replied: 6,
};

export function needsYouKindRank(kind: NeedsYouKind): number {
  return RANK[kind];
}

export type NeedsYouFacts = {
  agent_status?: string | null;
  awaiting_input?: boolean | null;
  settle_ask?: { need?: string | null; text?: string | null } | null;
  user_rest?: string | null;
  thread_state_status?: string | null;
  session_error?: string | null;
  pending_api_error?: boolean | null;
  is_unresponsive?: boolean | null;
};

export type NeedsYouLive = {
  /** A hosted turn is waiting on the person's OK. */
  asksOk?: boolean;
  /** A pending decision is open on this session. */
  asking?: boolean;
  /** A message has waited past delivery and the machine is not serving it. */
  undelivered?: boolean;
};

/** The act this Needs You row is. First match wins, in the card's order. */
export function needsYouKind(row: NeedsYouFacts, live: NeedsYouLive = {}): NeedsYouKind {
  if (live.asksOk || row.agent_status === "permission_blocked" || row.awaiting_input) return "question";
  if (live.asking) return "decision";
  if (live.undelivered || row.pending_api_error || row.session_error || row.agent_status === "stopped" || row.is_unresponsive) return "fix";
  if (row.user_rest === "needs_input") return "replied";
  const ask = row.settle_ask;
  const need = ask?.need;
  if (need === "decision") return "decision";
  // An ask with text and no need is still a question. Need is optional on the settle.
  if (need === "answer" || (!need && !!ask?.text?.trim())) return "question";
  if (need === "access") return "access";
  if (need === "step") return "step";
  if (row.thread_state_status === "blocked") return "blocked";
  return "replied";
}

/** The same facts the card passes, so a group and a keypress land on one kind. */
export function needsYouLiveOf(
  row: NeedsYouFacts & { _id?: string; agent_type?: string | null },
  now: number,
  decisions?: Parameters<typeof awaitingOkIds>[0],
): NeedsYouLive {
  const pending = !!row._id && awaitingOkIds(decisions).has(row._id);
  const hosted = isHostedAgentType(row.agent_type);
  return {
    undelivered: now > 0 && !!undeliveredLine(row as WaitRow, now),
    asksOk: hosted && pending,
    asking: !hosted && pending,
  };
}

/** Priority and Created keep the order the person chose. Every other sort groups by the act. */
export function needsYouGroupsByKind(sort: string | null | undefined): boolean {
  return sort !== "priority" && sort !== "created";
}

/** Kind order, stable within a kind. Shared by the rail and the keyboard walk. */
export function orderNeedsYouRows<T extends NeedsYouFacts>(rows: readonly T[], liveOf: (row: T) => NeedsYouLive = () => ({})): T[] {
  return rows
    .map((row, i) => ({ row, i, kind: needsYouKind(row, liveOf(row)) }))
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.i - b.i)
    .map((item) => item.row);
}
