// Re-explain on a decision card: a reader asks for the card's explanation in
// other words and sees the rewrite in its place, marked as rewritten for them,
// with the asker's words one tap away (Original). The card itself never
// changes: each reader's rewrite is their own, and a viewer's feed carries only
// theirs on the card's row (`reexplain`).
// convex/decisionReexplain.ts does the rewrite; web and phone draw the same
// buttons from this list.

export const REEXPLAIN_STYLES = ["again", "simpler", "example", "if_no"] as const;
export type ReexplainStyle = (typeof REEXPLAIN_STYLES)[number];

export const REEXPLAIN_LABELS: Record<ReexplainStyle, string> = {
  again: "Re-explain",
  simpler: "Simpler",
  example: "Give me an example",
  if_no: "What happens if I say no?",
};

export const isReexplainStyle = (s: unknown): s is ReexplainStyle => typeof s === "string" && (REEXPLAIN_STYLES as readonly string[]).includes(s);

/** The viewer's own rewrite request on a card, as their feed carries it. */
export interface ReexplainState {
  client_id: string;
  style: string;
  /** `cleared`: the asker changed the card since, so the rewrite is gone (the request is answered all the same). */
  status: "pending" | "done" | "failed" | "cleared";
  at: number;
  text?: string;
  error?: string;
}

/** A rewrite that has not settled by then is given up (the scheduled expire marks it failed). */
export const REEXPLAIN_EXPIRE_MS = 90_000;

/**
 * `reexplain_req` is this window's last request and `reexplain_off` the
 * request whose rewrite it put away (Original); both are window-only marks,
 * never sent.
 */
type ReexplainRow = { reexplain?: ReexplainState | null; reexplain_req?: string | null; reexplain_off?: string | null };

/**
 * Whether the card is waiting on the viewer's rewrite: this window asked and
 * the server has not settled that request yet, or the server says one is running.
 */
export function reexplainPending(row: ReexplainRow | null | undefined): boolean {
  const mine = row?.reexplain ?? null;
  if (mine?.status === "pending") return true;
  if (!row?.reexplain_req) return false;
  return mine?.client_id !== row.reexplain_req;
}

const SETTLED_RANK: Record<ReexplainState["status"], number> = { pending: 0, done: 1, failed: 1, cleared: 2 };

/**
 * The newer of two copies of the viewer's request: a card can be held both as
 * a list row and as an opened detail, fed by different queries, and the one a
 * page draws from may be a row whose feed is not mounted there. A later request
 * wins; for the same one, the further along wins, and `cleared` (the asker
 * changed the card, or the reader went back to the original) is the last word.
 * The server never retires a request as nothing, so a missing copy only means
 * the copy predates every request.
 */
export function freshestReexplain(a: ReexplainState | null | undefined, b: ReexplainState | null | undefined): ReexplainState | null {
  if (!a || !b) return a ?? b ?? null;
  if (a.client_id !== b.client_id) return a.at >= b.at ? a : b;
  return SETTLED_RANK[b.status] > SETTLED_RANK[a.status] ? b : a;
}

/** The viewer's rewrite to show in place of the asker's words, unless they went back to the original. */
export function reexplainText(row: ReexplainRow | null | undefined): string | null {
  const mine = row?.reexplain ?? null;
  if (!mine || mine.status !== "done" || !mine.text || mine.client_id === row?.reexplain_off) return null;
  return mine.text;
}

/** A rewrite still marked running past its expiry: the scheduled expire is late (the server's queue lags), so the reader is not kept waiting on it. */
export function reexplainOverdue(row: ReexplainRow | null | undefined, now: number): boolean {
  const mine = row?.reexplain ?? null;
  return mine?.status === "pending" && now - mine.at > REEXPLAIN_EXPIRE_MS;
}

/** The failure to show for this window's last request, if it failed. */
export function reexplainFailure(row: ReexplainRow | null | undefined): string | null {
  const mine = row?.reexplain ?? null;
  if (!mine || mine.status !== "failed" || !row?.reexplain_req || mine.client_id !== row.reexplain_req) return null;
  return mine.error ?? "Could not rewrite the explanation";
}
