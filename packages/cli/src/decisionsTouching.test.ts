import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { changeEvidence, conversationIdsFromTrailers, parseOldSpans } from "./decisionsTouching";

describe("decisionsTouching", () => {
  test("old-side spans: replaced lines, a pure insertion anchored after its line, new files skipped", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,4 @@ fn",
      "@@ -40,0 +42,2 @@",
      "@@ -7 +9 @@",
      "diff --git a/src/new.ts b/src/new.ts",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,5 @@",
    ].join("\n");
    expect([...parseOldSpans(patch)]).toEqual([["src/a.ts", [[10, 12], [40, 40], [7, 7]]]]);
  });

  test("conversation ids from trailer values", () => {
    const text = "https://codecast.sh/conversation/jx73nf7n75yr54qqcjvssnm6498jcfed\n\nhttps://codecast.sh/conversation/jx73nf7n75yr54qqcjvssnm6498jcfed\n";
    expect(conversationIdsFromTrailers(text)).toEqual(["jx73nf7n75yr54qqcjvssnm6498jcfed"]);
  });
});

describe("a...b with the local a behind its upstream", () => {
  let dir = "";
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (file: string) => {
    fs.writeFileSync(path.join(dir, file), `${file}\n`);
    git("add", file);
    git("commit", "-q", "-m", file);
  };
  const touched = (range: string) => changeEvidence(dir, range).files;

  // main stays at "first" while origin/main moves on by "landed"; feature forks from origin/main.
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-touching-")));
    git("init", "-q", "-b", "main");
    commit("first");
    git("checkout", "-q", "-b", "feature");
    commit("landed");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("remote", "add", "origin", "https://example.com/r.git");
    git("config", "branch.main.remote", "origin");
    git("config", "branch.main.merge", "refs/heads/main");
    commit("mine");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("only the change's own files count, not what landed since the local branch was pulled", () => {
    expect(touched("main...feature")).toEqual(["mine"]);
    expect(touched("origin/main...feature")).toEqual(["mine"]);
  });

  test("a local branch that tracks nothing is measured from origin's branch of its name", () => {
    git("config", "--unset", "branch.main.merge");
    git("config", "--unset", "branch.main.remote");
    expect(touched("main...feature")).toEqual(["mine"]);
  });

  test("a change its upstream already holds is still measured from the local branch", () => {
    git("update-ref", "refs/remotes/origin/main", "feature");
    expect(touched("main...feature").sort()).toEqual(["landed", "mine"]);
  });

  test("a local branch ahead of its upstream, or with none, is the base itself", () => {
    git("branch", "-f", "main", "feature~1");
    git("update-ref", "refs/remotes/origin/main", "feature~2");
    expect(touched("main...feature")).toEqual(["mine"]);
    git("config", "--unset", "branch.main.merge");
    expect(touched("main...feature")).toEqual(["mine"]);
  });
});
