// Re-explain on a decision card: a reader asks for the card's explanation in
// other words, and the card's context is rewritten in place. The question and
// the options never change; the asker's own words stay on the row
// (`context_original_md`) one tap away. convex/decisionReexplain.ts does the
// rewrite; web and phone draw the same buttons from this list.

export const REEXPLAIN_STYLES = ["again", "simpler", "example", "if_no"] as const;
export type ReexplainStyle = (typeof REEXPLAIN_STYLES)[number];

export const REEXPLAIN_LABELS: Record<ReexplainStyle, string> = {
  again: "Re-explain",
  simpler: "Simpler",
  example: "Give me an example",
  if_no: "What happens if I say no?",
};

export const isReexplainStyle = (s: unknown): s is ReexplainStyle => typeof s === "string" && (REEXPLAIN_STYLES as readonly string[]).includes(s);

/** The row's last re-explain request, as the server keeps it. */
export interface ReexplainState {
  client_id: string;
  style: ReexplainStyle;
  status: "pending" | "done" | "failed";
  at: number;
  error?: string;
}

/** A rewrite that has not settled by then is given up (the scheduled expire marks it failed). */
export const REEXPLAIN_EXPIRE_MS = 90_000;

type ReexplainRow = { reexplain?: ReexplainState | null; reexplain_req?: string | null };

/**
 * Whether the card is waiting on a rewrite: this window asked (`reexplain_req`,
 * a local mark) and the server has not settled that request yet, or the server
 * says one is running.
 */
export function reexplainPending(row: ReexplainRow | null | undefined): boolean {
  if (!row) return false;
  const server = row.reexplain ?? null;
  if (server?.status === "pending") return true;
  if (!row.reexplain_req) return false;
  return server?.client_id !== row.reexplain_req;
}

/** The failure to show for this window's last request, if it failed. */
export function reexplainFailure(row: ReexplainRow | null | undefined): string | null {
  const server = row?.reexplain ?? null;
  if (!server || server.status !== "failed" || !row?.reexplain_req || server.client_id !== row.reexplain_req) return null;
  return server.error ?? "Could not rewrite the explanation";
}
