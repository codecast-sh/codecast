import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../store/inboxStore";
import { commitModelChange } from "./modelSwitch";

// ct-107058: a person sends their first message, and before the server row's
// message_count reaches the store they pick effort "high" in the session
// control menu. The menu computes blank from the store row's message_count (0)
// and passes blank: true, so the pick goes out as reconfigureSession, which the
// server refuses ("Cannot reconfigure session with messages") because its own
// count already includes the message. The pick is reverted and the raw error
// shown. A session whose first message is already on its way is live, not
// blank: the pick must take the live path and stick.
const CONV = "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("a model/effort pick right after the first message is sent", () => {
  const realConvCommand = useInboxStore.getState().convCommand;
  const realSendMessage = useInboxStore.getState().sendMessage;
  const commands: unknown[][] = [];
  const sent: string[] = [];

  beforeEach(() => {
    commands.length = 0;
    sent.length = 0;
    useInboxStore.setState({
      // The store row has not caught up: message_count is still 0 ...
      sessions: { [CONV]: { _id: CONV, session_id: CONV, agent_type: "claude_code", model: "claude-fable-5", effort: "medium", message_count: 0 } } as any,
      conversations: {},
      // ... while the first message is pending in the outbox.
      pendingMessages: {
        [CONV]: [{ _id: "pending-1", _clientId: "client-1", _isOptimistic: true, role: "user", content: "fix the login bug", timestamp: Date.now() - 13_000 }],
      } as any,
      // The server already counts that message, so it refuses a reconfigure.
      convCommand: (async (...args: unknown[]) => {
        commands.push(args);
        if (args[1] === "reconfigureSession") throw new Error("Cannot reconfigure session with messages");
      }) as any,
      sendMessage: ((_convId: string, content: string) => { sent.push(content); }) as any,
    });
  });

  afterEach(() => {
    useInboxStore.setState({ convCommand: realConvCommand, sendMessage: realSendMessage } as any);
  });

  it("is not sent as a blank-session reconfigure, and the choice sticks", async () => {
    const notes: string[] = [];
    await commitModelChange({
      conversationId: CONV,
      agentType: "claude_code",
      current: { model: "claude-fable-5", effort: "medium" },
      sel: { effort: "high" },
      // What SessionControlMenu passes today: (messageCount ?? 0) === 0.
      blank: (useInboxStore.getState().sessions[CONV] as any).message_count === 0,
      notify: (m) => notes.push(m),
    });
    expect(commands.filter((c) => c[1] === "reconfigureSession")).toEqual([]);
    expect(notes).toEqual([]);
    expect((useInboxStore.getState().sessions[CONV] as any).effort).toBe("high");
  });
});
