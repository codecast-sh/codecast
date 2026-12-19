import { describe, test, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawnSync } from "child_process";
import { depsChangedBetween, fileDepDirs, reinstallWorkspace } from "./reinstall.js";

// Every test drives real git in a temp repo: well under a second on an idle machine, past bun's 5s default on a
// loaded Mac (6-7s at load 396), where the timeout kills the git still running and the next call fails.
setDefaultTimeout(30_000);

// What makes an install on one commit stale on another (the rule run/runnerSlots.ts keys warm trees by), and the
// install step `cast ws install` runs. The rebase station's own tests drive it end to end (rebaseStation.test.ts).
describe("cast ws install", () => {
  let repo: string;
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), text);
    }
    git("add", "-A");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "cast-ws-install-"));
    git("init", "-q", "-b", "main");
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  test("a lockfile names its file: folders inside the repo, never outside it", () => {
    expect(fileDepDirs(`"a": ["a@file:platform/a"], "b": ["b@file:./vendor/b/"], "c": ["c@file:../outside"]`)).toEqual(["platform/a", "vendor/b"]);
  });

  test("the default inputs: a lockfile, the root package.json, patches/, and a file: folder the lockfile names", () => {
    const base = commit({ "bun.lock": `"e": ["e@file:platform/e"]\n`, "platform/e/index.ts": "1\n", "src/a.ts": "1\n" });
    expect(depsChangedBetween(repo, base, commit({ "src/a.ts": "2\n", "packages/web/package.json": "{}\n" }))).toBeUndefined();
    for (const f of ["platform/e/index.ts", "package.json", "patches/x.patch", "bun.lock"]) {
      const from = git("rev-parse", "HEAD");
      expect(depsChangedBetween(repo, from, commit({ [f]: `${f} changed\n` }))).toBe(f);
    }
  });

  test("[run] deps_key replaces the default inputs", () => {
    const base = commit({ "bun.lock": "1\n", "Cargo.lock": "1\n" });
    expect(depsChangedBetween(repo, base, commit({ "bun.lock": "2\n" }), ["Cargo.lock", "crates/**"])).toBeUndefined();
    const from = git("rev-parse", "HEAD");
    expect(depsChangedBetween(repo, from, commit({ "crates/x/Cargo.toml": "1\n" }), ["Cargo.lock", "crates/**"])).toBe("crates/x/Cargo.toml");
  });

  test("runs the manifest's install only, and only when its inputs changed since the commit given", async () => {
    const log = path.join(repo, "ran.txt");
    const base = commit({ ".codecast/workspace.toml": `[setup]\ninstall = ["echo install >> ran.txt"]\ngenerate = ["echo generate >> ran.txt"]\n`, "bun.lock": "1\n" });
    expect(await reinstallWorkspace(repo, { since: base, stream: null })).toEqual({ ran: false, why: "unchanged" });
    commit({ "bun.lock": "2\n" });
    expect(await reinstallWorkspace(repo, { since: base, stream: null })).toMatchObject({ ran: true, changed: "bun.lock" });
    expect(fs.readFileSync(log, "utf-8")).toBe("install\n");
  });

  // With no manifest the install is what the project detects (bun install beside a bun.lock); here there is none.
  test("a repository with no install step runs nothing", async () => {
    commit({ "README.md": "1\n" });
    expect(await reinstallWorkspace(repo, { stream: null })).toEqual({ ran: false, why: "no install step" });
  });
});
