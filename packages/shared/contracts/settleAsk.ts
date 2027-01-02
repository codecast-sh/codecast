// What a session that needs a person needs from them. The settle classifier
// writes it (convex idleSummary) beside a needs_input verdict; the inbox card,
// the status panel, the phone and `cast sessions` all name it with the same word.

export const SETTLE_NEEDS = ["decision", "answer", "access", "step"] as const;
export type SettleNeed = (typeof SETTLE_NEEDS)[number];

/** `text` tells the person what to do, in one sentence. `stalled`: the
 *  classifier said the agent stopped with its own work left, so the text only
 *  says how to resume it. An ask with neither field may be a real question. */
export type SettleAsk = { need?: SettleNeed; stalled?: boolean; text: string };

/** Said on the card before the ask. */
export const SETTLE_NEED_WORD: Record<SettleNeed, string> = {
  decision: "Decision",
  answer: "Question",
  access: "Access",
  step: "Your step",
};

/** The ask a row ships: only the one its current verdict made. */
export function currentSettleAsk(row: { settle_verdict?: string | null; settle_ask?: SettleAsk | null }, verdictCurrent: boolean): SettleAsk | null {
  return verdictCurrent && row.settle_verdict === "needs_input" ? (row.settle_ask ?? null) : null;
}

export function parseSettleNeed(raw: string | null | undefined): SettleNeed | null {
  const word = (raw ?? "").trim().toLowerCase().replace(/[.\s]+$/, "");
  return (SETTLE_NEEDS as readonly string[]).includes(word) ? (word as SettleNeed) : null;
}
