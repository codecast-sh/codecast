import { describe, expect, test } from "bun:test";
import { headOfRun, rebasePath } from "./shipCover";

describe("the commits a run stands at", () => {
  test("the newest report names the head, and a run that reported none has none", () => {
    expect(headOfRun({})).toBeUndefined();
    expect(headOfRun({ pr: { repository: "o/r", number: 1, first_head_sha: "a", head_sha: "b", at: 2 }, review_verdict: { node_id: "review", verdict: "ship", head_sha: "a", at: 1, attempt: 0 }, station_rebases: [{ from: "b", to: "c", at: 3, attempt: 0 }] })).toBe("c");
  });

  test("a path follows recorded rebases only, past a fork two runs made and round a loop", () => {
    const links = [{ from: "a", to: "x" }, { from: "a", to: "b" }, { from: "b", to: "a" }, { from: "b", to: "c" }];
    expect(rebasePath(links, "a", "c")).toEqual([{ from: "a", to: "b" }, { from: "b", to: "c" }]);
    expect(rebasePath(links, "a", "a")).toEqual([]);
    expect(rebasePath(links, "x", "c")).toBeNull();
  });
});
