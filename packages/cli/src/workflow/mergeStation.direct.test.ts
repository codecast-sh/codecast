import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { T, setup } from "./mergeStation.testkit";

// `cast ship land`: the Merge station with no pull request, a direct repository's ship command. It lands the commit
// the run checked as a fast forward of main, rebased onto whatever main gained meanwhile, under the same lease,
// interaction judgement and before-merge steps as a pull request's merge, and with --ci runs CI on exactly the
// landing commit before anything deploys or lands.

describe("cast ship land", () => {
  test("the checked commit lands as a fast forward of main, with no pull request, CI file or review file", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head);
      expect(r).toEqual({ code: 0, line: head });
      expect(s.originMain()).toBe(head);
      expect(s.gh().calls).toEqual([]);
      expect(JSON.parse(readFileSync(join(s.runDir, "merge.json"), "utf-8"))).toEqual({ sha: head, pr: null, url: `https://github.com/o/r/commit/${head}` });
      expect(s.posts.map((p) => p.path)).not.toContain("/cli/line/merge/check");
      expect(s.posts.find((p) => p.path === "/cli/line/merge/record")!.body).toMatchObject({ sha: head, into: "main" });
    } finally { s.done(); }
  }, T);

  test("main gained an unrelated commit since the check: the change goes onto it and lands, history flat", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const theirs = s.advanceMain("other.txt", "theirs\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(r.line).not.toBe(head);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.work, "fetch", "-q", "origin")).toBe("");
      expect(s.git(s.work, "rev-parse", `${r.line}^`)).toBe(theirs);
      expect(s.git(s.work, "show", `${r.line}:feature.txt`)).toBe("new");
    } finally { s.done(); }
  }, T);

  test("main changed the same lines and a model judges the changes interact: check again (exit 3), nothing pushed", async () => {
    const s = setup();
    try {
      const head = s.branch("shared.txt", s.numbered(40, [5, "ours"]));
      const before = s.advanceMain("shared.txt", s.numbered(40, [30, "theirs"]));
      s.answers["/cli/model/call"] = () => ({ ok: true, json: { interact: true, why: "both rename the same helper" } });
      const r = await s.land(head);
      expect(r.code).toBe(3);
      expect(r.line).toContain("both rename the same helper");
      expect(r.line).toContain("checked again");
      expect(s.originMain()).toBe(before);
      expect(s.originBranch()).toBe(head);
    } finally { s.done(); }
  }, T);

  test("a before-merge step goes out from the rebased tree before main moves, and its target is recorded at the landed sha", async () => {
    const s = setup();
    try {
      s.profile(`git merge-base --is-ancestor origin/main HEAD && git rev-parse HEAD > ${join(s.root, "deployed")}`);
      const head = s.branch("api/route.ts", "export {}\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(readFileSync(join(s.root, "deployed"), "utf-8").trim()).toBe(r.line);
      const pass = s.posts.find((p) => p.path === "/cli/deploys/ship-pass")!.body;
      expect(pass).toMatchObject({ pushed: r.line, deploys: [{ name: "convex", ok: true, target: "backend" }] });
    } finally { s.done(); }
  }, T);

  test("a failing before-merge step lands nothing (exit 2)", async () => {
    const s = setup();
    try {
      s.profile("echo 'typecheck failed' >&2; exit 4");
      const main = s.main();
      const head = s.branch("api/route.ts", "export {}\n");
      const r = await s.land(head);
      expect(r.code).toBe(2);
      expect(r.line).toContain("before-merge step convex failed");
      expect(s.originMain()).toBe(main);
    } finally { s.done(); }
  }, T);

  test("a commit main already holds is landed: exit 0 with its sha, nothing pushed again", async () => {
    const s = setup();
    try {
      const head = s.main();
      const r = await s.land(head);
      expect(r).toEqual({ code: 0, line: head });
      expect(s.posts.map((p) => p.path)).not.toContain("/cli/repo-lease");
    } finally { s.done(); }
  }, T);

  test("--ci: the workflow runs on exactly the landing commit, then it lands and the landing branch is gone", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      s.advanceMain("other.txt", "theirs\n");
      const r = await s.land(head, { ci: "ci.yml" });
      expect(r.code).toBe(0);
      expect(s.gh().ciRuns).toEqual([{ ref: "codecast/land/run_1", sha: r.line }]);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.root, "--git-dir", s.origin, "branch", "--list", "codecast/land/*")).toBe("");
    } finally { s.done(); }
  }, T);

  test("--ci red: exit 7 with a brief naming the failed job and its log, and main stays where it was", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      s.ciEnds("failure");
      const r = await s.land(head, { ci: "ci.yml" });
      expect(r.code).toBe(7);
      expect(r.line).toContain("Failed jobs: test");
      expect(r.line).toContain("expected 1 to be 2");
      expect(s.originMain()).toBe(main);
    } finally { s.done(); }
  }, T);

  test("--ci before any before-merge step: a red landing commit deploys nothing", async () => {
    const s = setup();
    try {
      s.profile(`touch ${join(s.root, "deployed")}`);
      const head = s.branch("api/route.ts", "export {}\n");
      s.ciEnds("failure");
      const r = await s.land(head, { ci: "ci.yml" });
      expect(r.code).toBe(7);
      expect(() => readFileSync(join(s.root, "deployed"))).toThrow();
    } finally { s.done(); }
  }, T);

  test("no commit to land refuses (exit 2)", async () => {
    const s = setup();
    try {
      expect((await s.land("")).code).toBe(2);
      expect((await s.land("abc")).line).toContain("not a full sha");
    } finally { s.done(); }
  }, T);
});
