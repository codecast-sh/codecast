import { describe, expect, test } from "bun:test";
import { MAX_FOLDER_CHIPS, checkoutMatches, displayPath, expandHome, folderChipList, newFolderPath } from "./folderSearch";

const roots = ["/Users/ada/src/aurora", "/Users/ada/src/codecast", "/Users/ada/src/borealis", "/Users/ada/dev/aurora-old"];

describe("folderSearch", () => {
  test("a checkout no session ran in is found by name, prefix first", () => {
    expect(checkoutMatches(roots, "aur", new Set())).toEqual(["/Users/ada/src/aurora", "/Users/ada/dev/aurora-old"]);
    expect(checkoutMatches(roots, "or", new Set())).toEqual(["/Users/ada/src/aurora", "/Users/ada/src/borealis", "/Users/ada/dev/aurora-old"]);
    expect(checkoutMatches(roots, "aurora", new Set(["/Users/ada/src/aurora"]))).toEqual(["/Users/ada/dev/aurora-old"]);
  });

  test("a new folder goes beside most checkouts", () => {
    expect(newFolderPath("nova", roots, [])).toBe("/Users/ada/src/nova");
    expect(newFolderPath("nova", [], ["/home/bo/work/x"])).toBe("/home/bo/work/nova");
    expect(newFolderPath("nova", [], [])).toBeNull();
    expect(newFolderPath("a/b", roots, [])).toBeNull();
    expect(newFolderPath("..", roots, [])).toBeNull();
  });

  test("~ expands to the machine's home", () => {
    expect(expandHome("~/src/x", roots)).toBe("/Users/ada/src/x");
    expect(expandHome("~/src/x", [])).toBe("~/src/x");
    expect(expandHome("/opt/x", roots)).toBe("/opt/x");
    expect(displayPath("/Users/ada/src/x")).toBe("~/src/x");
  });

  // A chip per folder on an account whose machines report over a thousand
  // folders re-rendered on every tap and froze the new-session sheet.
  describe("folderChipList", () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({ path: `/Users/ada/src/repo-${i}`, suggested: i >= 10 }));

    test("the resting row is the picked folder, then the top of the list, capped", () => {
      const chips = folderChipList(many, [], "", "/Users/ada/src/repo-700");
      expect(chips).toHaveLength(MAX_FOLDER_CHIPS);
      expect(chips[0]).toEqual({ path: "/Users/ada/src/repo-700", label: "repo-700" });
      expect(chips[1]).toEqual({ path: "/Users/ada/src/repo-0", label: "repo-0", dim: false });
      expect(folderChipList(many.slice(0, 3), [], "", "")).toHaveLength(3);
    });

    test("search reaches past the cap, still capped, and keeps its open chip", () => {
      expect(folderChipList(many, [], "repo-1499", "").map((c) => c.label)).toEqual(["repo-1499"]);
      const matches = folderChipList(many, roots, "repo", "");
      expect(matches.filter((c) => !c.custom)).toHaveLength(MAX_FOLDER_CHIPS);
      expect(matches.at(-1)?.label).toBe("create ~/src/repo");
      const typed = folderChipList(many, roots, "~/src/elsewhere", "");
      expect(typed[0]).toEqual({ path: "/Users/ada/src/elsewhere", label: "open ~/src/elsewhere", custom: true });
      const apps = [...Array.from({ length: 30 }, (_, i) => ({ path: `/Users/ada/src/app-${i}` })), { path: "/Users/ada/src/app" }];
      const exact = folderChipList(apps, roots, "app", "");
      expect(exact[0]).toEqual({ path: "/Users/ada/src/app", label: "app", dim: undefined });
      expect(exact.some((c) => c.custom)).toBe(false);
      expect(folderChipList([], roots, "nova", "").at(-1)).toEqual({ path: "/Users/ada/src/nova", label: "create ~/src/nova", custom: true });
    });
  });
});
