import { expect, test } from "bun:test";
import { getProjectName } from "../chipCounts";

test("folder labels preserve root precedence and trailing-slash handling", () => {
  for (const [root, path, expected] of [
    [undefined, undefined, "unknown"], ["", "/src/project", "project"],
    ["/repo/root", "/other/path", "root"], ["/", "/other/path", "unknown"],
    ["///", undefined, "unknown"], ["relative", undefined, "relative"],
    ["/repo//project///", undefined, "project"], ["/repo/中文/", undefined, "中文"],
  ] as const) expect(getProjectName(root, path)).toBe(expected);
});
