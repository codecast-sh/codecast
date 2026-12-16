// ct-112273: a session that pinned done, then took a turn a machine delivered
// (another session's intent="done"/"inform" message, a worker's result) and
// answered it without pinning again, asks the person nothing. The sidebar
// filed such sessions under Needs You: the done pin predates the new turn, so
// it no longer counts, and with no settle verdict for that turn the rest falls
// through to needs_input. The reported fork read "Complete" in its state panel
// while the sidebar said "Needs you, 21m"; jx74cs5mk showed the same shape
// live after answering an intent="done" session message.
import { describe, expect, test } from "bun:test";
import { placeProjectableRow } from "./inboxPlacement";

const NOW = Date.UTC(2026, 11, 15, 17);
const PIN_AT = NOW - 30 * 60_000;
const TURN_AT = NOW - 21 * 60_000;

/** Settled, idle, done pin; a later machine-delivered turn answered quietly. */
const row = (over: Record<string, unknown> = {}): any => ({
  _id: "c1",
  message_count: 283,
  is_idle: true,
  agent_status: "idle",
  awaiting_input: false,
  has_pending_messages: false,
  thread_state_status: "done",
  thread_state_at: PIN_AT,
  last_turn_at: TURN_AT,
  last_turn_origin: "machine",
  updated_at: TURN_AT + 30_000,
  // The settle classifier has not written a verdict for this turn.
  settle_verdict: null,
  settle_verdict_at: null,
  ...over,
});

describe("a done session that answers a machine message without re-pinning", () => {
  test("stays out of Needs You while the settle verdict for that turn is missing", () => {
    expect(placeProjectableRow(row(), false, NOW).bucket).toBe("done");
  });

  test("stays out of Needs You when the only verdict on record predates the turn", () => {
    expect(placeProjectableRow(row({ settle_verdict: "done", settle_verdict_at: PIN_AT + 1_000 }), false, NOW).bucket).toBe("done");
  });
});

// The two reported rows, as `cast sessions --json` read them on 2026-12-15:
// both idle on a live daemon, pinned before a session message from jx74cs5mk
// (last_user_message `<session-message from="jx74cs5mk" …>`) that each
// answered without pinning again. Their settle verdicts were not readable;
// the classifier's model calls were failing on credit at the time, so none
// judged those turns. Times are relative to each row's own updated_at.
describe("the reported rows", () => {
  const reported = (pin: "done" | "dormant", over: Record<string, unknown> = {}): any => ({
    _id: pin, message_count: 120, is_idle: true, agent_status: "idle", awaiting_input: false, has_pending_messages: false,
    thread_state_status: pin, thread_state_at: NOW - 40 * 60_000, last_turn_at: NOW - 21 * 60_000,
    last_turn_origin: "machine", updated_at: NOW - 20 * 60_000, settle_verdict: null, settle_verdict_at: null,
    last_heartbeat: NOW - 5_000, ...over,
  });

  // jx7175ky "Day balancer popover": "Stood down: jx74cs5 owns the balancer
  // changes", then jx74cs5mk's intent="done" "you can stand down".
  test("the stood-down fork files under Done", () => {
    expect(placeProjectableRow(reported("done"), false, NOW).bucket).toBe("done");
  });

  // jx7ebyr "Away status live updates": dormant "pri-335 session (jx74cs5)
  // holds follow-ups", then jx74cs5mk's "I'll bring you back with an update".
  // A bare claim: it sleeps until DORMANT_CLAIM_TTL_MS of quiet, as any.
  test("the parked one sleeps, and its bare claim still expires", () => {
    expect(placeProjectableRow(reported("dormant"), false, NOW).bucket).toBe("dormant");
    expect(placeProjectableRow(reported("dormant", { updated_at: NOW - 3 * 60 * 60_000, last_turn_at: NOW - 3 * 60 * 60_000 - 60_000, thread_state_at: NOW - 4 * 60 * 60_000 }), false, NOW).bucket).toBe("needs_input");
  });

  // Real asks still win: a verdict that the turn's final words ask, a blocked
  // pin, an open prompt, a person's turn.
  test("a real ask still needs the person", () => {
    expect(placeProjectableRow(reported("done", { settle_verdict: "needs_input", settle_verdict_at: NOW - 19 * 60_000 }), false, NOW).bucket).toBe("needs_input");
    expect(placeProjectableRow(reported("done", { last_turn_origin: "person" }), false, NOW).bucket).toBe("needs_input");
    expect(placeProjectableRow(reported("done", { awaiting_input: true }), false, NOW).bucket).toBe("needs_input");
    expect(placeProjectableRow({ ...reported("done"), thread_state_status: "blocked" }, false, NOW).bucket).toBe("needs_input");
    expect(placeProjectableRow(reported("done", { pending_api_error: true }), false, NOW).bucket).toBe("needs_input");
  });
});
