// A role's earlier standing sessions, read from the org log. Each seat change
// (a provision, a fresh restart, a session picked in Settings) is an "adopt"
// row whose `before.standing_session` is the seat that stepped down and whose
// `after.standing_session` or `effects.seat` is the one that took over. The
// role row itself keeps only the last predecessor, so the log is the record.

type SeatRef = { conversation_id?: string | null } | null | undefined;
type LogRow = { kind: string; created_at: number; before?: { standing_session?: SeatRef }; after?: { standing_session?: SeatRef }; effects?: { seat?: SeatRef; restarted_fresh?: { previous?: SeatRef } } };

export type PastSeat = { conversation_id: string; seated_at?: number; left_at?: number };

/** The seats before `currentId`, newest first, with when each took over and
 *  stepped down. Rows may come in any order. */
export function pastSeatsFromLog(rows: LogRow[], currentId: string, fallbackPrevious?: string | null): PastSeat[] {
  const seats = new Map<string, PastSeat>();
  const seat = (id: string) => seats.get(id) ?? seats.set(id, { conversation_id: id }).get(id)!;
  for (const row of [...rows].sort((a, b) => a.created_at - b.created_at)) {
    if (row.kind !== "adopt") continue;
    const left = row.before?.standing_session?.conversation_id ?? row.effects?.restarted_fresh?.previous?.conversation_id;
    const took = row.after?.standing_session?.conversation_id ?? row.effects?.seat?.conversation_id;
    if (left && left !== took) seat(String(left)).left_at = row.created_at;
    if (took) { const s = seat(String(took)); s.seated_at ??= row.created_at; delete s.left_at; }
  }
  if (fallbackPrevious && !seats.has(String(fallbackPrevious))) seat(String(fallbackPrevious));
  seats.delete(currentId);
  return [...seats.values()].sort((a, b) => (b.left_at ?? b.seated_at ?? 0) - (a.left_at ?? a.seated_at ?? 0));
}
