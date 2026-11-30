// A card's subagents: the rows the web rail draws before the rest fold into an
// overflow line (components/inbox/SessionCardParts), and the rows folded to
// one entry per state, for that overflow line and the phone inbox's line. The rows,
// their states and the filter come from the store (subagentRowsOf), so every
// mode on every surface agrees on a subagent's state.
// The phone bundle reaches this file: relative imports only, no DOM or React.
import type { InboxSession, SubagentRow } from "../store/inboxStore";
import type { SessionStatus } from "./sessionStatus";

export type SubagentStateGroup = { status: SessionStatus; count: number; newest: InboxSession };

/** Rows (subagentRowsOf order) folded to one entry per state, in the same
 *  order: how many, and the newest, which a line's count opens. */
export function subagentStateGroups(rows: readonly SubagentRow[]): SubagentStateGroup[] {
  const groups: SubagentStateGroup[] = [];
  for (const r of rows) {
    const g = groups.find((x) => x.status === r.status);
    if (g) g.count++;
    else groups.push({ status: r.status, count: 1, newest: r.session });
  }
  return groups;
}

/** Rows a card draws before the rest fold into one overflow line. */
export const SUBAGENT_ROW_CAP = 5;

/** The rows a card draws and the ones its overflow line counts. Up to one
 *  past the cap draws them all, since the overflow line would take that row
 *  anyway. The open subagent is always drawn, in the last drawn slot when the
 *  cap would have folded it away. */
export function capSubagentRows(rows: readonly SubagentRow[], activeSessionId: string | null | undefined): { shown: readonly SubagentRow[]; rest: readonly SubagentRow[] } {
  if (rows.length <= SUBAGENT_ROW_CAP + 1) return { shown: rows, rest: [] };
  const at = rows.findIndex((r) => String(r.session._id) === activeSessionId);
  if (at < SUBAGENT_ROW_CAP) return { shown: rows.slice(0, SUBAGENT_ROW_CAP), rest: rows.slice(SUBAGENT_ROW_CAP) };
  return { shown: [...rows.slice(0, SUBAGENT_ROW_CAP - 1), rows[at]], rest: rows.filter((_, i) => i >= SUBAGENT_ROW_CAP - 1 && i !== at) };
}

/** The rail row that draws a session: its card, or its short row under its
 *  parent's card. The rows keep their own attribute rather than a card's
 *  data-session-id, which the rail's card styling keys on (app/globals.css). */
export function railRowSelector(id: string): string {
  return `[data-session-id="${id}"], [data-sv-subagent-row="${id}"]`;
}
