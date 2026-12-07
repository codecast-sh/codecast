import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../store/inboxStore";
import { commitModelChange, effortGlyph, modelSwitchMessages } from "./modelSwitch";

// A live-session model/effort switch is an ordinary message send: the agent's
// own `/model <alias>` / `/effort <level>` commands ride the composer's
// optimistic bubble + outbox pair. No daemon command, no pending-command
// watcher — delivery, retry, revive-on-dead-session and failure honesty are
// all inherited from the message rail.
const CONV = "conv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("effortGlyph", () => {
  it("keeps the highest Codex effort visible on the session badge", () => {
    expect(effortGlyph("ultra")).toBe("◈");
  });
});

describe("modelSwitchMessages", () => {
  it("maps a claude selection onto the in-session slash commands", () => {
    expect(modelSwitchMessages("claude_code", { model: "opus" })).toEqual(["/model opus"]);
    expect(modelSwitchMessages("claude_code", { effort: "high" })).toEqual(["/effort high"]);
    expect(modelSwitchMessages("claude_code", { model: "haiku", effort: "low" })).toEqual(["/model haiku", "/effort low"]);
    expect(modelSwitchMessages("claude_code", { model: "default" })).toEqual(["/model default"]);
  });

  it("yields nothing for a model the agent can't name", () => {
    expect(modelSwitchMessages("claude_code", { model: "menu:Opus (1M context)" })).toEqual([]);
  });
});

describe("commitModelChange on a live session", () => {
  const sent: Array<{ convId: string; content: string; clientId?: string }> = [];
  // The stub below replaces the store's real sendMessage ACTION on the shared
  // singleton store — restore it, or every later test file in the same run
  // sends through a stub that skips the action's real local-first writes.
  const realSendMessage = useInboxStore.getState().sendMessage;
  afterEach(() => {
    useInboxStore.setState({ sendMessage: realSendMessage } as any);
  });
  beforeEach(() => {
    sent.length = 0;
    useInboxStore.setState({
      sessions: { [CONV]: { _id: CONV, session_id: CONV, model: "claude-fable-5", effort: "high", message_count: 4 } } as any,
      conversations: {},
      pendingMessages: {},
      sendMessage: ((convId: string, content: string, _images?: string[], clientId?: string) => {
        sent.push({ convId, content, clientId });
      }) as any,
    });
  });

  it("stamps the row locally and sends the switch as a message", async () => {
    await commitModelChange({
      conversationId: CONV,
      agentType: "claude_code",
      current: { model: "claude-fable-5", effort: "high" },
      sel: { model: "opus" },
      blank: false,
      notify: () => {},
    });
    const s = useInboxStore.getState();
    expect((s.sessions[CONV] as any).model).toBe("claude-opus");
    const bubbles = s.pendingMessages[CONV] ?? [];
    expect(bubbles.map((m) => m.content)).toEqual(["/model opus"]);
    expect(bubbles[0]._isOptimistic).toBe(true);
    expect(sent).toEqual([{ convId: CONV, content: "/model opus", clientId: bubbles[0]._clientId }]);
  });

  it("sends the effort command on its own message", async () => {
    await commitModelChange({
      conversationId: CONV,
      agentType: "claude_code",
      current: { model: "claude-fable-5", effort: "high" },
      sel: { effort: "low" },
      blank: false,
      notify: () => {},
    });
    expect((useInboxStore.getState().sessions[CONV] as any).effort).toBe("low");
    expect(sent.map((m) => m.content)).toEqual(["/effort low"]);
  });

  it("reverts the stamp and notifies when no command exists for the choice", async () => {
    const notes: string[] = [];
    await commitModelChange({
      conversationId: CONV,
      agentType: "claude_code",
      current: { model: "claude-fable-5", effort: "high" },
      sel: { model: "menu:Opus (1M context)" },
      blank: false,
      notify: (m) => notes.push(m),
    });
    expect((useInboxStore.getState().sessions[CONV] as any).model).toBe("claude-fable-5");
    expect(sent).toEqual([]);
    expect(notes).toHaveLength(1);
  });
});

describe("model changes for other agents", () => {
  const convId = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const original = useInboxStore.getState().convCommand;
  afterEach(() => useInboxStore.setState({ convCommand: original }));

  it.each(["codex", "opencode", "pi", "grok", "muse"])("uses the session switch command for live %s", async agentType => {
    const commands: unknown[] = [];
    useInboxStore.setState({
      sessions: { [convId]: { _id: convId, model: "old", effort: "high", message_count: 4 } } as any,
      conversations: {},
      pendingMessages: {},
      convCommand: (async (...args: unknown[]) => { commands.push(args); }) as any,
    });
    await commitModelChange({ conversationId: convId, agentType, current: { model: "old" }, sel: { model: "default" }, blank: false, notify: () => {} });
    expect(commands).toEqual([[convId, "switchSessionAgent", { model: "default" }]]);
    expect(useInboxStore.getState().sessions[convId].model).toBeUndefined();
    expect(useInboxStore.getState().pendingMessages[convId]).toBeUndefined();
    expect(modelSwitchMessages(agentType, { model: "default", effort: "high" })).toEqual([]);
  });

  it("restores the previous choice if the switch is rejected", async () => {
    useInboxStore.setState({
      sessions: { [convId]: { _id: convId, model: "gpt-5.6-sol", effort: "high" } } as any,
      conversations: {},
      convCommand: (async () => { throw new Error("Switch rejected"); }) as any,
    });
    const notes: string[] = [];
    await commitModelChange({ conversationId: convId, agentType: "codex", current: { model: "gpt-5.6-sol", effort: "high" }, sel: { model: "gpt-6-astra" }, blank: false, notify: message => notes.push(message) });
    expect(useInboxStore.getState().sessions[convId].model).toBe("gpt-5.6-sol");
    expect(notes).toEqual(["Switch rejected"]);
  });
});

// ct-106887 / eg-6187: the picker decides "blank" from the local row
// (message_count 0), but the server row already has its first message. The
// server refuses reconfigureSession ("Cannot reconfigure session with
// messages") and the dispatch surfaced as a Server Error, reverting the
// user's pick. A pick that loses this race must still reach the running
// session — the live rail (an in-session `/model` message, or
// switchSessionAgent for agents without one) — and never show the refusal.
describe("a blank-session pick that loses the race to the first message", () => {
  const convId = "jx78d176erttrhm5zpsam4w7pn8kmaqv";
  const refusal = () =>
    new Error(
      "[CONVEX M(dispatch:dispatch)] [Request ID: 926b1a8176375ed2] Server Error\n" +
      `Uncaught Error: convCommand reconfigureSession conv=${convId} user=u: Uncaught Error: Cannot reconfigure session with messages`,
    );
  const realConvCommand = useInboxStore.getState().convCommand;
  const realSendMessage = useInboxStore.getState().sendMessage;
  afterEach(() => useInboxStore.setState({ convCommand: realConvCommand, sendMessage: realSendMessage } as any));

  function seed(agentType: string, model: string) {
    const commands: unknown[][] = [];
    const sent: string[] = [];
    useInboxStore.setState({
      sessions: { [convId]: { _id: convId, session_id: convId, agent_type: agentType, model, effort: "high", message_count: 0 } } as any,
      conversations: {},
      pendingMessages: {},
      convCommand: (async (...args: unknown[]) => {
        commands.push(args);
        if (args[1] === "reconfigureSession") throw refusal();
      }) as any,
      sendMessage: ((_c: string, content: string) => { sent.push(content); }) as any,
    });
    return { commands, sent };
  }

  it("claude: the model pick still reaches the session as /model, and the refusal is not shown", async () => {
    const { sent } = seed("claude_code", "claude-fable-5");
    const notes: string[] = [];
    await commitModelChange({
      conversationId: convId,
      agentType: "claude_code",
      current: { model: "claude-fable-5", effort: "high" },
      sel: { model: "opus" },
      blank: true,
      notify: (m) => notes.push(m),
    });
    expect(notes.filter((n) => /Server Error|Cannot reconfigure/.test(n))).toEqual([]);
    expect((useInboxStore.getState().sessions[convId] as any).model).toBe("claude-opus");
    expect(sent).toEqual(["/model opus"]);
  });

  it("codex: the model pick falls through to switchSessionAgent, and the refusal is not shown", async () => {
    const { commands } = seed("codex", "gpt-5.6-sol");
    const notes: string[] = [];
    await commitModelChange({
      conversationId: convId,
      agentType: "codex",
      current: { model: "gpt-5.6-sol", effort: "high" },
      sel: { model: "default" },
      blank: true,
      notify: (m) => notes.push(m),
    });
    expect(notes.filter((n) => /Server Error|Cannot reconfigure/.test(n))).toEqual([]);
    expect(commands.map((c) => c[1])).toContain("switchSessionAgent");
    expect(useInboxStore.getState().sessions[convId].model).toBeUndefined();
  });
});
