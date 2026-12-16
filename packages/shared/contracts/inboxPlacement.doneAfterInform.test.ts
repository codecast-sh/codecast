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
