import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { applyDispatchFailure } from "../dispatchBinding";
import { commitModelChange } from "../modelSwitch";

// ct-103109: a refused model pick raised two error toasts, one from the
// dispatch failure toast (lastDispatchFailure) and one from commitModelChange's
// own catch, which posted the raw server text. A refused write is reported once,
// in words, never as a Convex error with its request id and stack.
const CONV = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RAW = "[CONVEX M(dispatch:dispatch)] [Request ID: 5b1c0e9d2f] Server Error Uncaught Error: convCommand switchSessionAgent conv=jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa user=kd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa: Uncaught Error: Model gpt-6-astra is not available for this session at switchSessionAgent (../../convex/daemonCommandUtils.ts:401:9) at convCommand (../../convex/dispatch.ts:3254:4)\n  Called by client";

describe("a refused model switch", () => {
  const original = useInboxStore.getState().convCommand;
  let err: ReturnType<typeof spyOn>;
  beforeEach(() => {
    err = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    err.mockRestore();
    useInboxStore.setState({ convCommand: original, lastDispatchFailure: null } as any);
  });

  it.each([
    ["live session", false, "switchSessionAgent"],
    ["blank session", true, "reconfigureSession"],
  ])("is reported once, without server text (%s, %s)", async (_label, blank, _command) => {
    useInboxStore.setState({
      sessions: { [CONV]: { _id: CONV, model: "gpt-5.6-sol", effort: "high", message_count: blank ? 0 : 4 } } as any,
      conversations: {},
      pendingMessages: {},
      lastDispatchFailure: null,
      // What the dispatch engine does with a permanent refusal: run the
      // failure path (which records it for DispatchFailureToast), then hand the
      // same error to the caller.
      convCommand: (async (convId: string, cmd: string, sel: unknown) => {
        const refusal = new Error(RAW);
        applyDispatchFailure("convCommand", refusal, [convId, cmd, sel]);
        throw refusal;
      }) as any,
    } as any);
    const notes: string[] = [];
    await commitModelChange({
      conversationId: CONV, agentType: "codex", current: { model: "gpt-5.6-sol", effort: "high" },
      sel: { model: "gpt-6-astra" }, blank, notify: (m) => notes.push(m),
    });
    const failureToasts = useInboxStore.getState().lastDispatchFailure ? 1 : 0;
    // One toast for one failed action.
    expect(failureToasts + notes.length).toBe(1);
    // Whatever the caller says is in words, not the server's raw error.
    for (const n of notes) expect(n).not.toMatch(/CONVEX|Request ID|convCommand|daemonCommandUtils/);
  });
});
