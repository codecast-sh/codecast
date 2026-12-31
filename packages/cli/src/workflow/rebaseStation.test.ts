import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawnSync } from "child_process";
import { expandScriptVars } from "./runner.js";
import { extractJsonOutput } from "./condition.js";

// The line's rebase station (templates/line/rebase.sh) against real
// repositories: an origin, the run's worktree on its branch, and a fake
// `cast` that answers `ws path` and records what the run says of its work.

const SCRIPT = fs.readFileSync(path.join(import.meta.dir, "templates/line/rebase.sh"), "utf-8");
const SHIP = fs.readFileSync(path.join(import.meta.dir, "templates/line/ship.sh"), "utf-8");
const LANDED = path.join(import.meta.dir, "landed.ts");

describe("line rebase station", () => {
  let root: string;
  let origin: string;
  let work: string;
  let bin: string;
  let comments: string;

  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const commit = (cwd: string, file: string, text: string, msg: string) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", msg);
  };
  // Main moves in a second clone and is pushed, the way other people's work lands.
  const landOnMain = (file: string, text: string, msg: string) => {
    const other = path.join(root, `other-${Math.random().toString(36).slice(2, 8)}`);
    git(root, "clone", "-q", origin, other);
    commit(other, file, text, msg);
    git(other, "push", "-q", "origin", "main");
  };
  const station = (check = "true", more: Record<string, string> = {}) => {
    const context: Record<string, string> = {
      worktree: "line-ct-1", branch: "codecast/line-ct-1", default_branch: "main", task_id: "ct-1", run_id: "run1",
      run_dir: path.join(root, "run"), "line.commands.check": check, ...more,
    };
    const r = spawnSync("bash", ["-c", expandScriptVars(SCRIPT, context)], {
      cwd: work, encoding: "utf-8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    // Read the answer the way the runner does (recordNodeOutput): the whole stdout is the JSON.
    return { code: r.status, json: extractJsonOutput(r.stdout) as any, comments: fs.existsSync(comments) ? fs.readFileSync(comments, "utf-8") : "" };
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-rebase-station-"));
    origin = path.join(root, "origin.git");
    work = path.join(root, "work");
    bin = path.join(root, "bin");
    comments = path.join(root, "comments.txt");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, work);
    commit(work, "intro.txt", "say who offers what\n", "base");
    commit(work, "other.txt", "x\n", "base 2");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-qb", "codecast/line-ct-1");
    commit(work, "intro.txt", "say which side offers what to whom\n", "fix(ct-1): the intro names who offers what");
    git(work, "push", "-q", "origin", "codecast/line-ct-1");
    fs.mkdirSync(bin);
    // The real `cast flow set-back` check.
    fs.writeFileSync(path.join(root, "set-back.ts"), `import { defaultExec, setBackLine } from ${JSON.stringify(path.join(import.meta.dir, "../lineMerge.ts"))};
const [, branch, , into] = process.argv.slice(2);
const line = setBackLine(defaultExec, process.cwd(), { branch, into, onto: "origin/" + into, tip: "HEAD" });
if (line) { console.log(line); process.exit(5); }
`);
    fs.writeFileSync(path.join(bin, "cast"), `#!/bin/bash
if [ "$1 $2" = "ws path" ]; then echo "${work}"; exit 0; fi
if [ "$1 $2" = "ws free-index" ]; then exec bun "${root}/free-index.ts" "$3"; fi
if [ "$1 $2" = "flow note" ]; then printf '%s\\n' "$3" >> "${comments}"; echo "Noted on ct-1"; exit 0; fi
if [ "$1 $2" = "ci gate" ]; then [ -f "${root}/gate-on" ] && { printf '{\\n  "repository": "o/r",\\n  "name": "codecast-ci",\\n  "on": true\\n}\\n'; exit 0; }; printf '{\\n  "repository": "o/r",\\n  "on": false\\n}\\n'; exit 0; fi
if [ "$1 $2" = "flow set-back" ]; then shift 2; exec bun "${root}/set-back.ts" "$@"; fi
if [ "$1 $2" = "flow landed" ]; then printf '%s\\n' "$@" > "${root}/landed-args"; [ -n "$REAL_LANDED" ] && { shift 2; exec bun "${root}/landed-shim.ts" "$@"; }; exit 0; fi
exit 1
`, { mode: 0o755 });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  // The real `cast flow landed` check, without the server: the fake cast runs it when REAL_LANDED is set.
  const shim = () => fs.writeFileSync(path.join(root, "landed-shim.ts"), `import { runLanded } from ${JSON.stringify(LANDED)};
const a = process.argv.slice(2); const o: Record<string, string> = {};
for (let i = 0; i < a.length; i += 2) o[a[i].replace(/^--/, "")] = a[i + 1];
process.exit(await runLanded(process.cwd(), o as any));
`);
  // ship.sh as the runner runs it, with the project's ship command.
  const ship = (command: string) => {
    shim();
    const context: Record<string, string> = {
      worktree: "line-ct-1", branch: "codecast/line-ct-1", default_branch: "main", task_id: "ct-1", run_id: "run1",
      run_dir: path.join(root, "run"), "line.commands.ship": command,
    };
    const r = spawnSync("bash", ["-c", expandScriptVars(SHIP, context)], {
      cwd: work, encoding: "utf-8",
      env: { ...process.env, REAL_LANDED: "1", PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const mergeSha = () => JSON.parse(fs.readFileSync(path.join(root, "run", "merge.json"), "utf-8")).sha;

  // A fast-forward lands the branch as itself, so its fork from main is its own tip afterwards: Land reads the fork
  // before landing and keeps it, and a later rebase that finds the change already landed starts from that.
  test("a fast-forward landing writes the branch tip to merge.json from Land and again from a later already-landed rebase", () => {
    const tip = git(work, "rev-parse", "HEAD");
    const before = git(work, "rev-parse", "origin/main");
    const landed = ship("git push -q origin HEAD:main");
    expect(landed.code).toBe(0);
    expect(mergeSha()).toBe(tip);
    expect(fs.readFileSync(path.join(root, "run", "since"), "utf-8").trim()).toBe(before);
    // The rebase station reads the environment this process has.
    process.env.REAL_LANDED = "1";
    try {
      const again = station();
      expect(again.json).toMatchObject({ rebased: true, landed: true });
      expect(mergeSha()).toBe(tip);
      // With no fork kept and no frozen change, nothing says this tip on main is the change: no merge.json.
      fs.rmSync(path.join(root, "run", "since"));
      station();
      expect(fs.existsSync(path.join(root, "run", "merge.json"))).toBe(false);
    } finally {
      delete process.env.REAL_LANDED;
    }
  });

  // A branch with no commit of its own sits on an old main commit: nothing of it is left to ship, and nothing says
  // its tip is the change, so no merge.json is written and Deploy says nothing was merged.
  test("a branch with no commit of its own is never written as landed", () => {
    git(work, "reset", "-q", "--hard", "origin/main");
    git(work, "push", "-q", "-f", "origin", "codecast/line-ct-1");
    const r = station();
    expect(r.json).toMatchObject({ rebased: true, landed: true });
    expect(fs.existsSync(path.join(root, "landed-args"))).toBe(false);
    expect(fs.existsSync(path.join(root, "run", "merge.json"))).toBe(false);
  });

  // A worktree made again, or reset onto main, has nothing to replay while the branch on origin still holds the
  // change; reading that as landed sent a run to Live with nothing of its change on main (ct-112910, 2026-12-17).
  test("a worktree that lost the change's commits is not landed while the branch on origin still holds them", () => {
    git(work, "reset", "-q", "--hard", "origin/main");
    const r = station();
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toContain("does not hold the change");
    expect(r.comments).toContain("Nothing was landed");
    expect(fs.existsSync(path.join(root, "landed-args"))).toBe(false);
    expect(fs.existsSync(path.join(root, "run", "merge.json"))).toBe(false);
  });

  // A two-commit branch squash-merged after main edited the same file: no one main commit matches either branch commit
  // by patch, and no main commit's file equals the branch's. The worktree had commits the rebase dropped: landed.
  test("a multi-commit change squash-merged onto main, after main edited the same file, is landed", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    landOnMain("a.txt", lines.join("\n") + "\n", "a.txt");
    git(work, "fetch", "-q", "origin");
    git(work, "reset", "-q", "--hard", "origin/main");
    const one = ["line 1, edited by the change", ...lines.slice(1)];
    commit(work, "a.txt", one.join("\n") + "\n", "fix(ct-1): first part");
    const two = [...one.slice(0, 5), "line 6, edited by the change", ...one.slice(6)];
    commit(work, "a.txt", two.join("\n") + "\n", "fix(ct-1): second part");
    git(work, "push", "-q", "-f", "origin", "codecast/line-ct-1");
    landOnMain("a.txt", [...lines.slice(0, 11), "line 12, edited on main"].join("\n") + "\n", "someone else edits a.txt");
    const other = path.join(root, "squasher");
    git(root, "clone", "-q", origin, other);
    git(other, "fetch", "-q", "origin", "codecast/line-ct-1");
    git(other, "merge", "-q", "--squash", "FETCH_HEAD");
    git(other, "commit", "-qm", "fix(ct-1): squashed");
    git(other, "push", "-q", "origin", "main");
    const r = station();
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: true });
  });

  // Landed by a cherry-pick after main edited the same file: main carries the change under another sha, and no main
  // commit's file equals the branch's, so the patch on main is what says it landed.
  test("a change main carries under another sha, after main edited the same file, is landed", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    landOnMain("a.txt", lines.join("\n") + "\n", "a.txt");
    git(work, "fetch", "-q", "origin");
    git(work, "reset", "-q", "--hard", "origin/main");
    commit(work, "a.txt", ["line 1, edited by the change", ...lines.slice(1)].join("\n") + "\n", "fix(ct-1): edit a.txt");
    git(work, "push", "-q", "-f", "origin", "codecast/line-ct-1");
    const change = git(work, "rev-parse", "HEAD");
    landOnMain("a.txt", [...lines.slice(0, 11), "line 12, edited on main"].join("\n") + "\n", "someone else edits a.txt");
    const other = path.join(root, "picker");
    git(root, "clone", "-q", origin, other);
    git(other, "fetch", "-q", "origin", "codecast/line-ct-1");
    git(other, "cherry-pick", change);
    git(other, "push", "-q", "origin", "main");
    const r = station();
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: true });
  });

  test("with no fork kept by Land, the commit the run froze the change on says where it started", () => {
    const start = git(work, "rev-parse", "HEAD~1");
    fs.mkdirSync(path.join(root, "run"), { recursive: true });
    fs.writeFileSync(path.join(root, "run", "change.json"), JSON.stringify({ source: "session", base: start, tip: "x", branch: "codecast/line-ct-1", worktree: "line-ct-1", paths: ["intro.txt"] }, null, 2));
    git(work, "push", "-q", "origin", "HEAD:main");
    shim();
    process.env.REAL_LANDED = "1";
    try {
      station();
    } finally {
      delete process.env.REAL_LANDED;
    }
    expect(fs.readFileSync(path.join(root, "landed-args"), "utf-8")).toContain(`--since\n${start}\n`);
    expect(mergeSha()).toBe(git(work, "rev-parse", "HEAD"));
  });

  test("a land command that exits 0 with nothing on main ends Land at Not merged", () => {
    const r = ship("echo applied to a working tree");
    expect(r.code).toBe(1);
    expect(r.out).toContain("Land reported success but codecast/line-ct-1 is not on main: nothing was merged");
    expect(fs.existsSync(path.join(root, "run", "merge.json"))).toBe(false);
  });

  test("a branch the default branch moved under is rebased, checked, and goes on to ship", () => {
    landOnMain("other.txt", "y\n", "someone else's change");
    const r = station("test \"$(cat other.txt)\" = y");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: false });
    expect(git(work, "rev-list", "--count", "HEAD..origin/main")).toBe("0");
    // The remote branch the ship command lands follows the rebase.
    git(work, "fetch", "-q", "origin");
    expect(git(work, "rev-parse", "origin/codecast/line-ct-1")).toBe(git(work, "rev-parse", "HEAD"));
  });

  test("a change that sets main's recent work back stops here, before the line, and names the commit; one that says it reverts it goes on", () => {
    landOnMain("other.txt", "y\n", "someone else's change");
    git(work, "pull", "-q", "--rebase", "origin", "main");
    const theirs = git(work, "rev-parse", "origin/main");
    commit(work, "other.txt", "x\n", "tidy");
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("third.txt", "z\n", "main moves again");
    const r = station();
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toContain("would set back what main changed after it was built: other.txt from");
    expect(r.json.why).toContain(`This reverts commit ${theirs}.`);
    expect(r.comments).toContain("The branch is as it was.");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(git(work, "status", "--porcelain")).toBe("");

    git(work, "commit", "-q", "--amend", "-m", `tidy\n\nThis reverts commit ${theirs}.`);
    expect(station()).toMatchObject({ code: 0, json: { rebased: true, landed: false } });
  });

  test("a rebase that conflicts goes back to implement with the conflict on the task, the branch untouched", () => {
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("intro.txt", "something else entirely\n", "a conflicting change");
    const r = station();
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toContain("intro.txt");
    expect(r.comments).toContain("conflicted in intro.txt");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(git(work, "status", "--porcelain")).toBe("");
  });

  test("a change already on the default branch is not shipped twice: it goes on to watch", () => {
    // Landed by hand in a commit that carried more than the change, so its patch differs.
    landOnMain("other.txt", "y\n", "someone else's change");
    const other = path.join(root, "hand");
    git(root, "clone", "-q", origin, other);
    fs.writeFileSync(path.join(other, "intro.txt"), "say which side offers what to whom\n");
    fs.writeFileSync(path.join(other, "extra.txt"), "more\n");
    git(other, "add", "-A");
    git(other, "commit", "-qm", "fix(ct-1): landed by hand, with more");
    git(other, "push", "-q", "origin", "main");
    landOnMain("other.txt", "z\n", "a later change");
    const landed = git(origin, "rev-parse", "main~1");
    const r = station();
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: true });
    expect(r.json.why).toContain(landed.slice(0, 10));
    expect(r.comments).toContain(`Already on main as ${landed.slice(0, 10)}`);
  });

  // Deploy starts from merge.json; the already-landed route skips Land, so the rebase station writes it there.
  test("a change already on the default branch has its commit written where Deploy starts, and a stale merge.json goes first", () => {
    fs.mkdirSync(path.join(root, "run"), { recursive: true });
    fs.writeFileSync(path.join(root, "run", "merge.json"), '{"sha":"stale"}\n');
    const was = git(work, "rev-parse", "HEAD");
    const fork = git(work, "rev-parse", "HEAD~1");
    const other = path.join(root, "hand");
    git(root, "clone", "-q", origin, other);
    fs.writeFileSync(path.join(other, "intro.txt"), "say which side offers what to whom\n");
    git(other, "commit", "-qam", "fix(ct-1): squashed");
    git(other, "push", "-q", "origin", "main");
    const r = station();
    expect(r.json).toMatchObject({ rebased: true, landed: true });
    expect(fs.existsSync(path.join(root, "run", "merge.json"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "landed-args"), "utf-8").trim().split("\n")).toEqual([
      "flow", "landed", "--branch", was, "--as", "codecast/line-ct-1", "--base", "main", "--files", "", "--since", fork, "--out", path.join(root, "run", "merge.json"), "--run", "run1",
    ]);
  });

  test("a change main already carries, reworked after review, conflicts with a note naming main's commit and asking to keep both sides", () => {
    // ct-70983: the commit channel committed the session's tree, which held the
    // reviewed change and a fix written after review, in the same file.
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("intro.txt", "say which side offers what to whom, reworked\nand a line written after review\n", "the tree, committed");
    const landed = git(origin, "rev-parse", "--short", "main");
    const r = station();
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toContain(`conflicted in intro.txt (intro.txt: ${landed} the tree, committed)`);
    expect(r.comments).toContain(`intro.txt: ${landed} the tree, committed`);
    expect(r.comments).toContain("keeping both sides");
    expect(r.comments).toContain("never overwrite origin/main's own edits");
    expect(r.comments).not.toContain("keeping the approved change");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(git(work, "status", "--porcelain")).toBe("");
  });

  test("a change only partly on the default branch names only the file that conflicts, so the file still to ship is not lost", () => {
    // intro.txt lands exactly as reviewed; other.txt's reviewed edit never lands and conflicts with someone else's.
    commit(work, "other.txt", "the reviewed edit\n", "fix(ct-1): other.txt too");
    git(work, "push", "-q", "origin", "codecast/line-ct-1");
    const other = path.join(root, "partial");
    git(root, "clone", "-q", origin, other);
    fs.writeFileSync(path.join(other, "intro.txt"), "say which side offers what to whom\n");
    fs.writeFileSync(path.join(other, "other.txt"), "someone else's edit\n");
    git(other, "commit", "-qam", "intro landed, other.txt edited by someone else");
    git(other, "push", "-q", "origin", "main");
    const r = station();
    expect(r.code).toBe(1);
    expect(r.json.why).toStartWith("rebase onto origin/main conflicted in other.txt (other.txt: ");
    expect(r.json.why).not.toContain("intro.txt");
  });

  test("an untracked copy of a file the default branch now tracks moves aside, and the rebase goes on", () => {
    // ct-74465: the run's worktree held an untracked copy of a file main had since tracked.
    landOnMain("team-kit.md", "tracked on main\n", "main tracks team-kit.md");
    fs.writeFileSync(path.join(work, "team-kit.md"), "an untracked copy\n");
    fs.writeFileSync(path.join(work, "draft.md"), "untracked, not on main\n");
    const r = station();
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: false });
    expect(fs.readFileSync(path.join(work, "team-kit.md"), "utf-8")).toBe("tracked on main\n");
    const [attempt] = fs.readdirSync(path.join(root, "run", "aside"));
    expect(fs.readFileSync(path.join(root, "run", "aside", attempt, "team-kit.md"), "utf-8")).toBe("an untracked copy\n");
    expect(fs.readFileSync(path.join(work, "draft.md"), "utf-8")).toBe("untracked, not on main\n");
    expect(r.comments).toContain("Moved 1 untracked file(s) that origin/main tracks");
  });

  test("files moved aside go back into the worktree when the rebase conflicts or the check fails", () => {
    landOnMain("intro.txt", "something else entirely\n", "a conflicting change");
    landOnMain("kit é.md", "tracked on main\n", "main tracks kit é.md");
    fs.writeFileSync(path.join(work, "kit é.md"), "an untracked copy\n");
    expect(station().code).toBe(1);
    expect(fs.readFileSync(path.join(work, "kit é.md"), "utf-8")).toBe("an untracked copy\n");

    git(work, "reset", "-q", "--hard", "origin/codecast/line-ct-1");
    landOnMain("intro.txt", "say who offers what\n", "main puts intro.txt back");
    landOnMain("other.txt", "y\n", "someone else's change");
    const r = station("echo the check is red; false");
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: true, landed: false });
    expect(fs.readFileSync(path.join(work, "kit é.md"), "utf-8")).toBe("an untracked copy\n");
  });

  test("a rebase git refuses to start is reported with git's reason, never as a conflict", () => {
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("other.txt", "y\n", "someone else's change");
    fs.writeFileSync(path.join(work, ".git", "index.lock"), "");
    const r = station();
    fs.rmSync(path.join(work, ".git", "index.lock"));
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toStartWith("rebase could not start: ");
    expect(r.json.why).toContain("index.lock");
    expect(r.json.why).not.toContain("conflicted");
    expect(r.comments).toContain("could not start");
    expect(r.comments).toContain("the rebase then has to run again");
    expect(r.comments).not.toContain("ship__rebase");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });

  test("a stale index.lock a killed git left behind is removed and the rebase goes on (ct-117190)", () => {
    landOnMain("other.txt", "y\n", "someone else's change");
    const lock = path.join(work, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lock, old, old);
    fs.writeFileSync(path.join(root, "free-index.ts"), `import { clearStaleIndexLock } from ${JSON.stringify(path.join(import.meta.dir, "../gitIndexLock.ts"))};
process.exit(clearStaleIndexLock(process.cwd(), await Bun.file(process.argv[2]).text()) ? 0 : 1);`);
    const r = station();
    expect(r.json).toMatchObject({ rebased: true, landed: false });
    expect(r.code).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readFileSync(path.join(work, "other.txt"), "utf-8")).toBe("y\n");
  });

  test("a check that fails on the rebased branch goes back to implement, and the branch returns to where it was", () => {
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("other.txt", "y\n", "someone else's change");
    const r = station("echo the check is red; false");
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ rebased: true, landed: false });
    expect(r.comments).toContain("the check is red");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });

  // ct-112910 failed Land twice: flow-check's exit 2 (no machine had room for the typecheck) read as a failed check.
  const noMachine = "echo 'flow-check: cast check exited 75 again with no verdict; exiting 2 (Not checked here): no machine could check cli: this one (its typecheck queue stayed full)'; exit 2";

  test("with the landing CI gate on the check does not run: the rebased branch goes on, pushed, for the landing CI to judge", () => {
    fs.writeFileSync(path.join(root, "gate-on"), "");
    landOnMain("other.txt", "y\n", "someone else's change");
    const ran = path.join(root, "check-ran");
    const r = station(`touch ${JSON.stringify(ran)}; echo lint found 4 problems; exit 3`);
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: false });
    expect(r.json.why).toContain("not checked here: the landing CI judges it");
    expect(fs.existsSync(ran)).toBe(false);
    // Land reads this: with the gate off by the time it runs, it sends the change back to be checked.
    expect(fs.readFileSync(path.join(root, "run", "rebase-unchecked"), "utf-8").trim()).toBe("o/r");
    git(work, "fetch", "-q", "origin");
    expect(git(work, "rev-parse", "origin/codecast/line-ct-1")).toBe(git(work, "rev-parse", "HEAD"));
    expect(git(work, "rev-list", "--count", "HEAD..origin/main")).toBe("0");
  });

  test("a change a gate-on rebase left unchecked is checked when it comes back with the gate off, main unmoved, and a pass takes the mark away", () => {
    fs.mkdirSync(path.join(root, "run"), { recursive: true });
    const mark = path.join(root, "run", "rebase-unchecked");
    fs.writeFileSync(mark, "o/r\n");
    const ran = path.join(root, "check-ran");
    const failed = station(`touch ${JSON.stringify(ran)}; echo still red; false`);
    expect(failed.code).toBe(1);
    expect(fs.existsSync(ran)).toBe(true);
    expect(fs.existsSync(mark)).toBe(true);
    const r = station("true");
    expect(r.code).toBe(0);
    expect(r.json.why).not.toContain("not checked here");
    expect(fs.existsSync(mark)).toBe(false);
  });

  test("a change left unchecked under the gate, back with the gate off where no machine can check it, drops the mark: Land then decides as on any gate-off run", () => {
    fs.mkdirSync(path.join(root, "run"), { recursive: true });
    const mark = path.join(root, "run", "rebase-unchecked");
    fs.writeFileSync(mark, "o/r\n");
    const r = station(noMachine);
    expect(r.code).toBe(2);
    expect(r.json.why).toContain("no machine could run the check");
    expect(fs.existsSync(mark)).toBe(false);
  });

  describe("a direct flow with no Check of its own, main unmoved", () => {
    const reviewed = { "direct_review.outcome": "success" };
    const mark = () => path.join(root, "run", "rebase-unchecked");
    const marked = () => (fs.existsSync(mark()) ? fs.readFileSync(mark(), "utf-8").trim() : null);

    test("gate on: it carries the mark, so Land sends it back should the gate go off, and then the check runs", () => {
      fs.writeFileSync(path.join(root, "gate-on"), "");
      const ran = path.join(root, "check-ran");
      expect(station(`touch ${JSON.stringify(ran)}`, reviewed).code).toBe(0);
      expect([marked(), fs.existsSync(ran)]).toEqual(["o/r", false]);
      fs.rmSync(path.join(root, "gate-on"));
      expect(station(`touch ${JSON.stringify(ran)}`, reviewed).code).toBe(0);
      expect([marked(), fs.existsSync(ran)]).toEqual([null, true]);
    });

    test("gate off: the check runs, and a red one does not go on to Land", () => {
      const r = station("echo the check is red; false", reviewed);
      expect(r.code).toBe(1);
      expect(r.comments).toContain("the check is red");
    });

    test("gate off and no machine to check it: an empty mark, on which Land refuses", () => {
      const r = station(noMachine, reviewed);
      expect([r.code, marked()]).toEqual([2, ""]);
      expect(r.comments).toContain("it does not land");
    });

    test("one its flow's Check passed is not checked again", () => {
      const ran = path.join(root, "check-ran");
      expect(station(`touch ${JSON.stringify(ran)}`, { ...reviewed, "direct_check__verify.outcome": "success" }).code).toBe(0);
      expect([marked(), fs.existsSync(ran)]).toEqual([null, false]);
    });
  });

  test("a check no machine could run, with nothing else to judge it: ship decides on the branch as it was, never a failed check", () => {
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("other.txt", "y\n", "someone else's change");
    const r = station(noMachine);
    expect(r.code).toBe(2);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toContain("no machine could run the check");
    expect(r.json.why).toContain("no machine could check cli");
    expect(r.comments).toContain("ship decides on the branch as it was");
    expect(r.comments).not.toContain("no longer fits");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });

  test("a rebased branch the remote refuses to take is not reported rebased: ship decides on the branch as it is", () => {
    const before = git(work, "rev-parse", "HEAD");
    landOnMain("other.txt", "y\n", "someone else's change");
    // The remote's branch moves after the worktree fetched it, so the lease is stale and the push is refused.
    const other = path.join(root, "pusher");
    git(root, "clone", "-q", "-b", "codecast/line-ct-1", origin, other);
    commit(other, "late.txt", "late\n", "someone pushed to the branch");
    git(other, "push", "-q", "origin", "codecast/line-ct-1");
    const r = station();
    expect(r.code).toBe(2);
    expect(r.json).toMatchObject({ rebased: false, landed: false });
    expect(r.json.why).toContain("push of the rebased branch failed");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });

  // A tree installed on the old base keeps the old copy of a file: dependency (bun copies the folder and the lockfile
  // records only its path), and the check then failed with ~65 type errors nobody wrote (ct-113611, after ef314ab42).
  // The rebase runs the workspace's own install again, through the real `cast ws install`, when the new base changed
  // what an install reads. The project's install here records each call and can fail or rewrite the lockfile.
  const INSTALL = path.join(import.meta.dir, "../workspace/reinstall.ts");
  const bunProject = () => {
    fs.writeFileSync(path.join(root, "install-shim.ts"), `import { runWsInstall } from ${JSON.stringify(INSTALL)};
const a = process.argv.slice(2);
process.exit(await runWsInstall(process.cwd(), a[0] === "--since" ? a[1] : undefined));
`);
    fs.writeFileSync(path.join(bin, "cast"), fs.readFileSync(path.join(bin, "cast"), "utf-8").replace("exit 1\n", `if [ "$1 $2" = "ws install" ] && [ -f "${root}/old-cast" ]; then [ "$3" = --help ] && { echo "Usage: cast ws [command]"; exit 0; }; echo "error: unknown command 'install'" >&2; exit 1; fi
if [ "$1 $2" = "ws install" ]; then shift 2; [ "$1" = --help ] && { echo "  --since <rev>  Install only when..."; exit 0; }; exec bun "${root}/install-shim.ts" "$@"; fi
exit 1
`));
    fs.writeFileSync(path.join(root, "install.sh"), `#!/bin/bash
echo "install at $(git log -1 --format=%s)" >> "${root}/install-calls"
[ -f "${root}/install-fails" ] && { echo "error: lockfile had changes, but lockfile is frozen"; exit 1; }
[ -f "${root}/install-rewrites" ] && echo "rewritten by the install" >> bun.lock
exit 0
`, { mode: 0o755 });
    const other = path.join(root, "setup-lander");
    git(root, "clone", "-q", origin, other);
    fs.mkdirSync(path.join(other, ".codecast"));
    fs.mkdirSync(path.join(other, "platform", "engine"), { recursive: true });
    fs.writeFileSync(path.join(other, ".codecast", "workspace.toml"), `[setup]\ninstall = ["${path.join(root, "install.sh")}"]\n`);
    fs.writeFileSync(path.join(other, "bun.lock"), `{ "packages": { "@platform/engine": ["@platform/engine@file:platform/engine", {}] } }\n`);
    fs.writeFileSync(path.join(other, "platform", "engine", "index.ts"), "export const v = 1;\n");
    git(other, "add", "-A");
    git(other, "commit", "-qm", "a bun project");
    git(other, "push", "-q", "origin", "main");
    git(work, "pull", "-q", "--rebase", "origin", "main");
    git(work, "push", "-q", "-f", "origin", "codecast/line-ct-1");
  };
  const installCalls = () => fs.existsSync(path.join(root, "install-calls")) ? fs.readFileSync(path.join(root, "install-calls"), "utf-8") : "";
  const ranInstall = `grep -q 'install at' ${"${root}"}/install-calls || { echo the check ran on the old install; exit 1; }`;

  for (const [file, what] of [["bun.lock", "the lockfile"], ["platform/engine/index.ts", "a file: dependency's folder"]]) {
    test(`a rebase onto a default branch that changed ${what} runs the workspace's install before the check`, () => {
      bunProject();
      landOnMain(file, "changed on main\n", "main moves");
      const r = station(ranInstall.replace("${root}", root));
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({ rebased: true, landed: false });
      expect(installCalls()).toBe("install at fix(ct-1): the intro names who offers what\n");
    });
  }

  test("with the landing gate on the install still runs when the rebase changed what it reads, and the check does not", () => {
    bunProject();
    fs.writeFileSync(path.join(root, "gate-on"), "");
    landOnMain("bun.lock", "changed on main\n", "main moves");
    const ran = path.join(root, "check-ran");
    const r = station(`touch ${JSON.stringify(ran)}`);
    expect(r.code).toBe(0);
    expect(r.json.why).toContain("not checked here: the landing CI judges it");
    expect(installCalls()).toBe("install at fix(ct-1): the intro names who offers what\n");
    expect(fs.existsSync(ran)).toBe(false);
  });

  test("a rebase whose new base leaves what an install reads alone runs no install", () => {
    bunProject();
    landOnMain("other.txt", "y\n", "someone else's change");
    const r = station();
    expect(r.code).toBe(0);
    expect(installCalls()).toBe("");
  });

  // An old cast answers `ws install --help` as commander does for any unknown verb: the group's help, exit 0.
  test("a cast without `ws install` skips the install and checks as before", () => {
    bunProject();
    fs.writeFileSync(path.join(root, "old-cast"), "");
    landOnMain("bun.lock", "changed on main\n", "main moves");
    const r = station();
    expect(r.code).toBe(0);
    expect(installCalls()).toBe("");
  });

  test("an install that fails after the rebase is not a failed check: no machine judged it, so ship decides on the branch as it was", () => {
    bunProject();
    const before = git(work, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(root, "install-fails"), "");
    landOnMain("bun.lock", "changed on main\n", "main moves");
    const r = station("echo the check should not run; exit 1");
    expect(r.code).toBe(2);
    expect(r.json.why).toContain("the workspace's install failed");
    expect(r.json.why).toContain("install.sh` exited 1");
    expect(r.comments).not.toContain("the check should not run");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });

  test("with the gate on, an install that fails is said in the answer and a progress note, and the branch still goes on for the landing CI", () => {
    bunProject();
    fs.writeFileSync(path.join(root, "gate-on"), "");
    fs.writeFileSync(path.join(root, "install-fails"), "");
    landOnMain("bun.lock", "changed on main\n", "main moves");
    const r = station("echo the check should not run; exit 1");
    expect(r.code).toBe(0);
    expect(r.json.why).toContain("not checked here: the landing CI judges it; the workspace's install failed");
    expect(r.json.why).toContain("this worktree's dependencies are stale until an install passes");
    expect(r.comments).toContain("this worktree's installed dependencies are from the old base");
    git(work, "fetch", "-q", "origin");
    expect(git(work, "rev-parse", "origin/codecast/line-ct-1")).toBe(git(work, "rev-parse", "HEAD"));
  });

  // The install's unfrozen fallback rewrites the lockfile; left in the tree, it made `git reset --keep` refuse, so the
  // station said the branch was back where it was while it sat on the rebased commit with a dirty lockfile.
  test("what the install rewrote is taken back out, so a failed check returns the branch, clean, and installs for it again", () => {
    bunProject();
    const before = git(work, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(root, "install-rewrites"), "");
    landOnMain("bun.lock", "changed on main\n", "main moves");
    const r = station("echo the check is red; false");
    expect(r.code).toBe(1);
    expect(r.comments).toContain("The branch is as it was before the rebase");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(git(work, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(fs.readFileSync(path.join(root, "run", "rebase-install.log.diff"), "utf-8")).toContain("+rewritten by the install");
    // Installed on the rebased branch, then again on the branch as it was.
    expect(installCalls().trim().split("\n")).toHaveLength(2);
    expect(fs.readFileSync(path.join(root, "run", "rebase-install-back.log.diff"), "utf-8")).toContain("+rewritten by the install");
  });

  test("a branch already on the default branch skips the check", () => {
    const r = station("false");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ rebased: true, landed: false });
  });
});
