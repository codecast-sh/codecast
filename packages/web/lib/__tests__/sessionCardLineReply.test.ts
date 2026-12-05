// ct-106113: after the person replies to a session, its row in the session
// list must say so without being opened. The card (components/inbox/
// ModernSessionCard) builds its second line from threadStateView + 
// sessionCardLine, exactly as composed here; the reply the person just sent
// has to be that line, not the pinned state or summary from before it.
import { describe, expect, test } from "bun:test";
import { sessionCardLine, type CardLineRow } from "../sessionCardLine";
import { sessionCardSummary } from "../sessionSummary";
import { threadStateView } from "../threadState";

const NOW = 1_800_000_000_000;
const STATE_AT = NOW - 5 * 60_000; // the agent pinned its state 5 minutes ago
const REPLY_AT = NOW - 2_000; // the person answered 2 seconds ago
const REPLY = "Go with option A and ship it";

// A session that was waiting on the person, then answered: one message (the
// reply) since the state was pinned, and the agent has resumed.
const answered = {
  _id: "s1",
  agent_status: "working",
  is_connected: true,
  message_count: 41,
  updated_at: REPLY_AT,
  thread_state: "Picking the rollout plan\nYou: choose option A or B on the card",
  thread_state_status: "blocked",
  thread_state_at: STATE_AT,
  thread_state_msg_count: 40,
  idle_summary: "Boost and following feature",
  last_user_message: REPLY,
  last_user_message_at: REPLY_AT,
} as unknown as CardLineRow & Record<string, unknown>;

function cardLineOf(row: typeof answered, live: { pendingSend?: boolean } = {}) {
  const stateView = threadStateView(row as never, row.message_count as number, NOW);
  return sessionCardLine({
    row,
    status: live.pendingSend ? "needs_you" : "working",
    now: NOW,
    live,
    stateLine: stateView?.cardLine,
    summary: sessionCardSummary(row as never),
    prompt: REPLY,
  });
}

describe("ct-106113: the answered session's row shows the reply", () => {
  test("once the agent resumed, line 2 is the reply, not the old ask", () => {
    const line = cardLineOf(answered);
    expect(line.text).toBe(REPLY);
    expect(line.prompt).toBe(true);
  });

  test("while the send is pending, the row says Sending with the reply", () => {
    const line = cardLineOf(answered, { pendingSend: true });
    expect(line.reason).toBe("Sending");
    expect(line.text).toBe(REPLY);
    expect(line.prompt).toBe(true);
  });

  test("once the send takes the pin down, the working row still shows the reply over the old summary", () => {
    const unpinned = { ...answered, thread_state: undefined, thread_state_status: undefined, thread_state_at: undefined, thread_state_msg_count: undefined };
    const line = cardLineOf(unpinned as typeof answered);
    expect(line.text).toBe(REPLY);
    expect(line.prompt).toBe(true);
    expect(line.rest).toContain("Boost and following feature");
  });

  test("a pin written after the reply wins the line again", () => {
    const repinned = { ...answered, thread_state: "Rolling out option A", thread_state_status: "working", thread_state_at: NOW - 1_000, thread_state_msg_count: 41 };
    const line = cardLineOf(repinned as typeof answered);
    expect(line.text).toBe("Rolling out option A");
    expect(line.prompt).toBe(false);
  });

  test("a failed send is not Sending and not Working: the row says it failed", () => {
    const failed = { ...answered, agent_status: "stopped", pending_api_error: true, pending_api_error_kind: "server_error" };
    const line = sessionCardLine({
      row: failed as never,
      status: "error",
      now: NOW,
      live: { pendingSend: false },
      stateLine: null,
      summary: sessionCardSummary(failed as never),
      prompt: REPLY,
    });
    expect(line.reason).not.toBe("Sending");
    expect(line.reason).not.toBeNull();
  });

  test("an idle session the person has not answered keeps its summary", () => {
    const idle = { ...answered, thread_state: undefined, thread_state_at: undefined, thread_state_status: undefined, agent_status: "idle" };
    const line = sessionCardLine({
      row: idle as never,
      status: "idle",
      now: NOW,
      stateLine: null,
      summary: sessionCardSummary(idle as never),
      prompt: REPLY,
    });
    expect(line.text).toBe("Boost and following feature");
  });
});
