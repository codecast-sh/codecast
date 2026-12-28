// What a Needs You row is asking the person to do. The rail groups by this,
// and the card's second line uses the same order, so the word and the group
// agree. A row with none of these is a turn that ended without an ask.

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
  settle_ask?: { need?: string | null } | null;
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
  const need = row.settle_ask?.need;
  if (need === "decision") return "decision";
  if (need === "answer") return "question";
  if (need === "access") return "access";
  if (need === "step") return "step";
  if (row.thread_state_status === "blocked") return "blocked";
  return "replied";
}
