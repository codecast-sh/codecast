// A landing run tests only the repository's own branches: a sha the mirror can fetch from origin but that is not on
// the named branch (a fork's head GitHub serves through the parent) is refused before anything runs. Real git repos in
// a temp dir; flock is shimmed where the machine has none (macOS), since the check only needs it to wait its turn.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { innerUnit, landingRefusal } from "./command.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-branch-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
const origin = path.join(dir, "origin");
const mirror = path.join(dir, "mirror.git");
let onBranch = "", nested = "", forkHead = "";
const savedPath = process.env.PATH;

beforeAll(() => {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "flock"), "#!/bin/sh\nshift\nexec \"$@\"\n", { mode: 0o755 });
  process.env.PATH = `${savedPath}:${bin}`;
  fs.mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  git(origin, "checkout", "-q", "-b", "ana/feature");
  git(origin, "commit", "-q", "--allow-empty", "-m", "feature");
  onBranch = git(origin, "rev-parse", "HEAD");
  git(origin, "commit", "-q", "--allow-empty", "-m", "feature, later");
  // A fork's head: fetchable from origin by sha, on none of its branches.
  git(origin, "checkout", "-q", "--detach", "main");
  git(origin, "commit", "-q", "--allow-empty", "-m", "from a fork");
  forkHead = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/7/head", forkHead);
  git(origin, "checkout", "-q", "main");
  execFileSync("git", ["clone", "-q", "--bare", origin, mirror]);
  git(mirror, "fetch", "-q", "origin", "+refs/pull/7/head:refs/pull/7/head");
});
afterAll(() => {
  process.env.PATH = savedPath;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a landing run's sha must be on its branch", () => {
  test("a commit on the branch passes, even after the branch moved on", () => {
    expect(landingRefusal(mirror, "ana/feature", onBranch)).toBeNull();
  });

  test("a fork's head the mirror holds is refused", () => {
    expect(landingRefusal(mirror, "ana/feature", forkHead)?.why).toContain("is not on the repository's branch ana/feature");
    expect(landingRefusal(mirror, "ana/feature", forkHead)?.gone).toBeUndefined();
  });

  test("a branch the repository lacks is gone (its landing landed or was dropped); a name that is not one is refused", () => {
    expect(landingRefusal(mirror, "nobody/here", onBranch)).toEqual({ why: "the repository has no branch nobody/here", gone: true });
    expect(landingRefusal(mirror, "--upload-pack=x", onBranch)?.why).toContain("is not a branch name");
  });

  test("a branch nested under one this host tested before still passes, and the reverse (no ref is left behind)", () => {
    git(origin, "checkout", "-q", "-b", "lee", "main");
    git(origin, "commit", "-q", "--allow-empty", "-m", "lee");
    const short = git(origin, "rev-parse", "HEAD"); // a fetch into a named ref here would block `lee/x` below
    expect(landingRefusal(mirror, "lee", short)).toBeNull();
    // `lee` and `lee/x` cannot both exist on origin, so delete one to make the other, as a repository would over time.
    git(origin, "checkout", "-q", "main");
    git(origin, "branch", "-q", "-D", "lee");
    git(origin, "checkout", "-q", "-b", "lee/x", "main");
    git(origin, "commit", "-q", "--allow-empty", "-m", "lee/x");
    nested = git(origin, "rev-parse", "HEAD");
    git(origin, "checkout", "-q", "main");
    expect(landingRefusal(mirror, "lee/x", nested)).toBeNull();
    expect(git(mirror, "for-each-ref", "refs/ownci/landing")).toBe("");
  });

  test("a fork's head the server cleared passes on its pull request alone; one replaced since is gone", () => {
    expect(landingRefusal(mirror, "ana/feature", forkHead, 7)).toBeNull();
    expect(landingRefusal(mirror, "ana/feature", onBranch, 7)).toEqual({ why: expect.stringContaining("no longer on pull request #7"), gone: true });
    expect(landingRefusal(mirror, "ana/feature", forkHead, 8)).toEqual({ why: expect.stringContaining("no longer on pull request #8"), gone: true });
  });

  test("a fetch that fails for another reason throws: that run is infra, not refused", () => {
    expect(() => landingRefusal(path.join(dir, "no-such-mirror.git"), "ana/feature", onBranch)).toThrow("fetching branch ana/feature");
  });
});

test("the root half of a run never updates cast, which would leave the host's binary root's and never updated again", () => {
  const unit = innerUnit("abc-1", "/out");
  expect(unit).toContain("--setenv=CODECAST_NO_AUTO_UPDATE=1");
  expect(unit).toContain("--unit=ownci-abc-1");
});
