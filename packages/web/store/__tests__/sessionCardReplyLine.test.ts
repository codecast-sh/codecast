// ct-106113: the reply and "Sending" reach the session's row in the same tick
// as the send, read from the store the card reads (SessionCard: the pending
// send's text and the row), with no wait for the server.
import { beforeEach, describe, expect, it } from "bun:test";
import { pendingSendText, useInboxStore } from "../inboxStore";
import { sessionCardLine } from "../../lib/sessionCardLine";
import { sessionCardSummary } from "../../lib/sessionSummary";
import { threadStateView } from "../../lib/threadState";
import { cleanUserMessage } from "../../components/sessionMessage";

const ID = "replyline".padEnd(32, "0");
const REPLY = "Go with option A and ship it";

function cardLineNow() {
  const s = useInboxStore.getState();
  const row = s.sessions[ID] as any;
  const sent = pendingSendText(s.pendingMessages[ID]);
  const now = Date.now();
  return sessionCardLine({
    row,
    status: "needs_you",
    now,
    live: { pendingSend: sent != null },
    stateLine: threadStateView(row, row.message_count, now)?.cardLine,
    summary: sessionCardSummary(row),
    prompt: cleanUserMessage(sent || row.last_user_message),
  });
}

describe("ct-106113: sending a reply updates the row in the same tick", () => {
  beforeEach(() => {
    const now = Date.now();
    useInboxStore.setState({
      messages: {},
      pendingMessages: {},
      questionResolutions: {},
      sessions: {
        [ID]: {
          _id: ID,
          session_id: "s-reply",
          agent_type: "claude_code",
          updated_at: now - 60_000,
          message_count: 40,
          is_connected: true,
          agent_status: "idle",
          idle_summary: "Boost and following feature",
          last_user_message: "an older ask",
          thread_state: "Picking the rollout plan\nYou: choose option A or B on the card",
          thread_state_status: "blocked",
          thread_state_at: now - 5 * 60_000,
          thread_state_msg_count: 40,
        },
      },
    } as any);
  });

  it("the row reads Sending with the reply before any server echo", () => {
    const store = useInboxStore.getState();
    const clientId = store.addOptimisticMessage(ID, REPLY);
    store.sendMessage(ID, REPLY, undefined, clientId);
    const line = cardLineNow();
    expect(line.reason).toBe("Sending");
    expect(line.text).toBe(REPLY);
    expect(line.prompt).toBe(true);
  });

  it("a send marked failed stops saying Sending", () => {
    const store = useInboxStore.getState();
    const clientId = store.addOptimisticMessage(ID, REPLY);
    store.sendMessage(ID, REPLY, undefined, clientId);
    store.markOptimisticAsFailed(ID, clientId);
    expect(pendingSendText(useInboxStore.getState().pendingMessages[ID])).toBeNull();
    expect(cardLineNow().reason).not.toBe("Sending");
  });
});
