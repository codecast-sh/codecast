// The label for one earlier standing session of a role: the days it held the
// seat and how long its transcript is. Web and the phone both draw it.
const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function roleSeatDates(seat: { started_at: number; left_at: number | null }): string {
  return `${day(seat.started_at)}${seat.left_at ? ` – ${day(seat.left_at)}` : ""}`;
}

export function roleSeatSize(seat: { message_count: number | null }): string | null {
  return seat.message_count != null ? `${seat.message_count.toLocaleString()} msgs` : null;
}
