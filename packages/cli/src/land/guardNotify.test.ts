import { describe, expect, test } from "bun:test";
import { guardMatches, guardNotices } from "./guardNotify.js";

describe("guardMatches", () => {
  test("a trailing slash guards a directory, a glob its matches, a plain path itself and what lies under it", () => {
    expect(guardMatches("prompts/v2/", "prompts/v2/web.njk")).toBe(true);
    expect(guardMatches("prompts/v2/", "prompts/v2.njk")).toBe(false);
    expect(guardMatches("fixtures/**/*.json", "fixtures/a/b.json")).toBe(true);
    expect(guardMatches("fixtures/**/*.json", "fixtures/a/b.ts")).toBe(false);
    expect(guardMatches("lib/run.ts", "lib/run.ts")).toBe(true);
    expect(guardMatches("lib/run.ts", "lib/run.tsx")).toBe(false);
    expect(guardMatches("lib", "lib/run.ts")).toBe(true);
  });
});

describe("guardNotices", () => {
  const commit = (sha: string, files: string[]) => ({ sha, subject: `s ${sha}`, files, sessions: ["jx7aaaa"] });
  test("one notice per commit and role, with only that role's files; two rules for one role merge", () => {
    const rules = [{ role: "prompting", paths: ["prompts/"] }, { role: "prompting", paths: ["budget.json"] }, { role: "eng", paths: ["api/"] }];
    const notices = guardNotices(rules, [commit("a", ["prompts/x", "budget.json", "readme"]), commit("b", ["readme"]), commit("c", ["api/q", "prompts/y"])]);
    expect(notices.map((n) => [n.sha, n.role, n.files])).toEqual([
      ["a", "prompting", ["budget.json", "prompts/x"]],
      ["c", "prompting", ["prompts/y"]],
      ["c", "eng", ["api/q"]],
    ]);
  });
});

describe("checkoutWorkspaceArgs", () => {
  const rules = [{ path_prefix: "/Users/a/src/app", repository: "org/app", team_id: "team_app", private: false }];
  const post = async (route: string) => {
    if (route === "/cli/teams/projects") return { projects: [], mappings: rules };
    if (route === "/cli/workflows/workspace-facts") return null;
    throw new Error(route);
  };
  test("a clone on another machine reads the team whose folder rule names its repository", async () => {
    const { checkoutWorkspaceArgs } = await import("./guardNotify.js");
    expect(await checkoutWorkspaceArgs(post, "/home/u/src/app", async () => ({ root: "/home/u/src/app", repository: "org/app" }))).toEqual({ team_id: "team_app" });
  });
  test("a checkout no rule covers reads as session start would, never the active team", async () => {
    const { checkoutWorkspaceArgs } = await import("./guardNotify.js");
    expect(await checkoutWorkspaceArgs(post, "/home/u/src/other", async () => ({ root: "/home/u/src/other", repository: "org/other" }))).toEqual({});
  });
});
