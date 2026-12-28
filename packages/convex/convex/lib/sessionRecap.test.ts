import { describe, expect, test } from "bun:test";
import { selectRecapLines } from "./sessionRecap";
import { renderAskLine, type AskLine } from "./sessionAsk";

// `cast read --ask` lines carry each message's UTC time; the recap shares the
// renderer, but its prompt names no zone and its bullets reach people in their
// own, so recap lines stay without a clock time.
describe("the recap's lines", () => {
  const line = (n: number): AskLine => ({ line: n, at: Date.UTC(2026, 11, 19, 3, 35), kind: "agent", text: `step ${n}`, tools: [], results: [] });

  test("carry no clock time, where an ask's line does", () => {
    expect(renderAskLine(line(1), false)).toContain("Dec 19 03:35");
    const { text } = selectRecapLines([line(1), line(2)]);
    expect(text).toContain("[msg 1 · agent] step 1");
    expect(text).not.toContain("03:35");
  });
});
