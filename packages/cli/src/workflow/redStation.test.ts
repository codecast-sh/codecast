import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawnSync } from "child_process";
import { expandScriptVars } from "./runner.js";
import { extractJsonOutput } from "./condition.js";
import { lineCommandEnv } from "../lineProfile.js";

// The line's red station (templates/line/red.sh) against real repositories,
// for a prompt cause: red runs the project's prove command on the base, and
// that command keeps the prove hand's recorded replays only when it measures
// on the base the hand measured on. The stub prove command records the base
// the way Acme's does (the merge base with origin/<default branch>).

const SCRIPT = fs.readFileSync(path.join(import.meta.dir, "templates/line/red.sh"), "utf-8");
const PROVE = 'git merge-base origin/main HEAD >> "$run_dir/bases"';

describe("line red station", () => {
  let root: string;
  let origin: string;
  let box: string;
  let work: string;
  let bin: string;
  let runDir: string;

  const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, ...gitEnv } });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const commit = (cwd: string, file: string, text: string, msg: string) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", msg);
  };
  // Main moves in a second clone and is pushed, the way other people's work lands.
  const landOnMain = (msg: string) => {
    const other = path.join(root, `other-${Math.random().toString(36).slice(2, 8)}`);
    git(root, "clone", "-q", origin, other);
    commit(other, "other.txt", msg, msg);
    git(other, "push", "-q", "origin", "main");
  };
  let category = "prompt";
  const context = (): Record<string, string> => ({
    worktree: "line-ct-1", branch: "codecast/line-ct-1", default_branch: "main", task_id: "ct-1",
    category, run_dir: runDir, "line.commands.prove": PROVE,
  });
  const env = () => ({ ...process.env, ...gitEnv, ...lineCommandEnv(context()), PATH: `${bin}:${process.env.PATH}` });
  // The prove hand runs the command itself from the worktree, as prove.md tells it to.
  const hand = () => {
    const r = spawnSync("bash", ["-c", PROVE], { cwd: work, encoding: "utf-8", env: env() });
    expect(r.status).toBe(0);
  };
  const red = () => {
    const r = spawnSync("bash", ["-c", expandScriptVars(SCRIPT, context())], { cwd: box, encoding: "utf-8", env: env() });
    return extractJsonOutput(r.stdout) as any;
  };
  const bases = () => fs.readFileSync(path.join(runDir, "bases"), "utf-8").trim().split("\n");

  beforeEach(() => {
    category = "prompt";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-red-station-"));
    origin = path.join(root, "origin.git");
    box = path.join(root, "box");
    work = path.join(root, "worktree");
    bin = path.join(root, "bin");
    runDir = path.join(root, "run");
    fs.mkdirSync(runDir);
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, box);
    commit(box, "prompt.txt", "ask the go-ahead\n", "base");
    git(box, "push", "-q", "origin", "main");
    // The box's local main stays here while the remote moves on: nobody pulls it.
    landOnMain("a week of other work");
    git(box, "fetch", "-q", "origin");
    // Every run cuts its worktree from the default branch as the remote has it.
    git(box, "worktree", "add", "-q", "-b", "codecast/line-ct-1", work, "origin/main");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "cast"), `#!/bin/bash
if [ "$1 $2" = "ws path" ]; then echo "${work}"; exit 0; fi
exit 0
`, { mode: 0o755 });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test("red runs the prove command on the base the hand proved on, though the box's local main is stale", () => {
    hand();
    expect(red()).toMatchObject({ red: true });
    const [handBase, redBase] = bases();
    expect(handBase).toBe(git(box, "rev-parse", "origin/main"));
    expect(redBase).toBe(handBase);
  });

  test("main moving and being fetched between the hand and red leaves the base where the hand proved", () => {
    hand();
    landOnMain("lands while the hand hands off");
    git(box, "fetch", "-q", "origin");
    expect(red()).toMatchObject({ red: true });
    const [handBase, redBase] = bases();
    expect(redBase).toBe(handBase);
  });

  test("a branch carrying an earlier round's commits is checked on its merge base and returned to", () => {
    commit(work, "prompt.txt", "confirm the go-ahead once\n", "fix(ct-1): an earlier round");
    hand();
    expect(red()).toMatchObject({ red: true });
    const [handBase, redBase] = bases();
    expect(redBase).toBe(handBase);
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/line-ct-1");
  });

  // bash 3.2 (macOS) answers `cd ""` with success, so a failed `cast ws path`
  // once left the script running in the box's own checkout, where it detached HEAD.
  test("a worktree that cannot be found stops the station before it touches the checkout it started in", () => {
    fs.writeFileSync(path.join(bin, "cast"), `#!/bin/bash\nif [ "$1 $2" = "ws path" ]; then exit 1; fi\nexit 0\n`, { mode: 0o755 });
    const before = git(box, "rev-parse", "--abbrev-ref", "HEAD");
    const r = spawnSync("bash", ["-c", expandScriptVars(SCRIPT, context())], { cwd: box, encoding: "utf-8", env: env() });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(git(box, "rev-parse", "--abbrev-ref", "HEAD")).toBe(before);
    expect(fs.existsSync(path.join(runDir, "bases"))).toBe(false);
  });

  // A code cause: red runs the prove hand's repro.sh on the base carrying exactly the commits the hand marked
  // `Line-Proof: <task>`. The app answers "bug" on the base and "fixed" once fixed; tests/existing.sh is a test file
  // the base already has, and repro.sh copies the copy it ran into the run's files, so a test can see what red ran.
  describe("a code cause", () => {
    const EXISTING = "set -e\ntest -f app.txt\n";
    const CASE = "grep -q fixed app.txt\n";
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      fs.writeFileSync(path.join(work, file), text);
      git(work, "add", file);
    };
    const proofCommit = (msg: string) => git(work, "commit", "-qm", msg, "-m", "Line-Proof: ct-1");
    const fixCommit = (msg: string) => git(work, "commit", "-qm", msg);
    const repro = (...tests: string[]) => fs.writeFileSync(path.join(runDir, "repro.sh"),
      `cp tests/existing.sh "${runDir}/ran-existing.sh"\n${tests.map((t) => `bash ${t}`).join(" && ")}\n`);
    const ran = () => fs.readFileSync(path.join(runDir, "ran-existing.sh"), "utf-8");
    const back = () => {
      expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/line-ct-1");
      expect(git(work, "status", "--porcelain")).toBe("");
    };

    beforeEach(() => {
      category = "code";
      write("app.txt", "bug\n");
      write("tests/existing.sh", EXISTING);
      fixCommit("the app and its tests");
      git(work, "push", "-q", "origin", "codecast/line-ct-1:main");
      git(box, "fetch", "-q", "origin");
    });

    test("a proof in a new test file is carried onto the base and shows the miss", () => {
      write("tests/new.sh", CASE);
      proofCommit("test(ct-1): the app says fixed");
      repro("tests/new.sh");
      expect(red()).toMatchObject({ red: true, why: "repro.sh fails" });
      back();
    });

    test("a proof added to a test file the base already has is carried as its own change and shows the miss", () => {
      write("tests/existing.sh", EXISTING + CASE);
      proofCommit("test(ct-1): a case in the existing test");
      repro("tests/existing.sh");
      expect(red()).toMatchObject({ red: true });
      expect(ran()).toBe(EXISTING + CASE);
      back();
    });

    test("a rerun carries both rounds' proofs and none of the earlier round's fix, even its hunk in the proof's file", () => {
      write("tests/existing.sh", EXISTING + CASE);
      proofCommit("test(ct-1): round one's proof");
      write("app.txt", "fixed\n");
      write("tests/existing.sh", "# the fix touched this file too\n" + EXISTING + CASE);
      fixCommit("fix(ct-1): round one's fix");
      write("tests/new.sh", CASE);
      proofCommit("test(ct-1): round two's proof");
      repro("tests/existing.sh", "tests/new.sh");
      expect(red()).toMatchObject({ red: true });
      expect(ran()).toBe(EXISTING + CASE);
      back();
      // The fix, left out of the check, is still on the branch: the same repro passes there.
      expect(spawnSync("bash", [path.join(runDir, "repro.sh")], { cwd: work }).status).toBe(0);
    });

    // Runs started before prove marked its commits, and a prove that forgets: on the bare base a new-file proof is
    // missing and its test fails for that, so red names the missing trailer and runs nothing.
    test("an unmarked proof in a new file is named as unmarked, not shown red for being missing", () => {
      write("tests/new.sh", CASE);
      fixCommit("test(ct-1): a proof without its trailer");
      repro("tests/new.sh");
      const answer = red();
      expect(answer).toMatchObject({ red: false });
      expect(answer.why).toContain("Line-Proof: ct-1");
      expect(fs.existsSync(path.join(runDir, "ran-existing.sh"))).toBe(false);
      back();
    });

    test("a rerun whose proof is unmarked is named the same way, with the fix left alone", () => {
      write("tests/existing.sh", EXISTING + CASE);
      fixCommit("test(ct-1): a proof without its trailer");
      write("app.txt", "fixed\n");
      fixCommit("fix(ct-1): round one's fix");
      repro("tests/existing.sh");
      expect(red().why).toContain("Line-Proof: ct-1");
      expect(fs.existsSync(path.join(runDir, "ran-existing.sh"))).toBe(false);
      back();
    });

    test("a first round whose proof lives only in the run's files runs on the branch, which is the base", () => {
      fs.writeFileSync(path.join(runDir, "repro.sh"), `cp tests/existing.sh "${runDir}/ran-existing.sh"\ngrep -q fixed app.txt\n`);
      expect(red()).toMatchObject({ red: true, why: "repro.sh fails" });
      back();
    });

    test("a proof that only applies on top of the fix is named as such, not run", () => {
      write("app.txt", "fixed\n");
      write("tests/existing.sh", "# the fix touched this file too\n" + EXISTING);
      fixCommit("fix(ct-1): round one's fix");
      write("tests/existing.sh", "# the fix touched this file too, and the proof edits that line\n" + EXISTING + CASE);
      proofCommit("test(ct-1): a proof leaning on the fix");
      repro("tests/existing.sh");
      const answer = red();
      expect(answer).toMatchObject({ red: false });
      expect(answer.why).toContain("do not apply to the base");
      expect(answer.why).toContain("tests/existing.sh");
      back();
    });
  });
});
