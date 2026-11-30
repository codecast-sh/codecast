import { describe, expect, test } from "bun:test";
import { classifyTmuxLiveness } from "./tmuxLiveness.js";

const composer = "❯ \n  ⏵⏵ bypass permissions on";

describe("classifyTmuxLiveness", () => {
  test("an agent in the pane tree is alive, even when capture-pane got no answer", () => {
    expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane: composer })).toBe(true);
    expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane: null })).toBe(true);
  });

  test("dead only when tmux, ps and the pane all answered", () => {
    expect(classifyTmuxLiveness({ panePid: "gone", agent: null, pane: null })).toBe(false);
    expect(classifyTmuxLiveness({ panePid: 10, agent: "absent", pane: composer })).toBe(false);
    expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane: "" })).toBe(false);
    expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane: "Resume this session with:\nclaude --resume x" })).toBe(false);
  });

  // jx7bsxm9arek, 2026-11-28: the agent's own prose above a live composer read
  // as an exit, the resume was refused because the agent was alive, and the
  // message was held on every retry.
  test("exit words in the agent's transcript above its composer are not an exit", () => {
    const rule = "─".repeat(40);
    for (const prose of [
      "⏺ Three control runs exited within seconds with no results.",
      "⏺ The worker exited with code 1, reading why.",
      "⏺ Go code that calls panic: on bad input, then core dumped.",
    ]) {
      const pane = `${prose}\n\n✻ Worked for 55s\n${rule}\n❯ deploy main\n${rule}\n  ⏵⏵ bypass permissions on`;
      expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane })).toBe(true);
    }
  });

  test("an exit printed below the last composer still counts", () => {
    const pane = `${"─".repeat(40)}\n❯ \n${"─".repeat(40)}\nResume this session with:\nclaude --resume x\n$ `;
    expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane })).toBe(false);
    expect(classifyTmuxLiveness({ panePid: 10, agent: 11, pane: "❯ \nzsh: segmentation\nSegmentation fault: 11" })).toBe(false);
  });

  // jx751p3, 2026-11-08, load 700: a list-panes or ps timeout read as dead
  // dropped a live session's tmux target and sent delivery to AppleScript.
  test("a probe with no answer is unknown, not dead", () => {
    expect(classifyTmuxLiveness({ panePid: null, agent: null, pane: null })).toBeNull();
    expect(classifyTmuxLiveness({ panePid: 10, agent: null, pane: composer })).toBeNull();
    expect(classifyTmuxLiveness({ panePid: 10, agent: null, pane: null })).toBeNull();
  });
});
