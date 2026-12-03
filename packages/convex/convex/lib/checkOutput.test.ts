import { describe, expect, test } from "bun:test";
import { CHECK_OUTPUT_MAX, checkOutput } from "./gitRefs";

describe("checkOutput keeps what a failed check run found", () => {
  test("a failed run keeps its title, summary and text", () => {
    expect(checkOutput({ conclusion: "failure", output: { title: "1 finding", summary: "bad", text: "detail", annotations_count: 1 } }))
      .toEqual({ title: "1 finding", summary: "bad", text: "detail" });
  });

  test("a passing, running or silent run keeps nothing", () => {
    expect(checkOutput({ conclusion: "success", output: { summary: "fine" } })).toBeUndefined();
    expect(checkOutput({ conclusion: null, output: { summary: "working" } })).toBeUndefined();
    expect(checkOutput({ conclusion: "failure", output: { title: null, summary: "  " } })).toBeUndefined();
  });

  test("a long summary is capped", () => {
    const kept = checkOutput({ conclusion: "failure", output: { summary: "x".repeat(CHECK_OUTPUT_MAX.summary + 50) } });
    expect(kept?.summary?.length).toBeLessThan(CHECK_OUTPUT_MAX.summary + 5);
  });
});
