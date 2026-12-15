// The path model: everything the Flows page draws, for one team, as one value.
// ct-111980 makes it true (which flow version runs, real counts, last-ran,
// stale copies); ct-111981 draws it. The design fixture
// (pathModel.fixture.ts) is a snapshot of Union's real data in this shape.

/** The words a request's stages use on every surface (Union's change-request stages). */
export type Stage = "asked" | "tested" | "building" | "shipping" | "live";
export const STAGES: Stage[] = ["asked", "tested", "building", "shipping", "live"];

/** What a waiting run waits on. A person is named; a slot or a rule is the machine. */
export type WaitingOn =
  | { kind: "person"; who: string; card?: string; what: string }
  | { kind: "slot"; what: string }
  | { kind: "rule"; what: string }
  | { kind: "working" };

export type ItemKind = "request" | "fix" | "change" | "revert";

/** The thing a person follows: a change request, a fix's task, an engineer's change. */
export interface ItemRef {
  id: string; // cr-391, ct-110556, a session's change
  kind: ItemKind;
  title: string;
  by?: string; // who asked or who made it
}

/** One run, at one station, right now. Opens its session. */
export interface RunRef {
  run: string;
  session?: string;
  item: ItemRef;
  since: number; // when it reached this station
  waitingOn: WaitingOn;
}

/** A group of a flow's steps, drawn as one box on the map. */
/** What a weekly batch did with one request: rewrote the prompt, found it already covered, built code, or rolled it to next week. */
export type BatchOutcome = "edited" | "covered" | "built" | "rolled";

export interface Station {
  id: string;
  name: string;
  stage: Stage;
  flow: string; // the flow slug whose steps these are
  steps: string[]; // the flow's node ids this box stands for
  now: number; // runs here now
  onPerson: number; // of them, waiting on a person
  stalled: number; // of them, not moved in 24h
  lastRanAt: number | null;
  runs: RunRef[];
  /** A batch run: the items it carries ("18 requests"), each with what the batch did with it so far. */
  carries?: { count: number; noun: string; items?: Array<{ item: ItemRef; outcome?: BatchOutcome }> };
}

/** A place work piles up until a rule lets it go: a batch or a queue. */
export interface Accumulator {
  id: string;
  name: string;
  holds: "signals" | "requests" | "fixes" | "commits";
  count: number;
  capacity?: number; // a queue's limit
  rule: string; // what lets work out, in a few words
  detail?: string; // the rule in full, for the drawer
  next?: string; // when it next lets work out
  lastReleasedAt: number | null;
  dormant?: string; // why nothing moves, when nothing has for a while
  items: Array<{ item: ItemRef; since: number; note?: string }>;
}

/** One way work enters, and the path it takes to Land. */
export interface Entrance {
  id: "fixes" | "requests" | "changes" | "reverts";
  title: string;
  from: string; // where the work comes from, as a phrase ("found in signals")
  flow: string; // the flow it runs
  source?: { name: string; today: number; sources: number; silent: number }; // where its work is found, when something finds it
  path: Array<{ accumulator: string } | { station: string }>;
}

export interface Target {
  name: string;
  state: "live" | "going" | "waiting" | "failed";
  liveSha: string;
  liveAt: number;
  note: string; // why what waits is not live, in full
  waiting?: number; // commits on main not on this target yet
  reason?: "running" | "press" | "paused" | "failed" | "behind" | "rolled_back"; // ct-100368's reasons, one word each
}

/** Every flow and segment the team has: none hidden. */
export interface LibraryEntry {
  slug: string;
  name: string;
  kind: "flow" | "segment";
  status: "live" | "used" | "idle" | "retiring";
  runsFrom: "checkout" | "library";
  stale?: string; // the copy runs differ from what the checkout holds
  lastRanAt: number | null;
  runs30d: number;
  uses: string[]; // segments it composes
  usedBy: string[];
  steps: number;
}

/** 30 days of one flow. */
export interface FlowYield {
  flow: string;
  started: number;
  merged: number;
  live: number;
  lost: Array<{ reason: string; count: number }>;
  hoursByStage: Partial<Record<Stage, number>>; // median hours spent in each stage
  dollars: number;
  slots?: { used: number; cap: number };
  queueDaily: number[]; // depth at the end of each of the last 30 days
  mergedDaily: number[];
}

export interface PersonWait {
  who: string;
  cards: Array<{ id: string; title: string; flow: string; station: string; since: number }>;
}

/** One item's journey, oldest first, then where it is now. */
export interface Trace {
  item: ItemRef;
  entrance: Entrance["id"];
  events: Array<{ at: number; stage: Stage; station: string; note: string; session?: string }>;
  now: { station: string | null; stage: Stage | "closed"; waitingOn: WaitingOn | null; why: string };
  change?: { commit?: string; files?: number; proof?: string }; // what it changes: the merge commit, files touched, the proof page a Prove/judge step published
}

export interface PathModel {
  team: string;
  asOf: number;
  entrances: Entrance[];
  stations: Record<string, Station>;
  accumulators: Record<string, Accumulator>;
  join: { before: string[]; land: string; mergeLine?: string; main: string; release: string[] }; // station / accumulator ids shared by every path; `before` runs ahead of Land for the changes it covers
  targets: Target[];
  library: LibraryEntry[];
  yields: FlowYield[];
  people: PersonWait[];
  traces: Trace[];
}
