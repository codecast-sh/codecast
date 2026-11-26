import { describe, expect, test } from "bun:test";
import { ridesLead, triageFactsOf } from "./liveTriage";

describe("live triage adapter", () => {
  test("a row filed under its lead's bucket rides it", () => {
    expect(ridesLead({ bucket: "dormant", work_state: "needs_input" })).toBe(true);
    expect(ridesLead({ bucket: "needs_input", work_state: "needs_input" })).toBe(false);
    expect(ridesLead({ bucket: "questions", work_state: "needs_input" })).toBe(false);
    expect(ridesLead({ bucket: "pinned", work_state: "done" })).toBe(false);
  });

  test("pinned reads the inbox pin stamp, the one placement reads", () => {
    const now = 1_800_000_000_000;
    const row = { _id: "a", updated_at: now, message_count: 3, is_pinned: true } as any;
    expect(triageFactsOf(row, now, false).pinned).toBe(false);
    expect(triageFactsOf({ ...row, inbox_pinned_at: now - 1 }, now, false).pinned).toBe(true);
  });
});
