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
});
