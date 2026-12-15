// A stand-in until pathModel.fixture.ts (Union's real snapshot) lands. Numbers from the Dec 15 screenshots and CLI.
import type { PathModel, RunRef, Station } from "./pathModel";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 15, 20, 0);
const run = (n: number, title: string, kind: RunRef["item"]["kind"], waitingOn: RunRef["waitingOn"], hoursAgo: number): RunRef => ({
  run: `wr-${n}`, session: `jx7${n}`, item: { id: kind === "request" ? `cr-${n}` : `ct-${n}`, kind, title }, since: NOW - hoursAgo * H, waitingOn,
});
const st = (s: Omit<Station, "runs"> & { runs?: RunRef[] }): Station => ({ runs: [], ...s });

export const STUB: PathModel = {
  team: "Union",
  asOf: NOW,
  entrances: [
    { id: "fixes", title: "Fixes", from: "found in signals", flow: "onefix", source: { name: "Signals", today: 530, sources: 33, silent: 9 }, path: [{ accumulator: "bar" }, { accumulator: "start" }, { station: "fx-triage" }, { accumulator: "queue" }, { station: "fx-build" }, { station: "fx-card" }] },
    { id: "requests", title: "Change requests", from: "asked by people", flow: "batch", path: [{ accumulator: "batch" }, { station: "cr-collect" }, { station: "cr-reach" }, { station: "cr-write" }] },
    { id: "changes", title: "Engineers' changes", from: "made in sessions", flow: "change", path: [{ station: "ch-session" }] },
    { id: "reverts", title: "Reverts", from: "asked by a person", flow: "revert", path: [{ station: "rv-check" }] },
  ],
  stations: {
    "fx-triage": st({ id: "fx-triage", name: "Triage", stage: "asked", flow: "onefix", steps: ["bind", "triage", "harm"], now: 2, onPerson: 0, stalled: 0, lastRanAt: NOW - 0.2 * H }),
    "fx-build": st({ id: "fx-build", name: "Build", stage: "building", flow: "onefix", steps: ["build", "critique", "editor"], now: 6, onPerson: 1, stalled: 2, lastRanAt: NOW - 0.1 * H, runs: [
      run(110556, "Old grades rank members' peers top", "fix", { kind: "working" }, 3),
      run(107454, "A dated promise to write to the member came due and no run fired", "fix", { kind: "person", who: "Ashot", what: "editor's read" }, 30),
    ] }),
    "fx-card": st({ id: "fx-card", name: "Decision card", stage: "shipping", flow: "onefix", steps: ["card_shown", "decide"], now: 14, onPerson: 14, stalled: 5, lastRanAt: NOW - 1 * H, runs: [
      run(63335, "Agent promised a human-delivered document by a date no one had committed to", "fix", { kind: "person", who: "Samvit", card: "dc-1", what: "ship or drop" }, 52),
      run(73311, "A booked, confirmed call went unattended", "fix", { kind: "person", who: "Jason", card: "dc-2", what: "ship or drop" }, 26),
    ] }),
    "cr-collect": st({ id: "cr-collect", name: "Collect", stage: "asked", flow: "batch", steps: ["collect", "policy"], now: 0, onPerson: 0, stalled: 0, lastRanAt: null }),
    "cr-reach": st({ id: "cr-reach", name: "Where it reaches", stage: "tested", flow: "batch", steps: ["reach"], now: 0, onPerson: 0, stalled: 0, lastRanAt: null }),
    "cr-write": st({ id: "cr-write", name: "Write", stage: "building", flow: "batch", steps: ["write"], now: 0, onPerson: 0, stalled: 0, lastRanAt: null }),
    "ch-session": st({ id: "ch-session", name: "Session", stage: "building", flow: "change", steps: ["session"], now: 51, onPerson: 30, stalled: 13, lastRanAt: NOW - 0.05 * H }),
    "rv-check": st({ id: "rv-check", name: "Check revert", stage: "shipping", flow: "revert", steps: ["check"], now: 0, onPerson: 0, stalled: 0, lastRanAt: NOW - 9 * 24 * H }),
    "fx-signals": st({ id: "fx-signals", name: "Signals", stage: "asked", flow: "agentwatch", steps: ["sources"], now: 0, onPerson: 0, stalled: 0, lastRanAt: NOW - 0.02 * H }),
    prompt: st({ id: "prompt", name: "Prompt review", stage: "tested", flow: "prompt", steps: ["review"], now: 3, onPerson: 1, stalled: 0, lastRanAt: NOW - 1 * H }),
    land: st({ id: "land", name: "Land", stage: "shipping", flow: "land", steps: ["push", "ci", "merge"], now: 9, onPerson: 2, stalled: 1, lastRanAt: NOW - 0.3 * H }),
    "rel-ci": st({ id: "rel-ci", name: "CI on main", stage: "shipping", flow: "release", steps: ["ci"], now: 1, onPerson: 0, stalled: 0, lastRanAt: NOW - 0.5 * H }),
    "rel-gate": st({ id: "rel-gate", name: "Gate", stage: "shipping", flow: "release", steps: ["gate"], now: 0, onPerson: 0, stalled: 0, lastRanAt: NOW - 0.5 * H }),
    "rel-roll": st({ id: "rel-roll", name: "Roll out", stage: "shipping", flow: "release", steps: ["rollout"], now: 1, onPerson: 0, stalled: 0, lastRanAt: NOW - 0.4 * H }),
  },
  accumulators: {
    bar: { id: "bar", name: "Below the bar", holds: "signals", count: 140, rule: "Score 60+ or 3 findings", lastReleasedAt: NOW - 2 * H, items: [] , dormant: "Clustering stopped Oct 21" },
    start: { id: "start", name: "Waiting to start", holds: "fixes", count: 16, capacity: 48, rule: "A slot frees", lastReleasedAt: NOW - 0.5 * H, items: [] },
    queue: { id: "queue", name: "Build queue", holds: "fixes", count: 8, capacity: 8, rule: "4 build at once", lastReleasedAt: NOW - 1.5 * H, items: [] },
    batch: { id: "batch", name: "Sent since last batch", holds: "requests", count: 21, rule: "Cutoff Monday 8:00", next: "Mon Dec 21", lastReleasedAt: null, dormant: "Not running yet", items: [] },
    main: { id: "main", name: "On main, not live", holds: "commits", count: 4, rule: "CI on main is green", lastReleasedAt: NOW - 0.6 * H, items: [] },
  },
  join: { before: ["prompt"], land: "land", main: "main", release: ["rel-ci", "rel-gate", "rel-roll"] },
  targets: [{ name: "production", state: "going", liveSha: "a1b2c3d", liveAt: NOW - 0.6 * H, note: "4 commits wait for CI on main" }],
  library: [],
  yields: [],
  people: [],
  traces: [],
};
