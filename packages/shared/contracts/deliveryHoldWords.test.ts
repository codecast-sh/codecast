import { describe, expect, test } from "bun:test";
import { unreachableTerminalHoldReason, SDK_QUESTION_HOLD_REASON } from "./deliveryHold";
import { describeHold } from "./deliveryHoldWords";

// The reasons are the daemon's own sentences, older versions' included.
describe("describeHold", () => {
  test.each([
    ["antigravity is not installed on this machine; start the conversation again to send it", "Antigravity isn't installed", "switch_agent"],
    ["its folder /private/var/folders/v1/x/T/card is not on this machine", "Its folder is missing", "move"],
    ["Claude is signed out on this machine", "Claude is signed out", "machine"],
    ["this machine's disk is full", "Disk is full", "machine"],
    ["resuming this session keeps failing", "Its session won't start", "restart"],
    ["Claude stops while it is starting", "Its session won't start", "restart"],
    ["no grok session to resume on this machine; start the conversation again to send it", "Its session won't start", "restart"],
    ["waiting for a human answer in the terminal", "Its terminal is waiting for an answer", "answer"],
    [SDK_QUESTION_HOLD_REASON, "Its terminal is waiting for an answer", "answer"],
    ["waiting for terminal input confirmation", "Its terminal hasn't taken it yet", null],
    ["it runs only in its worktree session-sx7fm9, which a delivery cannot make; start the conversation again to send it", "Its worktree is missing", "restart"],
    ["waiting for the agent's turn to end: a slash command sent mid-turn would not run", "Waits for the turn to end", null],
    [unreachableTerminalHoldReason("Alacritty"), "Codecast can't type into Alacritty", null],
  ] as const)("%s", (reason, label, fix) => {
    expect(describeHold(reason)).toMatchObject({ label, fix });
  });

  test("a terminal that never took the message offers a restart, and no other hold changes", () => {
    expect(describeHold("waiting for terminal input confirmation", true)).toMatchObject({ label: "Its terminal hasn't taken it yet", fix: "restart" });
    expect(describeHold("this machine's disk is full", true).fix).toBe("machine");
  });

  test("a reason no rule knows is said in the daemon's words, up to its first clause", () => {
    expect(describeHold("another process runs it; held until it ends")).toEqual({ label: "Another process runs it", fix: null, onMachine: false });
  });
});
