// The Deploys page's Track view as data (deploys.md DP23): where each change on its way stands left to right (Check,
// Review, Fix, Merge line), and whether it is stuck, moves or is parked. Read from the same steps and status the list
// draws, so the two views never disagree. Pure: no store, no React.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import { trackFor, type StepState } from "./board";
import { wayWords } from "./commits";
import type { ChangeKind, ChangeStatus } from "./status";

export const STATIONS = ["check", "review", "fix", "land"] as const;
export type Station = (typeof STATIONS)[number];
export type Lane = "stuck" | "moving" | "parked" | "unknown";

const LANE: Record<ChangeKind, Lane> = { stalled: "stuck", failed: "stuck", person: "stuck", limit: "stuck", unknown: "unknown", moving: "moving", line: "moving", reading: "moving", held: "parked" };
export const laneOf = (status: Pick<ChangeStatus, "kind">): Lane => LANE[status.kind];

const OF_STEP: Record<string, Station> = { PR: "check", CI: "check", "Local CI": "check", Check: "check", Review: "review", Merge: "land", Land: "land" };
/** A station where a session answers what the check or the review found. */
const FIXES = /(^|_)(fix|revise|changes|rejected)(_|$)/;

/** The station a change is at; `both` while its check and its review run side by side. `marks`: its steps as drawn. */
export function stationOfChange(run: Pick<ShippingRun, "pr" | "node_statuses" | "current_node_id" | "track" | "waiting_on_session">, status: Pick<ChangeStatus, "kind" | "state">, marks: ReadonlyArray<StepState>): Station | "both" {
  if (status.kind === "line") return "land";
  const leaf = run.current_node_id?.split("__").pop() ?? "";
  const words = trackFor(run).map((s) => OF_STEP[s.word] ?? "check");
  const active = words.filter((_, i) => marks[i] === "active");
  if (active.includes("land") || /^(fix|direct)_conflict$/.test(leaf)) return "land";
  if (wayWords(run, status).back || FIXES.test(leaf)) return "fix";
  if (active.includes("check") && active.includes("review")) return "both";
  if (active.length) return active[0];
  const at = marks.findIndex((s) => s === "failed" || s === "waiting");
  if (at >= 0) return words[at];
  const next = marks.findIndex((s) => s !== "done");
  return next >= 0 ? words[next] : "land";
}

/** Changes under the session that has them, the session with most first; one with no session stands alone. */
export function bySession<T>(items: ReadonlyArray<T>, sessionOf: (x: T) => string | null): { session: string | null; items: T[] }[] {
  const out = new Map<string, T[]>();
  items.forEach((x, i) => { const k = sessionOf(x) ?? `#${i}`; out.set(k, [...(out.get(k) ?? []), x]); });
  return [...out].map(([k, v]) => ({ session: k.startsWith("#") ? null : k, items: v })).sort((a, b) => b.items.length - a.items.length);
}
