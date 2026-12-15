// Re-explain on a decision card: a reader asks for the card's explanation in
// other words and sees the rewrite in its place, marked as rewritten for them,
// with the asker's words one tap away (Original). The card itself never
// changes: each reader's rewrite is their own entry in the row's `reexplains`.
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

/** One reader's rewrite request on a card, as the server keeps it. */
export interface ReexplainEntry {
  user_id: string;
  client_id: string;
  style: string;
  status: "pending" | "done" | "failed";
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
type ReexplainRow = { reexplains?: ReexplainEntry[] | null; reexplain_req?: string | null; reexplain_off?: string | null };

/** The viewer's own entry on the card, if they asked. */
export function viewerReexplain(row: ReexplainRow | null | undefined, viewerId: string | null | undefined): ReexplainEntry | null {
  if (!row || !viewerId) return null;
  return row.reexplains?.find((e) => e.user_id === viewerId) ?? null;
}

/**
 * Whether the card is waiting on the viewer's rewrite: this window asked and
 * the server has not settled that request yet, or the server says one of the
 * viewer's is running.
 */
export function reexplainPending(row: ReexplainRow | null | undefined, viewerId: string | null | undefined): boolean {
  const mine = viewerReexplain(row, viewerId);
  if (mine?.status === "pending") return true;
  if (!row?.reexplain_req) return false;
  return mine?.client_id !== row.reexplain_req;
}

/** The viewer's rewrite to show in place of the asker's words, unless they went back to the original. */
export function reexplainText(row: ReexplainRow | null | undefined, viewerId: string | null | undefined): string | null {
  const mine = viewerReexplain(row, viewerId);
  if (!mine || mine.status !== "done" || !mine.text || mine.client_id === row?.reexplain_off) return null;
  return mine.text;
}

/** The failure to show for this window's last request, if it failed. */
export function reexplainFailure(row: ReexplainRow | null | undefined, viewerId: string | null | undefined): string | null {
  const mine = viewerReexplain(row, viewerId);
  if (!mine || mine.status !== "failed" || !row?.reexplain_req || mine.client_id !== row.reexplain_req) return null;
  return mine.error ?? "Could not rewrite the explanation";
}
