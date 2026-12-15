// Design-only states the snapshot doesn't hold, applied with ?state=: a running weekly batch.
import type { PathModel } from "../../../lib/line/pathModel";

export function withState(m: PathModel, state: string | null): PathModel {
  if (state !== "batch") return m;
  const H = 3_600_000;
  const write = Object.values(m.stations).find((s) => s.flow === "batch" && /write/i.test(s.name));
  const intake = Object.values(m.accumulators).find((a) => a.holds === "requests");
  if (!write || !intake) return m;
  // Only the stations before Write have run this week; the ones after it stay as they were.
  const lane = m.entrances.find((e) => e.flow === "batch");
  const order = (lane?.path ?? []).map((p) => ("station" in p ? p.station : p.accumulator));
  const before = new Set(order.slice(0, order.indexOf(write.id)));
  return {
    ...m,
    stations: {
      ...m.stations,
      ...Object.fromEntries(Object.values(m.stations).filter((s) => before.has(s.id)).map((s) => [s.id, { ...s, lastRanAt: m.asOf - 2 * H }])),
      [write.id]: { ...write, now: 1, lastRanAt: m.asOf - 0.3 * H, carries: { count: intake.count, noun: "requests", items: intake.items.map((i, n) => ({ item: i.item, outcome: (["edited", "edited", "covered", "built", "rolled", undefined, undefined, "edited"] as const)[n % 8] })) }, runs: [{ run: "wr-batch-51", session: "jx7batch", item: { id: "ct-batch-51", kind: "request", title: `Weekly batch, Dec 21: ${intake.count} requests` }, since: m.asOf - 1.5 * H, waitingOn: { kind: "working" } }] },
    },
    accumulators: { ...m.accumulators, [intake.id]: { ...intake, count: 0, dormant: undefined, next: "Mon Dec 28", lastReleasedAt: m.asOf - 2 * H, items: [] } },
  };
}
