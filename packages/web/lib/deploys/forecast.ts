// How long until a change is live, from how long changes like it took (deploys.md DP22). A change that is landing is
// timed against past landings, any other against whole trips from Ship to main, each time counting only the trips that
// lasted longer than this one already has. Then the deploy itself, from its target's own past deploys. Every figure is
// a span between the quarter that went faster and the quarter that went slower; too few to compare gives no figure.
// Pure: no store, no React.
import { isLandingStation, landingSince, type ShippingRun, type ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import type { ChangeStatus } from "./status";
import type { TeamDeployRow } from "./targets";

/** From now, in ms: a quarter of like changes were faster than `low`, half than `mid`, a quarter slower than `high`. */
export type Span = { low: number; mid: number; high: number };

/** Trips compared: the newest ones, since the flow itself changes from week to week. */
const TRIPS = 40;
const DEPLOYS = 12;
/** Fewer than this many to compare is not a pattern. */
const ENOUGH = 5;

const at = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

/** What is left of a trip that has lasted `spent`, from the trips that lasted longer. */
export function left(trips: ReadonlyArray<number>, spent: number): Span | null {
  const rest = trips.filter((t) => t > spent).map((t) => t - spent).sort((a, b) => a - b);
  return rest.length < ENOUGH ? null : { low: at(rest, 0.25), mid: at(rest, 0.5), high: at(rest, 0.75) };
}

export const plus = (a: Span, b: Span): Span => ({ low: a.low + b.low, mid: a.mid + b.mid, high: a.high + b.high });

export type Trips = { main: number[]; landing: number[] };

/** The newest merged runs' trips: Ship to main, and landing to main. */
export function tripsOf(shippers: ReadonlyArray<Pick<ShippingShipper, "created_at" | "merged_at" | "landing_at">>): Trips {
  const done = shippers.filter((s) => s.merged_at != null && s.merged_at > s.created_at).sort((a, b) => b.merged_at! - a.merged_at!).slice(0, TRIPS);
  return { main: done.map((s) => s.merged_at! - s.created_at), landing: done.flatMap((s) => (s.landing_at != null && s.landing_at < s.merged_at! ? [s.merged_at! - s.landing_at] : [])) };
}

/** How long a target's newest deploys took to go live. */
export function deployTimes(deploys: ReadonlyArray<Pick<TeamDeployRow, "status" | "action" | "created_at" | "live_at">>): number[] {
  return deploys.filter((d) => d.status === "live" && d.action === "deploy" && d.live_at != null && d.live_at - d.created_at >= 5_000)
    .sort((a, b) => b.live_at! - a.live_at!).slice(0, DEPLOYS).map((d) => d.live_at! - d.created_at);
}

/** When a change on its way reaches main. Only one that moves by itself has a time: anything held waits for its answer. */
export function toMain(run: Pick<ShippingRun, "status" | "created_at" | "current_node_id" | "node_statuses">, status: Pick<ChangeStatus, "kind">, trips: Trips, now: number): (Span & { landing: boolean }) | null {
  if (run.status !== "running" || (status.kind !== "moving" && status.kind !== "line" && status.kind !== "reading")) return null;
  const began = isLandingStation(run.current_node_id) ? landingSince(run.node_statuses) : null;
  const span = began != null ? left(trips.landing, now - began) : left(trips.main, now - run.created_at);
  return span && { ...span, landing: began != null };
}

const step = (min: number) => (min <= 10 ? 1 : min <= 60 ? 5 : 15);
/** A span's end as people say it: "8m", "45m", "1h 45m". */
export function aboutTime(ms: number): string {
  const raw = Math.max(1, ms / 60_000), to = step(raw), m = Math.max(1, Math.round(raw / to) * to);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

/** "8m" when both ends say the same, else "25m to 1h 45m". */
export function spanWords(s: Span): string {
  const a = aboutTime(s.low), b = aboutTime(s.high);
  return a === b ? a : `${a} to ${b}`;
}

export const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
/** A time still ahead, to the nearest five minutes. */
export const soon = (at: number) => clock(Math.ceil(at / 300_000) * 300_000);
