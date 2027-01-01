import { describe, expect, test } from "bun:test";
import { placeProjectableRow } from "./inboxPlacement";
import { RECORDS_KEPT_NOTE } from "./machineWait";

describe("who acts next when a session has a wake", () => {
  test("a blocked pin rests only behind a verified wake and a machine verdict reached after it", () => {
    const row = {
      _id: "waiting", updated_at: 5, message_count: 4, is_idle: true, agent_status: "waiting",
      thread_state: "The watcher starts the tests when load drops", thread_state_status: "blocked",
      thread_state_at: 4, settle_verdict: "machine_wait", settle_verdict_at: 6, armed_trigger_kind: "once" as const,
    };
    const state = (patch: Partial<typeof row> = {}) => placeProjectableRow({ ...row, ...patch }, false, 7).work_state;
    expect(state()).toBe("dormant");
    expect(state({ agent_status: "idle" })).toBe("dormant");
    // Its "You:" line may name a colleague's card (jx79y09p2): the check, told whose each card is, has read it.
    const ask = "Waiting\nYou: Theo or Mara, press Ship on sd-9";
    expect(state({ thread_state: ask })).toBe("dormant");
    expect(state({ thread_state: ask, settle_verdict: "needs_input" })).toBe("needs_input");
    expect(state({ thread_state: ask, thread_state_at: 7 })).toBe("needs_input");
    expect(state({ thread_state_at: 7 })).toBe("needs_input");
    expect(state({ updated_at: 7 })).toBe("needs_input");
    expect(state({ settle_verdict: "needs_input" })).toBe("needs_input");
    expect(state({ armed_trigger_kind: undefined })).toBe("needs_input");
  });

  test("a current human question survives a parked session and a reminder", () => {
    const row = {
      _id: "ask", updated_at: 5, message_count: 4, is_idle: true, agent_status: "waiting",
      thread_state_status: "dormant", thread_state_at: 4, settle_verdict: "needs_input",
      settle_verdict_at: 6, armed_trigger_kind: "standing" as const,
      settle_ask: { need: "decision", text: "Which date should I book?" },
    };
    expect(placeProjectableRow(row, false, 7).work_state).toBe("needs_input");
    expect(placeProjectableRow({ ...row, thread_state_at: 7 }, false, 7).work_state).toBe("dormant");
    expect(placeProjectableRow({ ...row, settle_ask: { text: "Continue the work" } }, false, 7).work_state).toBe("dormant");
  });
});

test("a usage limit preserves an automatic wait but never hides access or a question", () => {
  const row = {
    _id: "limited", updated_at: 5, message_count: 4, is_idle: true, agent_status: "idle",
    thread_state_status: "dormant", thread_state_at: 4, pending_api_error: true,
    pending_api_error_kind: "limit", armed_trigger_kind: "once" as const,
  };
  expect(placeProjectableRow(row, false, 7).work_state).toBe("dormant");
  const later = { ...row, last_turn_at: 5, settle_verdict: "needs_input", settle_verdict_at: 6,
    settle_ask: { text: "Resume the work" }, last_turn_origin: "machine" as const };
  expect(placeProjectableRow(later, false, 7).work_state).toBe("dormant");
  expect(placeProjectableRow({ ...later, last_turn_origin: "person" }, false, 7).work_state).toBe("needs_input");
  expect(placeProjectableRow({ ...later, settle_ask: { need: "access", text: "Sign in" } }, false, 7).work_state).toBe("needs_input");
  expect(placeProjectableRow({ ...row, armed_trigger_kind: "none" }, false, 7).work_state).toBe("needs_input");
  expect(placeProjectableRow({ ...row, pending_api_error_kind: "auth" }, false, 7).work_state).toBe("needs_input");
  expect(placeProjectableRow({ ...row, thread_state: "Paused\nYou: approve access" }, false, 7).work_state).toBe("needs_input");
  expect(placeProjectableRow({ ...row, settle_verdict: "needs_input", settle_verdict_at: 6,
    settle_ask: { need: "decision", text: "Which date?" } }, false, 7).work_state).toBe("needs_input");
});

// jx70msm6 (2026-12-31): its scheduled run hit a Codex limit that resets days later, and it had never pinned.
test("a limit stop nobody pinned rests on the wake that stands", () => {
  const row = {
    _id: "unpinned", updated_at: 5, message_count: 4, is_idle: true, agent_status: "idle",
    pending_api_error: true, pending_api_error_kind: "limit", armed_trigger_kind: "standing" as const,
    last_turn_at: 5, last_turn_origin: "machine" as const, settle_verdict: "machine_wait", settle_verdict_at: 6,
  };
  const state = (patch: Record<string, unknown> = {}) => placeProjectableRow({ ...row, ...patch } as typeof row, false, 7).work_state;
  expect(state()).toBe("dormant");
  expect(state({ armed_trigger_kind: "none" })).toBe("needs_input");
  expect(state({ last_turn_origin: "person" })).toBe("needs_input");
  expect(state({ settle_verdict_at: 4 })).toBe("needs_input");
  expect(state({ settle_verdict: "needs_input", settle_ask: { need: "decision", text: "Which date?" } })).toBe("needs_input");
  expect(state({ pending_api_error_kind: "auth" })).toBe("needs_input");
});

test("a queued machine turn leaves an unanswered request visible until the person replies", () => {
  const row = {
    _id: "queued", updated_at: 5, message_count: 4, is_idle: false, agent_status: "hibernated",
    thread_state_status: "blocked", thread_state_at: 4, thread_state: "Checking the release\nYou: sign in on the second device",
    has_pending_messages: true, pending_since: 5, last_turn_origin: "machine" as const,
  };
  expect(placeProjectableRow(row, false, 7).work_state).toBe("needs_input");
  expect(placeProjectableRow({ ...row, person_waiting_since: 5 }, false, 7).work_state).toBe("working");
  expect(placeProjectableRow({ ...row, thread_state: "Waiting on the runner" }, false, 7).work_state).toBe("working");
  expect(placeProjectableRow({ ...row, agent_status: "working" }, false, 7).work_state).toBe("working");
});

test("a machine turn that ends with only a resume hint keeps the dormant pin while a wake stands", () => {
  const row = {
    _id: "carried", updated_at: 5, message_count: 4, is_idle: true, agent_status: "idle",
    thread_state_status: "dormant", thread_state_at: 4, last_turn_at: 5, last_turn_origin: "machine" as const,
    settle_verdict: "needs_input", settle_verdict_at: 6, settle_ask: { stalled: true, text: "Tell the agent to check the landing" } as { need?: string; stalled?: boolean; text: string },
    armed_trigger_kind: "once" as const,
  };
  const state = (patch: Record<string, unknown> = {}) => placeProjectableRow({ ...row, ...patch } as typeof row, false, 7).work_state;
  expect(state()).toBe("dormant");
  expect(state({ agent_status: "hibernated" })).toBe("dormant");
  expect(state({ agent_status: "stopped" })).toBe("dormant");
  expect(state({ settle_ask: { need: "decision", text: "Which date?" } })).toBe("needs_input");
  expect(state({ settle_ask: { text: "Choose which region to deploy to" } })).toBe("needs_input");
  expect(state({ settle_ask: null })).toBe("needs_input");
  expect(state({ armed_trigger_kind: "none" })).toBe("needs_input");
  expect(state({ last_turn_origin: "person" })).toBe("needs_input");
  expect(state({ thread_state_status: "blocked" })).toBe("needs_input");
  expect(state({ thread_state: "Waiting on the runner\nYou: approve access" })).toBe("needs_input");
});

test("a stop codecast continues by itself is not the person's, until it has a question or the time runs out", () => {
  const row = {
    _id: "stopped", updated_at: 5, message_count: 4, is_idle: true, agent_status: "stopped",
    pending_api_error: true, pending_api_error_kind: "limit", recovery_until: 100,
  };
  const at = (patch: Record<string, unknown> = {}, now = 7) => placeProjectableRow({ ...row, ...patch } as typeof row, false, now).work_state;
  for (const agent_status of ["stopped", "idle", "hibernated"]) expect(at({ agent_status })).toBe("dormant");
  expect(at({ is_unresponsive: true })).toBe("dormant");
  expect(at({ pending_api_error_kind: "auth" })).toBe("dormant");
  expect(at({ settle_verdict: "needs_input", settle_verdict_at: 6, settle_ask: { text: "Resume the work" } })).toBe("dormant");
  // Nobody comes back for it.
  expect(at({}, 101)).toBe("needs_input");
  expect(at({ recovery_until: undefined })).toBe("needs_input");
  expect(at({ pending_api_error_kind: "fatal" })).toBe("needs_input");
  // A real question outlasts the stop, whether the classifier or the pin holds it.
  expect(at({ settle_verdict: "needs_input", settle_verdict_at: 6, settle_ask: { need: "decision", text: "Which date?" } })).toBe("needs_input");
  const pinned = { thread_state_status: "blocked", thread_state_at: 4, thread_state: "Ready\nYou: pick the plan" };
  expect(at(pinned)).toBe("needs_input");
  expect(at({ ...pinned, last_turn_at: 5, last_turn_origin: "machine" })).toBe("needs_input");
  expect(at({ awaiting_input: true })).toBe("needs_input");
  // An answered question does not: the person's turn came after the pin.
  expect(at({ ...pinned, agent_status: "idle", thread_state_status: "dormant", last_turn_at: 5, last_turn_origin: "person" })).toBe("dormant");
});

test("a session that was done, or is kept for its records, is not the person's when a machine's turn is cut off", () => {
  const row = {
    _id: "kept", updated_at: 6, message_count: 4, is_idle: true, agent_status: "idle",
    pending_api_error: true, pending_api_error_kind: "limit", session_error: RECORDS_KEPT_NOTE,
    last_turn_at: 5, last_turn_origin: "machine", thread_state_at: 4,
  };
  const at = (patch: Record<string, unknown> = {}) => placeProjectableRow({ ...row, ...patch } as typeof row, false, 7).work_state;
  const done = { thread_state_status: "done", thread_state: "Closed: handed over" };
  for (const agent_status of ["idle", "hibernated", "stopped"]) {
    expect(at({ agent_status })).toBe("dormant");
    expect(at({ ...done, agent_status })).toBe("done");
    expect(at({ ...done, agent_status, session_error: null })).toBe("done");
  }
  // Codecast is about to continue it.
  expect(at({ ...done, recovery_until: 100 })).toBe("dormant");
  // A person's own turn was cut off, or something is still asked of them.
  expect(at({ last_turn_origin: "person" })).toBe("needs_input");
  expect(at({ ...done, last_turn_origin: "person" })).toBe("needs_input");
  expect(at({ session_error: null })).toBe("needs_input");
  expect(at({ thread_state_status: "blocked", thread_state: "Ready\nYou: pick the plan" })).toBe("needs_input");
  expect(at({ ...done, thread_state: "Shipped\nYou: change the role" })).toBe("needs_input");
  for (const pending_api_error_kind of ["limit", "auth"]) {
    const stop = { ...done, pending_api_error_kind, session_error: null };
    expect(at(stop)).toBe("done");
    expect(at({ ...stop, awaiting_input: true })).toBe("needs_input");
    expect(at({ ...stop, agent_status: "permission_blocked" })).toBe("needs_input");
    expect(at({ ...stop, has_pending_messages: true, send_held: "its sign-in screen is open" })).toBe("needs_input");
  }
});
