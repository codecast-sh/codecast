// Why each change stands where it does and what proves a service's version (deploys.md DP21).
import { describe, expect, test } from "bun:test";
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { ShipPulse, ShipPulseRun, ShipSession } from "@codecast/shared/contracts/shipStatus";
import { parseMergeQueue, type MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import { changeStatus, drivenSteps, evidenceOf, holdWords, kindCounts, onLocalClock, openPrStatus, queueOnLocalClock, serviceProof, stationTimes } from "../status";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const at = (node: string, extra: Record<string, unknown> = {}) => ({ current_node_id: node, node_statuses: [{ node_id: node, status: "running", started_at: NOW - 50 * MIN }], ...extra });
const run = (extra: Record<string, unknown> = {}): ShippingRun => ({
  _id: "r", status: "running", task_id: null, task_short_id: "ct-1", task_title: "A change", workflow_slug: "change", workflow_label: null,
  current_node_id: null, current_node_label: null, node_statuses: [], pr: null, fail_reason: null, gate_node_id: null, gate_prompt: null,
  gate_decision_short_id: null, gate_decision_status: null, spawner_conversation_id: "starter", primary_conversation_id: null, project_path: null,
  user_id: "u", created_at: NOW - 60 * MIN, updated_at: NOW - 5 * MIN, ...extra,
}) as ShippingRun;
const pulse = (row: Partial<ShipPulseRun>, read = NOW): ShipPulse => ({ at: read, runs: [{ run_id: "r", ...row }] });
const life = (x: Partial<ShipSession> = {}): ShipSession => ({ conversation_id: "s", last_active_at: NOW - 2 * MIN, running: true, ...x });
const quiet = (x: Partial<ShipSession> = {}) => life({ last_active_at: NOW - 90 * MIN, ...x });
/** A run one session drives, as Union's change flow has it. */
const driven = (extra: Record<string, unknown> = {}) => run({ track: "direct", current_node_id: "drive__drive", current_node_label: "Drive the landing", node_statuses: [{ node_id: "drive__drive", status: "running", started_at: NOW - 50 * MIN, driven: true }], ...extra });
const kind = (r: ShippingRun, p: ShipPulse | null = null, ask: any = null, queue: MergeQueueRead | null = { state: "none", at: NOW }) => changeStatus(r, { now: NOW, pulse: p, ask, queue });

describe("a run that stopped", () => {
  test("someone's own stop is on hold with their reason; a failure is a failure", () => {
    const held = kind(run({ status: "failed", fail_reason: "Cancelled by user (session jx7abcd): Held until the feed fix lands" }));
    expect(held).toMatchObject({ kind: "held", why: "Held until the feed fix lands", owner: { kind: "session", id: "jx7abcd" }, state: { tone: "muted" }, since: NOW - 5 * MIN });
    expect(kind(run({ status: "failed", fail_reason: "Cancelled by user" })).why).toBe("No reason was recorded");
    expect(kind(run({ status: "failed", fail_reason: "CI red" }))).toMatchObject({ kind: "failed", owner: { kind: "session", id: "starter" }, state: { tone: "red" } });
    expect(kind(run({ status: "failed", fail_reason: "CI red", current_node_id: "ci", current_node_label: "CI" })).state.word).toBe("Failed at CI");
    // A failure whose text only mentions a hold is still a failure.
    expect(kind(run({ status: "failed", fail_reason: "Station failed: on hold, Cancelled by user" })).kind).toBe("failed");
  });
  test("a driver that ended its attempt, and a change it dropped, are neither failures nor holds someone set", () => {
    expect(kind(run({ status: "failed", current_node_id: "drive__stopped", fail_reason: "Stopped: ct-9 is landing this branch" }))).toMatchObject({ kind: "failed", state: { word: "Ended by its driver", tone: "orange" }, why: "ct-9 is landing this branch" });
    expect(kind(run({ status: "failed", current_node_id: "drive__stopped", fail_reason: "Stopped: Not merged" })).why).toBe("No reason was recorded");
    expect(kind(run({ status: "failed", current_node_id: "drive__dropped", fail_reason: "Stopped: Not merged: dropped" }))).toMatchObject({ kind: "held", state: { word: "Dropped" } });
  });
  test("a failed run whose task waits on something is on hold for it, with the clearing event next", () => {
    expect(kind(run({ status: "failed", fail_reason: "x", holds: [{ kind: "task", ref: "ct-9", title: "Feed fix" }] }))).toMatchObject({ kind: "held", why: "Waits for ct-9, Feed fix", next: "Goes on once ct-9 is done", owner: { kind: "task", id: "ct-9" } });
  });
});

describe("a run waiting on a person", () => {
  test("a paused run names who can answer and since when; an answered one that never went on is stalled", () => {
    expect(kind(run({ status: "paused", gate_prompt: "Ship it?", ask: { short_id: "sd-4", asked_at: NOW - 90 * MIN, people: ["Ana"] } }))).toMatchObject({ kind: "person", why: "Ship it?", since: NOW - 90 * MIN, owner: { kind: "decision", id: "sd-4", people: ["Ana"] } });
    expect(kind(run({ status: "paused", gate_decision_status: "answered", updated_at: NOW - MIN })).kind).toBe("moving");
    expect(kind(run({ status: "paused", gate_decision_status: "answered", updated_at: NOW - 40 * MIN })).kind).toBe("stalled");
  });
  test("a card its readers still have has asked nobody", () => {
    const checking = kind(run({ status: "paused", gate_prompt: "Ship it?", ask: { short_id: "sd-4", asked_at: NOW - MIN, people: [], checking: true } }));
    expect(checking).toMatchObject({ kind: "moving", state: { word: "Card being checked" }, owner: { people: [] } });
    expect(checking.why).toContain("nobody has been asked");
  });
  test("a wait its session blocked on a person outranks silence, until that ask is settled", () => {
    const r = run(at("fix", { waiting_on_session: { node_id: "fix", conversation_id: "s", since: NOW - 45 * MIN, blocked: true, note: "Which fee?" } }));
    const p = pulse({ session: quiet({ running: false }) });
    expect(kind(r, p)).toMatchObject({ kind: "person", why: "Which fee?", since: NOW - 45 * MIN });
    expect(kind(r, p, { open: false }).kind).toBe("stalled");
  });
});

describe("a quiet session is judged by what it waits for", () => {
  const rest = (x: Partial<ShipSession>) => kind(driven(), pulse({ session: quiet(x) }));
  test("a session that writes moves; one that could not be read is unknown, never moving", () => {
    expect(kind(driven(), pulse({ session: life() })).kind).toBe("moving");
    expect(kind(driven())).toMatchObject({ kind: "unknown", why: "Its activity could not be read, so whether it moves is not known" });
    expect(kind(driven(), pulse({ session: life() }, NOW - 6 * MIN)).kind).toBe("unknown");
    expect(kind(driven(), pulse({})).kind).toBe("unknown");
  });
  test("a wait that stands is not a stall and names its party", () => {
    const other = { conversation_id: "builder", since: NOW - 80 * MIN, last_active_at: NOW - 60 * MIN, running: true, over: false };
    expect(rest({ wake: { kind: "session", ...other } })).toMatchObject({ kind: "moving", owner: { kind: "session", id: "builder" }, since: NOW - 80 * MIN });
    expect(rest({ wake: { kind: "time", due: NOW + 9 * MIN } }).kind).toBe("moving");
    expect(rest({ wake: { kind: "task", ref: "ct-9", since: NOW - MIN } })).toMatchObject({ kind: "moving", owner: { kind: "task", id: "ct-9" } });
    expect(rest({ wake: { kind: "person", who: "@jason", since: NOW - MIN, card: { short_id: "sd-9", asked_at: NOW - MIN, people: ["Jason"] } } })).toMatchObject({ kind: "person", owner: { id: "sd-9", people: ["Jason"] } });
    expect(rest({ wake: { kind: "other", what: "worker" } }).kind).toBe("moving");
  });
  test("a wait that is over, dead or overdue is a stall with its own cause", () => {
    const other = { conversation_id: "builder", since: NOW - 80 * MIN, last_active_at: NOW - 60 * MIN, running: false, over: false };
    const causes = [
      rest({ wake: { kind: "session", ...other } }), rest({ wake: { kind: "session", ...other, over: true } }), rest({ wake: { kind: "time", due: NOW - 31 * MIN } }), rest({ running: false }),
      kind(driven(), pulse({ machine: { name: "line-2", online: false, last_seen: NOW - 20 * MIN } })),
    ];
    expect(causes.map((c) => c.kind)).toEqual(causes.map(() => "stalled"));
    expect(new Set(causes.map((c) => c.why)).size).toBe(causes.length);
    // Inside the grace a due wake is still on its way.
    expect(rest({ wake: { kind: "time", due: NOW - 4 * MIN } }).kind).toBe("moving");
    // A busy machine runs a wake late: said, and not called a stall until it is half an hour over.
    expect(rest({ wake: { kind: "time", due: NOW - 12 * MIN } })).toMatchObject({ kind: "unknown", since: NOW - 12 * MIN });
  });
  test("a late heartbeat is no stall, nor is one older than what its session wrote", () => {
    const machine = (last_seen: number) => ({ name: "line-2", online: false, last_seen });
    expect(kind(driven(), pulse({ session: life(), machine: machine(NOW - 3 * MIN) })).kind).toBe("moving");
    expect(kind(driven(), pulse({ session: life(), machine: machine(NOW - 30 * MIN) })).kind).toBe("moving");
    expect(kind(driven(), pulse({ session: quiet(), machine: machine(NOW - 30 * MIN) })).kind).toBe("stalled");
  });
  test("a fix sent 113 hours ago to a session that is gone is a stall", () => {
    const r = run(at("fix", { waiting_on_session: { node_id: "fix", conversation_id: "builder", since: NOW - 113 * 60 * MIN } }));
    expect(kind(r, pulse({ session: life({ conversation_id: "builder", running: false, last_active_at: NOW - 100 * 60 * MIN }) }))).toMatchObject({ kind: "stalled", owner: { kind: "session", id: "builder" } });
  });
  test("quiet and running with nothing recorded is unknown", () => {
    expect(rest({}).kind).toBe("unknown");
  });
  test("a run no machine started stalls after ten minutes", () => {
    expect(kind(run({ status: "pending", created_at: NOW - 2 * MIN })).kind).toBe("moving");
    expect(kind(run({ status: "pending", created_at: NOW - 20 * MIN })).kind).toBe("stalled");
  });
});

describe("a session its account's limit stopped", () => {
  const stopped = { kind: "limit", since: NOW - 20 * MIN, resets_at: NOW + 60 * MIN };
  const inLine = driven({ lease_place: { holds: false, since: NOW - 30 * MIN, position: 2 } });
  test("says so, when it lifts, and whether the place was kept", () => {
    expect(kind(driven(), pulse({ session: life({ stopped }) }))).toMatchObject({ kind: "limit", state: { word: "Paused: account limit" }, since: NOW - 20 * MIN });
    expect(kind(driven(), pulse({ session: life({ stopped }) })).next).toStartWith("The limit lifts at");
    expect(kind(driven(), pulse({ session: life({ stopped: { ...stopped, resets_at: null } }) })).next).toContain("no time is recorded");
    expect(kind(inLine, pulse({ session: life({ stopped }), line: { state: "waits", of: 4, asked_at: NOW - 12 * MIN, parked_until: null } })).why).toContain("keeps its place");
    expect(kind(inLine, pulse({ session: life({ stopped }), line: { state: "gone" } })).why).toContain("lost its place");
  });
  test("another error is a stall", () => {
    expect(kind(driven(), pulse({ session: life({ stopped: { ...stopped, kind: "auth" } }) })).kind).toBe("stalled");
  });
});

describe("a landing one session drives", () => {
  const p = pulse({ session: life() });
  const steps = (r: ShippingRun) => drivenSteps(r, kind(r, p));
  test("its stage is the review's verdict, and what nothing recorded says so", () => {
    expect(kind(driven(), p).state.word).toBe("No review verdict yet");
    expect(steps(driven())).toEqual(["unknown", "unknown", "idle"]);
    const approved = driven({ review: { verdict: "approve", at: NOW - 10 * MIN } });
    expect(kind(approved, p)).toMatchObject({ state: { word: "Approved, not in line" }, next: "Joins the merge line once CI passes" });
    expect(steps(approved)).toEqual(["unknown", "done", "idle"]);
    expect(evidenceOf(approved, NOW)).toEqual(["Review approved 10m ago; its commit is not recorded", "CI result not recorded on the run"]);
    expect(kind(driven({ review: { verdict: "changes", at: NOW } }), p).next).toBe("The findings are fixed, then it is reviewed again");
  });
  test("a blocker on its task holds it, and an open decision there waits on the person asked", () => {
    expect(kind(driven({ holds: [{ kind: "task", ref: "ct-9", title: null }] }), p).kind).toBe("held");
    const card = { short_id: "sd-9", asked_at: NOW - MIN, people: ["Samvit"] };
    expect(kind(driven({ holds: [{ kind: "decision", decision: "sd-9", since: NOW - MIN, note: null, card }] }), p)).toMatchObject({ kind: "person", owner: { people: ["Samvit"] } });
    expect(kind(driven({ holds: [{ kind: "decision", decision: "sd-9", since: NOW - MIN, note: null, card: { ...card, people: [], checking: true } }] }), p).kind).toBe("moving");
  });
});

describe("the merge line", () => {
  const place = { holds: false, since: NOW - 30 * MIN, position: 3 };
  const r = run(at("land__merge", { lease_place: place }));
  test("a waiter shows its place and what is ahead, with the length only when it was read", () => {
    expect(kind(r)).toMatchObject({ kind: "line", state: { word: "3rd in line" }, next: "Waits for a turn; 2 are ahead, and one push can carry several", since: place.since });
    expect(kind(r, pulse({ line: { state: "waits", of: 7, asked_at: NOW, parked_until: null } })).state.word).toBe("3rd of 7 in line");
  });
  test("parked keeps its place, silent and dropped are stalled, holding is landing", () => {
    expect(kind(r, pulse({ line: { state: "waits", of: 7, asked_at: NOW - 60 * MIN, parked_until: NOW + 10 * MIN } })).kind).toBe("moving");
    expect(kind(r, pulse({ line: { state: "waits", of: 7, asked_at: NOW - 60 * MIN, parked_until: null } })).kind).toBe("stalled");
    expect(kind(r, pulse({ line: { state: "gone" } })).kind).toBe("stalled");
    // Its session still writes, so it is at work on landing again; one that went quiet or stopped running is not.
    expect(kind(r, pulse({ session: life(), line: { state: "gone" } }))).toMatchObject({ kind: "moving", state: { word: "Out of the merge line" } });
    expect(kind(r, pulse({ session: quiet(), line: { state: "gone" } })).kind).toBe("stalled");
    expect(kind(r, pulse({ session: life({ running: false }), line: { state: "gone" } })).kind).toBe("stalled");
    const holds = run(at("land__merge", { lease_place: { holds: true, since: NOW - MIN } }));
    expect(kind(holds, pulse({ line: { state: "holds", progress_at: NOW } })).state.word).toBe("Landing now");
    expect(kind(holds, pulse({ line: { state: "gone" } })).kind).toBe("stalled");
    // Taken after the reading was made: the reading says nothing of it.
    expect(kind(holds, pulse({ line: { state: "gone" } }, NOW - 2 * MIN)).state.word).toBe("Landing now");
  });
  test("a place left on the row after its station ended counts for nothing", () => {
    expect(kind(run({ current_node_id: "land__fix", node_statuses: [{ node_id: "land__merge", status: "completed" }, { node_id: "land__fix", status: "completed" }], lease_place: place })).kind).not.toBe("line");
  });
});

test("a blocker holds a run that waits for its session, never one still being checked", () => {
  const holds = [{ kind: "time", at: NOW + 600 * MIN, since: NOW - MIN, note: "After the freeze" }];
  expect(kind(run(at("fix", { holds, waiting_on_session: { node_id: "fix", conversation_id: "s", since: NOW - MIN } })))).toMatchObject({ kind: "held", why: "After the freeze" });
  expect(kind(run(at("ci", { holds })), pulse({ machine: { name: "m", online: true, last_seen: NOW } })).kind).toBe("moving");
  expect(holdWords({ kind: "time", at: NOW - MIN, since: 0, note: null }, NOW).next).toStartWith("Was due");
});

test("a row from a backend without the new fields still reads", () => {
  expect(kind(run(at("review")))).toMatchObject({ kind: "unknown", since: NOW - 50 * MIN });
  expect(kind(run({ status: "paused", gate_prompt: "Ship it?" })).kind).toBe("person");
});

test("open pull requests: draft on hold, red failed, CI running moves, green waits on someone; counts add up", () => {
  const pr = (extra: object) => openPrStatus({ repository: "o/r", number: 1, title: "x", state: "open", author_github_username: "ana", ...extra } as any, null).kind;
  const all = [pr({ draft: true }), pr({ checks_state: "failure" }), pr({ checks_state: "pending" }), pr({ checks_state: "success" })];
  expect(all).toEqual(["held", "failed", "moving", "person"]);
  expect(kindCounts(all.map((k) => ({ kind: k })))).toEqual({ stalled: 0, failed: 1, person: 1, limit: 0, unknown: 0, moving: 1, line: 0, held: 1, reading: 0 });
});

test("stations: in order, timed only from both ends, a segment's own node left out", () => {
  const times = stationTimes(run({ current_node_id: "land__merge", node_statuses: [
    { node_id: "start", status: "completed" }, { node_id: "land", status: "running", started_at: NOW - 20 * MIN },
    { node_id: "land__merge", status: "running", started_at: NOW - 10 * MIN, label: "Merge" },
    { node_id: "review", status: "completed", started_at: NOW - 40 * MIN, completed_at: NOW - 25 * MIN }, { node_id: "check", status: "completed", started_at: NOW - 60 * MIN },
  ] }), NOW);
  expect(times.map((s) => [s.label, s.ms])).toEqual([["check", null], ["review", 15 * MIN], ["Merge", 10 * MIN]]);
});

test("a reading's times move onto the local clock", () => {
  const p = onLocalClock({ at: 1000, runs: [{ run_id: "r", session: { conversation_id: null, last_active_at: 400, running: true, wake: { kind: "time", due: 700 } }, line: { state: "waits", of: 2, asked_at: 900, parked_until: null } }] }, 6000);
  expect(p).toMatchObject({ at: 6000, runs: [{ session: { last_active_at: 5400, wake: { due: 5700 } }, line: { asked_at: 5900, parked_until: null } }] });
});

describe("what proves a service's version", () => {
  const A = "aaaaaaaaaa", B = "bbbbbbbbbb";
  const reader = { kind: "json", url: "https://x.test/health", path: "sha" } as any;
  const live = { sha: A, live_at: NOW - 60 * MIN, created_at: NOW - 70 * MIN } as any;
  const proof = (last_read: any, n: any = { live, open: null }, live_reader: any = reader) => serviceProof({ last_read, live_reader }, n, NOW).state;
  test("the service's own recent answer confirms or differs; anything else says so", () => {
    expect(proof({ sha: A.slice(0, 7), at: NOW - MIN })).toBe("confirmed");
    expect(proof({ sha: B, at: NOW - MIN })).toBe("differs");
    expect(proof({ sha: B, at: NOW - 80 * MIN })).toBe("unread");
    expect(proof({ sha: A, at: NOW - 30 * MIN })).toBe("unread");
    expect(proof({ sha: A, at: NOW - MIN, error: "timeout" })).toBe("unread");
    expect(proof(null)).toBe("unread");
    expect(proof(null, { live, open: null }, null)).toBe("recorded");
    expect(proof(null, { live: null, open: null }, null)).toBe("unknown");
  });
});

describe("the repository's own merge queue", () => {
  const entry = (task: string, extra: Record<string, unknown> = {}) => ({ task, branch: `b-${task}`, sha: `${task}-sha`, run: `run-${task}`, state: "waiting", place: 2, since: NOW - 40 * MIN, ready_at: NOW - 40 * MIN, state_at: NOW - 40 * MIN, spent: { waiting: 0, testing: 0, held: 0 }, ...extra });
  const text = (x: Record<string, unknown> = {}) => JSON.stringify({ v: 1, nonce: "n", worker: { id: "w", until: NOW + 3 * MIN }, entries: [entry("ct-9", { place: 1, since: NOW - 50 * MIN }), entry("ct-1")], groups: [], landed: [], log: [], ...x });
  const read = (x: Record<string, unknown> = {}): MergeQueueRead => ({ state: "read", queue: parseMergeQueue(text(x), NOW) });
  const on = (q: MergeQueueRead | null, p: ShipPulse | null = null, extra: Record<string, unknown> = {}) => changeStatus(driven(extra), { now: NOW, pulse: p, queue: q });
  const dead = pulse({ session: quiet({ running: false }) });

  test("a place and its ready time come from the queue and outlive the session, its limit and its run", () => {
    expect(on(read(), dead)).toMatchObject({ kind: "line", place: 2, state: { word: "2nd of 2 in line" }, since: NOW - 40 * MIN, owner: null });
    expect(on(read(), pulse({ session: life({ stopped: { kind: "limit", since: NOW - MIN, resets_at: null } }) })).kind).toBe("line");
    // The entry another run of the task wrote is its place too.
    expect(on(read(), null, { status: "failed", fail_reason: "its driver went away" })).toMatchObject({ kind: "line", place: 2, since: NOW - 40 * MIN });
    expect(on(read(), null, { status: "failed", fail_reason: "Cancelled by user: hold it" })).toMatchObject({ kind: "held", next: "It is still in the merge queue and can land until it is taken out" });
    expect(evidenceOf(driven(), NOW, read())[0]).toEndWith(": 40m waiting");
  });

  test("an approved change in the queue has its checks and review behind it", () => {
    expect(drivenSteps(driven(), on(read()))).toEqual(["done", "done", "waiting"]);
    expect(evidenceOf(driven(), NOW, read())).toHaveLength(1);
  });

  test("a group in CI says only what the queue recorded", () => {
    const group = (verdicts: unknown) => read({ entries: [entry("ct-1", { state: "testing", state_at: NOW - 12 * MIN, spent: { waiting: 28 * MIN, testing: 0, held: 0 } })], groups: [{ base: "m", since: NOW - 12 * MIN, stack: [{ sha: "ct-9-sha", commit: "a" }, { sha: "ct-1-sha", commit: "b" }], verdicts }] });
    expect(on(group({}))).toMatchObject({ kind: "line", state: { word: "In CI to land" }, why: "Group 1 of 1. No result is recorded yet.", since: NOW - 12 * MIN });
    expect(evidenceOf(driven(), NOW, group({}))[0]).toEndWith(": 28m waiting, 12m in CI");
    expect(on(group({ 2: { green: true } })).state.word).toBe("CI passed, landing next");
    expect(on(group({ 2: { green: false } })).state.word).toBe("CI failed on its group");
    // One that judged part of the stack is not the group's.
    expect(on(group({ 1: { green: true } })).state.word).toBe("In CI to land");
  });

  test("a held entry leaves the line, blocks nobody and is judged by its session", () => {
    const held = read({ entries: [entry("ct-1", { state: "held", place: undefined, state_at: NOW - 9 * MIN, hold: { kind: "red", why: "typecheck failed", at: NOW - 9 * MIN } }), entry("ct-9", { place: 1 })] });
    expect(on(held, pulse({ session: life() }))).toMatchObject({ kind: "moving", state: { word: "CI failed on it" }, why: "typecheck failed", since: NOW - 9 * MIN });
    expect(on(held, dead)).toMatchObject({ kind: "stalled" });
    expect(on(held, dead).why).toContain("typecheck failed");
    expect(on(held).kind).toBe("unknown");
    expect(changeStatus(driven({ task_short_id: "ct-9" }), { now: NOW, queue: held }).state.word).toBe("1st of 1 in line");
  });

  test("a queue nobody works is stalled; one with no claim just now is not", () => {
    expect(on(read({ worker: { id: "w", until: NOW - 20 * MIN } })).kind).toBe("stalled");
    expect(on(read({ worker: undefined })).kind).toBe("line");
  });

  test("a first read still on its way is neither an answer nor a failure, and one that failed is no longer on its way", () => {
    const say = (o: Partial<Parameters<typeof changeStatus>[1]>, extra: Record<string, unknown> = {}) => changeStatus(driven(extra), { now: NOW, queue: null, pulse: null, ...o });
    const both = { pulse: true, queue: true };
    const old = queueOnLocalClock(read(), NOW - 6 * MIN);
    for (const s of [say({ asking: both }), say({ asking: both, queue: old, pulse: { ...dead, at: NOW - 9 * MIN } }), say({ asking: { pulse: true }, queue: { state: "none", at: NOW } }), say({ asking: { queue: true }, pulse: dead }), say({ asking: both }, { review: { verdict: "approve", at: NOW - MIN } })]) {
      expect(s).toMatchObject({ kind: "reading", state: { tone: "muted" } });
      expect(s.why).toStartWith("Reading its ");
      expect(`${s.state.word} ${s.next}`).not.toMatch(/Can't tell|Stalled|not in line|restarts|resumes/);
    }
    // What is known already, and a reading recent enough to speak of now, say so while the next is asked for.
    expect(say({ asking: both, queue: read() })).toMatchObject({ kind: "line", approved: true });
    expect(say({ asking: both, queue: { state: "none", at: NOW - 4 * MIN }, pulse: dead }).kind).toBe("stalled");
    expect(say({ asking: both }, { waiting_on_session: { conversation_id: "s", blocked: true, since: NOW - MIN, note: "Which one?" } }).kind).toBe("person");
    expect(changeStatus(run({ status: "failed", fail_reason: "x" }), { now: NOW, queue: null, asking: both }).kind).toBe("failed");
    expect(say({ asking: {} })).toMatchObject({ kind: "unknown" });
    expect(say({ asking: {} }).why).toContain("could not be read");
  });

  test("a repository codecast has no access to hides no stall, and says what it could not check", () => {
    const none = { state: "no_access", at: NOW, why: "Codecast has no GitHub access to this repository" } as const;
    expect(on(none, dead)).toMatchObject({ kind: "stalled", state: { word: "Stalled" } });
    expect(on(none, dead).why).toContain("no access to this repository on GitHub");
    expect(on(none, pulse({ session: life() })).why ?? "").not.toContain("could not be read");
  });

  test("a queue that could not be read, was not read yet or was read too long ago is never no place", () => {
    const old = queueOnLocalClock(read(), NOW - 6 * MIN);
    for (const q of [null, old, { state: "unread", at: NOW, why: "GitHub answered 500" } as const]) {
      expect(on(q, dead)).toMatchObject({ kind: "unknown", state: { word: "Can't tell" } });
      const approved = on(q, pulse({ session: life() }), { review: { verdict: "approve", at: NOW - MIN } });
      expect(approved.state.word).toBe("Approved");
      expect(approved.why).toContain("could not be read");
    }
    expect(on({ state: "none", at: NOW }, dead).kind).toBe("stalled");
  });

  test("what landed says so while its run finishes; an earlier landing of the task does not count", () => {
    const landed = (t: number) => read({ entries: [], landed: [{ task: "ct-1", branch: "b", sha: "s", as: "abcdef0123", at: t }] });
    expect(on(landed(NOW - MIN), dead)).toMatchObject({ kind: "moving", state: { word: "Landed on main", tone: "green" }, why: "Main holds it as abcdef0" });
    expect(on(landed(NOW - 90 * MIN), dead).kind).toBe("stalled");
  });

  test("a person's answer still comes first, and a record it does not know is refused whole", () => {
    expect(on(read(), null, { waiting_on_session: { conversation_id: "s", blocked: true, since: NOW - MIN, note: "Which one?" } }).kind).toBe("person");
    expect(() => parseMergeQueue(text({ v: 2 }), NOW)).toThrow("version 2");
    expect(() => parseMergeQueue("not json", NOW)).toThrow("not readable");
    expect(() => parseMergeQueue(text({ entries: [{ task: "ct-1" }] }), NOW)).toThrow("incomplete");
    // Its number is the queue's own, never worked out here; without one the record is not trusted.
    expect(on(read({ entries: [entry("ct-1", { place: 7, why: "its review could not be read" })] }))).toMatchObject({ place: 7, why: "its review could not be read" });
    expect(() => parseMergeQueue(text({ entries: [entry("ct-1", { place: undefined })] }), NOW)).toThrow("incomplete");
    expect(on(read({ entries: [entry("ct-1", { state: "held", hold: { kind: "unapproved", why: "A review asked for changes", at: NOW } })] }), pulse({ session: life() })).state.word).toBe("No longer approved to land");
  });
});
