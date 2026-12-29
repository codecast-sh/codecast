import { describe, expect, it } from "bun:test";
import { STATUS_TRUST_TTL_MS } from "@codecast/shared/contracts";
import {
  classifySession,
  type InboxSession,
} from "../inboxStore";
import { orderSections, placeSections } from "./placeTestHarness";

// The settled sections split by WHO ACTS NEXT: a blocked settle is Needs You,
// a delivered one is Done, one parked on a machine wake is Dormant. These pin
// the client mirror of classifyWorkState's restState arm (the shared module):
// the same sources, the same precedence, so the web inbox and `cast sessions`
// file the same session under the same word.
// A live clock: the chokepoint runs the trust-TTL staleness net against
// Date.now(), so a fixed past timestamp would file every row as stale/settled.
const NOW = Date.now();
// A settled row as the server ships it (ct-47609): a minute of quiet, the
// last turn the agent's, and — when a status is present — the status change
// stamped past the idle grace. The replica re-derives is_idle from these facts
// at its own clock, exactly as the server does at its epoch, so a fixture that
// claimed is_idle on a row updated milliseconds ago would be a row the server
// itself could never produce.
const BASE = NOW - 60_000;
const mk = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `s-${id}`,
  updated_at: BASE,
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  last_role_is_user: false,
  ...(extra.agent_status ? { agent_status_updated_at: BASE } : {}),
  title: id,
  ...extra,
});
const ids = (xs: InboxSession[]) => xs.map((x) => x._id);
const cat = (sessions: Record<string, InboxSession>) => placeSections(sessions, new Set());

// The rest verdict is the shared classifyWorkState restState arm, read through
// classifySession (the adapter): the same sources, the same precedence, so the
// web inbox and `cast sessions` file the same session under the same word.
const sessionRestState = (s: InboxSession) => classifySession(s).rest;

describe("the rest verdict (classifySession.rest over the shared classifier)", () => {
  it("declared verdicts: agent_status dormant / done, and the inferred waiting", () => {
    expect(sessionRestState(mk("a", { agent_status: "dormant" }))).toBe("dormant");
    expect(sessionRestState(mk("a", { agent_status: "waiting" }))).toBe("dormant");
    expect(sessionRestState(mk("a", { agent_status: "done" }))).toBe("done");
    expect(sessionRestState(mk("a", { agent_status: "idle" }))).toBe("needs_input");
    expect(sessionRestState(mk("a"))).toBe("needs_input");
  });

  it("the user's rest verdict files the row where they put it, over the agent's own", () => {
    expect(sessionRestState(mk("a", { user_rest: "dormant" }))).toBe("dormant");
    expect(sessionRestState(mk("a", { user_rest: "dormant", agent_status: "done" }))).toBe("dormant");
    expect(sessionRestState(mk("a", { user_rest: "done" }))).toBe("done");
    expect(sessionRestState(mk("a", { user_rest: "needs_input", agent_status: "done" }))).toBe("needs_input");
  });

  it("a blocked pin outranks the classifier's soft verdict", () => {
    expect(sessionRestState(mk("a", { agent_status: "idle", thread_state_status: "blocked", settle_verdict: "done" }))).toBe("needs_input");
    expect(sessionRestState(mk("a", { agent_status: "done", thread_state_status: "blocked" }))).toBe("done");
  });

  it("the settle classifier speaks for an undeclared settle and checks a done claim", () => {
    expect(sessionRestState(mk("a", { settle_verdict: "done" }))).toBe("done");
    // The classifier never parks a session: a stale stored "dormant" verdict is ignored.
    expect(sessionRestState(mk("a", { agent_status: "idle", settle_verdict: "dormant" as any }))).toBe("needs_input");
    expect(sessionRestState(mk("a", { settle_verdict: "needs_input" }))).toBe("needs_input");
    // Final words that ask or offer overrule a done claim (doneClaimRefuted).
    expect(sessionRestState(mk("a", { agent_status: "done", settle_verdict: "needs_input" }))).toBe("needs_input");
    expect(sessionRestState(mk("a", { agent_status: "dormant", settle_verdict: "done" }))).toBe("dormant");
  });
});

describe("classifySession.rest", () => {
  it("a run that declared done and then exited rests as done, not as an ask", () => {
    // isExitAfterDone (shared/contracts/inboxProjection.ts): the process ending
    // after the agent declared the work delivered, with nothing queued, is the
    // ordinary end of a headless run — nobody is owed anything.
    const c = classifySession(mk("d", { agent_status: "stopped", thread_state_status: "done" }));
    expect(c.rest).toBe("done");
  });

  it("a hard block is needs_input whatever verdict the MACHINE produced", () => {
    for (const s of [
      mk("q", { agent_status: "dormant", awaiting_input: true }),
      mk("p", { agent_status: "done", is_idle: false, awaiting_input: true }),
      mk("e", { agent_status: "dormant", pending_api_error: true }),
      mk("b", { agent_status: "permission_blocked", settle_verdict: "done" }),
    ]) {
      const c = classifySession(s);
      expect(c.waiting).toBe(true);
      expect(c.rest).toBe("needs_input");
    }
  });

  it("the USER's verdict is triage and stands over a hard block until the next activity", () => {
    // The 2026-09-05 report: a dead agent (stopped, with output) parked as
    // dormant stayed under Needs You because the dead-agent rule ran first.
    expect(classifySession(mk("d", { agent_status: "stopped", user_rest: "dormant" })).rest).toBe("dormant");
    expect(classifySession(mk("e", { user_rest: "done", pending_api_error: true })).rest).toBe("done");
    expect(classifySession(mk("q", { user_rest: "needs_input", agent_status: "done" })).rest).toBe("needs_input");
  });

  it("a settle with a rest verdict is still `waiting` (settled) — the verdict refines the section", () => {
    const c = classifySession(mk("a", { agent_status: "dormant" }));
    expect(c.waiting).toBe(true);
    expect(c.rest).toBe("dormant");
  });
});

describe("placeSections rest sections", () => {
  it("splits settled rows into needsInput / done / dormant", () => {
    const { needsInput, done, dormant, working } = cat({
      blocked: mk("blocked"),
      asked: mk("asked", { awaiting_input: true }),
      shipped: mk("shipped", { agent_status: "done" }),
      parked: mk("parked", { agent_status: "dormant" }),
      watching: mk("watching", { agent_status: "waiting" }),
      userParked: mk("userParked", { user_rest: "dormant" }),
      judged: mk("judged", { settle_verdict: "done" }),
      busy: mk("busy", { is_idle: false, agent_status: "working" }),
    });
    // An open ask is the QUESTIONS bucket now (asking outranks the work
    // state); the plain idle settle is the needs-input fallthrough.
    expect(ids(needsInput).sort()).toEqual(["blocked"]);
    expect(ids(done).sort()).toEqual(["judged", "shipped"]);
    expect(ids(dormant).sort()).toEqual(["parked", "userParked", "watching"]);
    expect(ids(working)).toEqual(["busy"]);
  });

  it("an open ask files under QUESTIONS, not needs input", () => {
    const { questions, needsInput } = cat({ asked: mk("asked", { awaiting_input: true }) });
    expect(ids(questions)).toEqual(["asked"]);
    expect(needsInput).toEqual([]);
  });

  // Each section keeps its own DIRECTION and reads the stamp its class is
  // ranked by (shared inboxSortTime, ct-49550): Done and Needs You are
  // queues the reader clears top-down, and so is Dormant, by when each parked.
  it("orders done, needs input and dormant oldest-first by the class stamp", () => {
    const loop = (wakeupAt: number) => ({ status: "armed" as const, wakeup_at: wakeupAt, event_at: BASE });
    const { needsInput, done, dormant } = cat({
      d1: mk("d1", { agent_status: "done", agent_status_updated_at: BASE - 30, turn_completed_at: BASE - 30 }),
      d2: mk("d2", { agent_status: "done", agent_status_updated_at: BASE - 10, turn_completed_at: BASE - 10 }),
      p1: mk("p1", { agent_status: "dormant", agent_status_updated_at: BASE - 20, loop_state: loop(NOW + 600_000) }),
      p2: mk("p2", { agent_status: "dormant", agent_status_updated_at: BASE - 30, loop_state: loop(NOW + 3_600_000) }),
      p3: mk("p3", { agent_status: "dormant", agent_status_updated_at: BASE - 10 }),
      n1: mk("n1", { updated_at: BASE - 30 }),
      n2: mk("n2", { updated_at: BASE - 10 }),
    });
    expect(ids(done)).toEqual(["d1", "d2"]);
    expect(ids(dormant)).toEqual(["p2", "p1", "p3"]);
    expect(ids(needsInput)).toEqual(["n1", "n2"]);
  });

  it("a bare dormant claim expires into Needs You; a verifiable wake keeps the park, heartbeat or not", () => {
    // A declared dormant is a promise about a wake, and the status only
    // re-derives when that wake lands — so a promise nothing can verify used
    // to have no expiry at all. Past DORMANT_CLAIM_TTL_MS of quiet a BARE
    // claim is the human's again, and a heartbeating daemon does not save it:
    // the daemon being up is not evidence that anything will wake this row.
    // An armed trigger is such evidence, and outlives the window. The replica
    // reads this the same way the server does (ct-47609).
    const quiet = { updated_at: Date.now() - 24 * 3_600_000 };
    const beating = mk("beating", { agent_status: "dormant", ...quiet, last_heartbeat: NOW - 5_000 });
    const orphaned = mk("orphaned", { agent_status: "dormant", ...quiet, last_heartbeat: null });
    expect(ids(cat({ beating }).needsInput)).toEqual(["beating"]);
    expect(cat({ beating }).dormant).toEqual([]);
    expect(ids(cat({ orphaned }).needsInput)).toEqual(["orphaned"]);

    // Inside the window the claim is still good, and a named wake holds it
    // parked well past it.
    const fresh = mk("fresh", { agent_status: "dormant", updated_at: NOW - 60_000, last_heartbeat: NOW - 5_000 });
    expect(ids(cat({ fresh }).dormant)).toEqual(["fresh"]);
    const armed = mk("armed", { agent_status: "dormant", ...quiet, last_heartbeat: NOW - 5_000, armed_trigger_kind: "standing" });
    expect(ids(cat({ armed }).dormant)).toEqual(["armed"]);
  });

  it("a daemon-less dormant pin parks on a server-seen wake only while no later turn opened", () => {
    // The replica carries last_turn_at and thread_state_at into the shared
    // placement, so it files a stale pin the way the server does.
    const pin = { thread_state_status: "dormant", parked_wake_kind: "blocker", agent_status: undefined };
    const current = mk("current", { ...pin, thread_state_at: BASE - 2_000, last_turn_at: BASE - 3_000 });
    const stale = mk("stale", { ...pin, thread_state_at: BASE - 60_000, last_turn_at: BASE - 2_000 });
    const { dormant, needsInput } = cat({ current, stale });
    expect(ids(dormant)).toEqual(["current"]);
    expect(ids(needsInput)).toEqual(["stale"]);
  });

  it("a fresh pin speaks over a working the trust rule decayed, never over a daemon idle", () => {
    // The replica hands the raw status beside the trusted one (projectableRowOf).
    const quiet = NOW - 2 * 3_600_000;
    const pin = { thread_state_status: "done", thread_state_at: quiet, last_turn_at: quiet - 60_000, updated_at: quiet, agent_status_updated_at: quiet, last_heartbeat: NOW - 5_000 };
    const decayed = mk("decayed", { ...pin, agent_status: "working" });
    const reported = mk("reported", { ...pin, agent_status: "idle" });
    const { done, needsInput } = cat({ decayed, reported });
    expect(ids(done)).toEqual(["decayed"]);
    expect(ids(needsInput)).toEqual(["reported"]);
  });

  it("a legacy pin (no last_turn_at) the server judged older than the newest user message parks nothing", () => {
    // The replica carries the server's answer (pin_predates_user_message), not
    // last_user_message_at, which moves on every tool call.
    const pin = { thread_state_status: "dormant", parked_wake_kind: "blocker", agent_status: undefined, thread_state_at: BASE - 3_600_000 };
    const current = mk("current", { ...pin, pin_predates_user_message: false });
    const legacy = mk("legacy", { ...pin, pin_predates_user_message: true });
    const { dormant, needsInput } = cat({ current, legacy });
    expect(ids(dormant)).toEqual(["current"]);
    expect(ids(needsInput)).toEqual(["legacy"]);
  });

  it("pinned rows never enter the rest sections", () => {
    const { pinned, done, dormant } = cat({
      p: mk("p", { is_pinned: true, inbox_pinned_at: 1, agent_status: "done" }),
      q: mk("q", { is_pinned: true, inbox_pinned_at: 2, agent_status: "dormant" }),
    });
    // Newest pin first (placeInboxRows).
    expect(ids(pinned)).toEqual(["q", "p"]);
    expect(done).toEqual([]);
    expect(dormant).toEqual([]);
  });

  it("an armed standing trigger's resting home files under Dormant as a FACT, not a pass", () => {
    // Trigger absorption used to be a panel-only pass over the trigger
    // subscription; the armed_trigger_kind fact reaches the shared classifier
    // as data, identically on every replica.
    const { dormant, needsInput } = cat({
      home: mk("home", { armed_trigger_kind: "standing", last_turn_allows_park: true }),
      human: mk("human", { armed_trigger_kind: "standing", last_turn_allows_park: false }),
    });
    expect(ids(dormant)).toEqual(["home"]);
    expect(ids(needsInput)).toEqual(["human"]);
  });
});

// ct-47520 (live prod repro, "Cameron tasks execution"): the pre-chokepoint
// web classifier derived a settled row's rest as
//   waiting && !hard ? sessionRestState(s) : "needs_input"
// so a row that entered the settled split ONLY through the trust-staleness
// net (a frozen is_idle:false copy the liveness overlay no longer refreshes)
// had waiting=false, lost its settle verdict, and filed under Needs You
// wearing a DORMANT pill — while the server filed the same row Done. The
// chokepoint adapts a stale row exactly as the server's trustedAgentStatus /
// recency-gated is_idle do at enrichment, so the row's own verdicts decide.
describe("ct-47520: a staleness-swept row keeps its rest verdict at the chokepoint", () => {
  const AGED = NOW - (STATUS_TRUST_TTL_MS + 5 * 60_000);
  // Every field from the live card.
  const cameron = mk("cameron", {
    agent_status: "idle",
    is_idle: false,
    thread_state_status: "dormant",
    settle_verdict: "done",
    awaiting_input: false,
    is_unresponsive: false,
    has_pending: false,
    message_count: 277,
    updated_at: AGED,
  });

  it("files the verdict-done, declared-dormant, frozen row under DONE", () => {
    const placed = placeSections({ cameron }, new Set());
    expect(ids(placed.done)).toEqual(["cameron"]);
    expect(placed.needsInput).toEqual([]);
    expect(placed.dormant).toEqual([]);
    expect(placed.working).toEqual([]);
    expect(placed.placements.get("cameron")).toMatchObject({ bucket: "done", work_state: "done" });
    expect(placed.tally.shown.done).toBe(1);
    expect(placed.tally.shown.needs_input).toBe(0);
  });

  it("the sibling with no settle verdict and only a dormant declaration is NEEDS YOU (dead-daemon rule)", () => {
    // A `dormant` promise with no daemon status behind it has no one to
    // deliver the wake — a human must look. Only `done` rides the
    // declaration fallback.
    const sibling = mk("sibling", { ...cameron, _id: "sibling", settle_verdict: null });
    const placed = placeSections({ sibling }, new Set());
    expect(ids(placed.needsInput)).toEqual(["sibling"]);
    expect(placed.done).toEqual([]);
    expect(placed.dormant).toEqual([]);
    expect(placed.placements.get("sibling")).toMatchObject({ bucket: "needs_input", work_state: "needs_input" });
  });

  it("the live twin (overlay-fresh is_idle:true) places identically — staleness changes nothing about the verdict", () => {
    const live = mk("live", { ...cameron, _id: "live", is_idle: true, updated_at: NOW - 60_000 });
    const placed = placeSections({ live }, new Set());
    expect(ids(placed.done)).toEqual(["live"]);
    expect(placed.needsInput).toEqual([]);
  });

  it("the walk order agrees with the section: the row is a DONE target, never a needs-input one", () => {
    const yourMove = orderSections({ cameron }, new Set(), null, undefined, { walk: "yourMove" });
    expect(ids(yourMove)).toEqual(["cameron"]);
    const placed = placeSections({ cameron, fresh: mk("fresh") }, new Set());
    // needs-input (fresh) walks before done (cameron): rank and section agree.
    expect(ids(orderSections({ cameron, fresh: mk("fresh") }, new Set()))).toEqual(["fresh", "cameron"]);
    expect(ids(placed.needsInput)).toEqual(["fresh"]);
  });
});

describe("orderSections with rest sections", () => {
  it("walks the status view top-down: needs input, done, working, dormant", () => {
    const sessions = {
      n: mk("n"),
      d: mk("d", { agent_status: "done" }),
      w: mk("w", { is_idle: false, agent_status: "working" }),
      p: mk("p", { agent_status: "dormant" }),
    };
    expect(ids(orderSections(sessions, new Set()))).toEqual(["n", "d", "w", "p"]);
  });

  it("an armed trigger's resting home walks with Dormant, not its own bucket", () => {
    const sessions = {
      n: mk("n"),
      home: mk("home", { armed_trigger_kind: "standing", last_turn_allows_park: true, updated_at: BASE - 10 }),
      p: mk("p", { agent_status: "dormant" }),
    };
    expect(ids(orderSections(sessions, new Set()))).toEqual(["n", "home", "p"]);
  });

  it("a collapsed dormant section is skipped", () => {
    const sessions = { n: mk("n"), p: mk("p", { agent_status: "dormant" }) };
    expect(ids(orderSections(sessions, new Set(), null, undefined, { collapsedSections: { dormant: true } })))
      .toEqual(["n"]);
  });
});

it("keeps the classifier, pin and question in order through the web adapter", () => {
  const watcher = mk("watcher", {
    agent_status: "waiting", thread_state_status: "blocked", thread_state: "Waiting for memory",
    thread_state_at: BASE + 5, settle_verdict_at: BASE + 10, settle_verdict: "machine_wait", armed_trigger_kind: "once",
  });
  expect(sessionRestState(watcher)).toBe("dormant");
  expect(sessionRestState({ ...watcher, thread_state_at: BASE + 20 })).toBe("needs_input");
  expect(sessionRestState({ ...watcher, thread_state_status: "dormant", settle_verdict: "needs_input",
    settle_ask: { need: "decision", text: "Which date should I book?" } })).toBe("needs_input");
});
