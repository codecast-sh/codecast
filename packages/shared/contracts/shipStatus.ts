// What the Deploys page needs beside a Ship run's stations to say why it waits, on whom, and what happens next
// (docs/architecture/deploys.md DP21). The facts a run's row holds ride workflow_runs.shippingRuns. Signs of life (a
// session's last activity, a machine's heartbeat, a waiter's last ask) change every few seconds, so they come from
// shipStatus.shipPulse, which the page asks once a minute and never subscribes to.

/** What a task was made to wait for on purpose (docs/architecture/task-graph.md TG2), still open. */
export type ShipHold =
  | { kind: "task"; ref: string; title: string | null }
  | { kind: "pr"; repository: string; number: number; checks: boolean; since: number; note: string | null }
  | { kind: "decision"; decision: string; since: number; note: string | null; card: ShipAsk | null }
  | { kind: "time"; at: number; since: number; note: string | null };

/** An open decision: when it was written, and who can answer it. `checking`: its readers still have it, so it has reached
 *  nobody and `people` is empty. */
export type ShipAsk = { short_id: string; asked_at: number; people: string[]; checking?: boolean };

/** The latest verdict a review left on the run's task since the run began. Codecast records no commit with it. */
export type ShipReview = { verdict: "approve" | "changes" | "reject"; at: number };

/** What will wake a session at rest, as codecast's own records have it (conversations.waiting_on, its triggers, its
 *  parked_wake_kind). `due` is a set time; a wait with none ends when the thing it names happens. */
export type ShipWake =
  | { kind: "time"; due: number }
  | { kind: "session"; conversation_id: string | null; since: number; last_active_at: number; running: boolean; over: boolean }
  | { kind: "person"; who: string; since: number; card: ShipAsk | null }
  | { kind: "task" | "pr"; ref: string; since: number }
  /** A wake with no name to show: its blocker, a run or worker it started, or a trigger on an event. */
  | { kind: "other"; what: "blocker" | "run" | "worker" | "event" };

/** The session a run waits on: the one at its station, or the one a fix was sent to. */
export type ShipSession = {
  /** Only for a viewer who may read it. */
  conversation_id: string | null;
  last_active_at: number;
  /** Its process answered within the liveness window. */
  running: boolean;
  /** An error that stopped it: "limit" is its account's usage limit, `resets_at` when that says it lifts. */
  stopped?: { kind: string; since: number; resets_at: number | null };
  wake?: ShipWake;
  /** What it last said of itself, and when: a claim, shown as one. Only for a viewer who may read it. */
  note?: { text: string; at: number };
};

/** One running or waiting run's signs of life, as of the answer's `at`. An absent part was not known, never "fine". */
export type ShipPulseRun = {
  run_id: string;
  session?: ShipSession;
  machine?: { name: string; online: boolean; last_seen: number };
  /** Its entry in the repository's merge line, whose position its row carries (lease_place). `asked_at`: when it last
   *  asked for its turn; `parked_until`: it gave a turn back to fix something and keeps its place until then; `of`: how
   *  many stand in the line, whoever holds the turn included. "gone": its row still names a place the line dropped. */
  line?:
    | { state: "holds"; progress_at: number | null }
    | { state: "waits"; of: number; asked_at: number; parked_until: number | null }
    | { state: "gone" };
};

export type ShipPulse = { at: number; runs: ShipPulseRun[] };

/** How a person's (or a session's) stop reads in a run's fail_reason: codecast writes it itself (workflow_runs.cancelRun). */
const CANCELLED = /^Cancelled by user(?: \(session ([a-z0-9]+)\))?(?:: ([\s\S]*))?$/;

/** The stop someone made on purpose, from the reason codecast recorded; null when the run failed on its own. */
export function cancelOf(reason: string | null | undefined): { session: string | null; why: string | null } | null {
  const m = CANCELLED.exec((reason ?? "").trim());
  return m ? { session: m[1] ?? null, why: m[2]?.trim() || null } : null;
}
