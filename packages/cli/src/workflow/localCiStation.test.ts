// The change flow's Local CI station (.codecast/flows/change/local_ci.sh) checks the tree Land pushes: the change
// rebased onto the newest main. Run as committed, a branch cut before main fixed a red whole-tree guard failed on
// main's old red, and its session argued past a failure that was not its own (ct-111729). These run the station's real
// script, expanded as the runner expands it, in a throwaway repository whose `scripts/ci/local.ts` stands in for a
// ratchet that is red while guard.txt says so, with a `cast` on PATH that makes and removes scratch workspaces.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeGithub } from "../test-helpers/fakeGithub";
import { pollUntil } from "../test-helpers/pollUntil";
import { expandScriptVars } from "./commandStation";
import { SESSION_ID_KEYS } from "../sessionIdentity";

const SCRIPT = fs.readFileSync(path.join(import.meta.dir, "../../../../.codecast/flows/change/local_ci.sh"), "utf-8");

const tmp: string[] = [];
afterEach(() => { for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const mkdtemp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "local-ci-station-"))); tmp.push(d); return d; };

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (repo: string, files: Record<string, string>, msg: string) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
};

// Red while guard.txt says red, as the max-lines ratchet is while main holds an oversized file; it names the tree it
// ran in so a test can tell the scratch workspace from the change's own.
const FAKE_LOCAL = `import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const json = args[args.indexOf("--json") + 1];
const green = !readFileSync("guard.txt", "utf8").startsWith("red");
// A memory kill takes the station's whole group at once: "none" before the verdict is written, "half" while it is.
const kill = process.env.KILL_LEAVING;
if (kill) {
  if (kill === "half") writeFileSync(json, '{ "green": false, "fail');
  process.kill(process.ppid, "SIGKILL");
  process.exit(137);
}
console.log("ran in " + process.cwd() + " guard " + (green ? "green" : "red"));
const copy = "node_modules/@platform/x";
if (existsSync(copy)) console.log("package " + readFileSync(copy + "/index.txt", "utf8") + " with " + readdirSync(copy).filter((f) => f !== "node_modules").sort().join(" "));
console.log("on main " + Bun.spawnSync(["git", "merge-base", "HEAD", "origin/main"]).stdout.toString().trim());
// A round still running while another starts.
const hold = process.env.HOLD_AT;
if (hold) { writeFileSync(hold + ".in", ""); while (!existsSync(hold)) await Bun.sleep(50); }
// What a run could leave in the scratch that exists nowhere else.
const leave = process.env.LEAVE;
const git = (...a) => { const r = Bun.spawnSync(["git", ...a]); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
if (leave === "file") writeFileSync("unsaved.txt", "only here");
if (leave === "ignored") { mkdirSync("node_modules", { recursive: true }); writeFileSync("node_modules/results.json", "only here"); }
if (leave === "build") { mkdirSync("dist", { recursive: true }); writeFileSync("dist/out.js", "built"); }
if (leave === "report") writeFileSync("report.csv", "only here");
if (leave === "edit") writeFileSync("guard.txt", "green, edited");
if (leave === "commit") git("commit", "-q", "--allow-empty", "-m", "own commit");
if (leave === "branch") git("branch", "-f", "codecast/" + process.cwd().split("/").pop(), git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "own commit"));
writeFileSync(json, JSON.stringify({ green, failing: green ? [] : [{ file: "guard.txt" }] }));
process.exit(green ? 0 : 1);
`;

// The verbs the station calls, answering as cast ws does. A workspace lives at <change>/.codecast/worktrees/<name>, as cast ws puts it.
const fakeCast = (bin: string, change: string) => {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "cast"), `#!/usr/bin/env bash
set -u
[ "$1" = devices ] && { echo "\${FAKE_DEVICES:-}"; exit 0; }
[ "$1" = ws ] || exit 9
verb=$2; name=\${3:-}; dir="${change}/.codecast/worktrees/$name"
case "$verb" in
  path) [ "$name" = change ] && { echo "${change}"; exit 0; }; [ "\${PATH_FAILS:-}" = "$name" ] && { echo "could not read the checkouts" >&2; exit 1; }
    [ -d "$dir" ] && { echo "$dir"; exit 0; }; echo "Workspace '$name' not found in 1 checkout" >&2; exit 1 ;;
  install) line="$(sed -n 's/^install = \\["\\(.*\\)"\\]$/\\1/p' .codecast/workspace.toml 2>/dev/null)"; bash -c "\${line:-bun install}" ;;
  acquire) [ -n "\${FAKE_DISK_FULL:-}" ] && { echo "acquire failed: no new worktree on box: disk 100% full, 41 MB free; new work waits for 14.5 GB free. Free space (cast ws ls)." >&2; exit 3; }
    shift 3; branch="codecast/$name"; from=HEAD; echo "$name" >> "${bin}/acquires"
    while [ $# -gt 0 ]; do [ "$1" = --branch ] && branch=$2; [ "$1" = --start-point ] && from=$2; shift; done
    if git -C "${change}" show-ref -q --verify "refs/heads/$branch"; then git -C "${change}" worktree add -q "$dir" "$branch" || exit 1
    else git -C "${change}" worktree add -q -b "$branch" "$dir" "$from" || exit 1; fi
    s=""; for v in ${SESSION_ID_KEYS.join(" ")}; do s="$s\$(printenv "$v")"; done
    mkdir -p "${change}/.codecast/workspaces/$name"; printf '{"sessions":[%s]}' "\${s:+\\"$s\\"}" > "${change}/.codecast/workspaces/$name/state.json"
    [ "\${ATTACHES:-}" = "$name" ] && echo "attached: $name" || echo "created: $name" ;;
  destroy) echo "destroy $*" >> "${bin}/destroys"; [ -d "$dir" ] || exit 1; [ -z "\${FAKE_HELD:-}" ] || { echo "\${HELD_AS:-this machine keeps every workspace}" >&2; exit 1; }; git -C "${change}" worktree remove --force "$dir" && rm -rf "${change}/.codecast/workspaces/$name" ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
};

// The rule a run asks before it removes a scratch, which the station reads from main, and cast's list of machines for it.
const RULE = fs.readFileSync(path.join(import.meta.dir, "../workspace/ownCopy.ts"), "utf-8");
const devices = (reserved_for: string | null) => JSON.stringify({ this_device: "39fb0c61ff273cac", devices: [{ device_id: "39fb0c61ff273cac", reserved_for }] });

/** A repo whose main goes red at `broke` and is fixed later; the change branch forks while main is red. */
function setup(changeFiles: Record<string, string>, base: Record<string, string> = {}) {
  const root = mkdtemp();
  const repo = path.join(root, "change");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".codecast/worktrees/\n.codecast/workspaces/\nnode_modules/\n");
  commit(repo, { "scripts/ci/local.ts": FAKE_LOCAL, "guard.txt": "green\n", "packages/cli/src/workspace/ownCopy.ts": RULE, ...base }, "base");
  const broke = commit(repo, { "guard.txt": "red\n" }, "main goes red");
  git(repo, "checkout", "-q", "-b", "codecast/change", broke);
  const head = commit(repo, changeFiles, "the change");
  git(repo, "checkout", "-q", "main");
  const fixed = commit(repo, { "guard.txt": "green\n" }, "main fixed");
  git(repo, "update-ref", "refs/remotes/origin/main", fixed);
  git(repo, "checkout", "-q", "codecast/change");
  const bin = path.join(root, "bin");
  fakeCast(bin, repo);
  // Installing packages works unless the test says otherwise; everything else is the running bun.
  fs.writeFileSync(path.join(bin, "bun"), `#!/bin/bash\n[ "$1" = install ] && [ -z "\${REAL_INSTALL:-}" ] && exit "\${INSTALL_EXIT:-0}"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  const runDir = path.join(root, "run");
  fs.mkdirSync(runDir);
  return { repo, bin, runDir, head };
}

type Setup = { bin: string; runDir: string; repo: string };
function station(s: Setup, ctx: Record<string, string>, extraEnv: Record<string, string>) {
  const script = expandScriptVars(SCRIPT, { worktree: "change", run_dir: s.runDir, run_id: "run-1", diff_base: "origin/main", default_branch: "main", ...ctx });
  const env: Record<string, string | undefined> = { ...process.env, ...GIT_ENV, PATH: `${s.bin}:${process.env.PATH}`, FAKE_DEVICES: devices(null), ...extraEnv };
  delete env.CAST_STATION_OUTCOME;
  return { args: ["-c", script], env };
}
function runStation(s: Setup, ctx: Record<string, string> = {}, extraEnv: Record<string, string> = {}) {
  const { args, env } = station(s, ctx, extraEnv);
  const r = spawnSync("bash", args, { cwd: s.repo, encoding: "utf-8", env, timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function startStation(s: Setup, ctx: Record<string, string>, extraEnv: Record<string, string>) {
  const { args, env } = station(s, ctx, extraEnv);
  const p = spawn("bash", args, { cwd: s.repo, env, timeout: 60_000 });
  let out = "";
  for (const stream of [p.stdout, p.stderr]) stream.on("data", (d) => { out += d; });
  return new Promise<{ code: number | null; out: string }>((done) => p.on("close", (code) => done({ code, out })));
}

const scratchDirs = (repo: string) => {
  const at = path.join(repo, ".codecast/worktrees");
  return fs.existsSync(at) ? fs.readdirSync(at).filter((d) => /^local-(ci|main)-/.test(d)) : [];
};
const scratchBranches = (repo: string) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/codecast/local-ci-*", "refs/heads/codecast/local-main-*").split("\n").filter(Boolean);
const scratchGone = (repo: string) => {
  expect(scratchDirs(repo)).toEqual([]);
  expect(scratchBranches(repo)).toEqual([]);
  expect(git(repo, "worktree", "list")).not.toContain("worktrees/local-");
};

describe("Local CI station: the change on top of the newest main", () => {
  test("a branch forked while main was red passes once main has the fix, and its own checkout is untouched", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s);
    expect(r.out).toContain("rebased onto origin/main");
    expect(r.out).toMatch(/\/\.codecast\/worktrees\/local-ci-change guard green/);
    expect(r.out).not.toContain("Local CI left");
    expect(r.code).toBe(0);
    scratchGone(s.repo);
    expect(fs.readFileSync(path.join(s.bin, "destroys"), "utf-8")).not.toContain("--force");
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.head);
    expect(git(s.repo, "status", "--porcelain")).toBe("");
  }, 60_000);

  test("a change that does not rebase cleanly runs as committed and keeps its own red", () => {
    const s = setup({ "guard.txt": "red, and this change's own line\n" });
    const r = runStation(s);
    expect(r.out).toContain("does not rebase cleanly onto origin/main");
    expect(r.out).toContain(`ran in ${s.repo} guard red`);
    expect(r.code).toBe(1);
    scratchGone(s.repo);
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.head);
  }, 60_000);

  test("a change already on the newest main runs in its own checkout, with no scratch workspace", () => {
    const s = setup({ "feature.txt": "new\n" });
    git(s.repo, "rebase", "-q", "origin/main");
    const r = runStation(s);
    expect(r.out).not.toContain("Local CI ran on this change");
    expect(r.out).toContain(`ran in ${s.repo} guard green`);
    expect(r.code).toBe(0);
    scratchGone(s.repo);
  }, 60_000);

  test("a disk too full for the scratch workspace gives no verdict, saying why, and never tests the older base (ct-116849)", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s, {}, { FAKE_DISK_FULL: "1" });
    expect(r.out).toContain("Local CI did not run: no new worktree on box: disk 100% full, 41 MB free; new work waits for 14.5 GB free.");
    expect(r.out).not.toContain("on its older base");
    expect(r.out).not.toContain("ran in");
    expect(r.code).toBe(0);
    scratchGone(s.repo);
  }, 60_000);

  const inTree = (r: { out: string }) => /ran in \S+\/worktrees\/(\S+) guard/.exec(r.out)?.[1];

  // Nothing Local CI removes or uses again may be the only copy of something (ct-119985, ct-120026).
  for (const [left, why] of [["an unsaved file", "it holds files that are not committed"], ["a commit of its own", "it is not at the commit Local CI left it at"], ["no record", "Local CI has no record of it"]] as const) {
    test(`a scratch with ${left} is named and not touched, and the round makes the next one`, () => {
      const s = setup({ "feature.txt": "new\n" });
      runStation(s, {}, { FAKE_HELD: "1" });
      const old = path.join(s.repo, ".codecast/worktrees/local-ci-change");
      if (left === "an unsaved file") fs.writeFileSync(path.join(old, "unsaved.txt"), "only here");
      if (left === "a commit of its own") git(old, "commit", "-q", "--allow-empty", "-m", "own commit");
      if (left === "no record") fs.rmSync(path.join(s.repo, ".git/codecast/local-ci-scratch/local-ci-change.head"), { force: true });
      const was = [git(old, "rev-parse", "HEAD"), git(old, "status", "--porcelain")];
      const r = runStation(s);
      expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
      expect([git(old, "rev-parse", "HEAD"), git(old, "status", "--porcelain")]).toEqual(was);
      expect(r.out).toContain(`Local CI left its scratch workspace local-ci-change alone: ${why}.`);
      expect(inTree(r)).toBe("local-ci-change-2");
      expect(r.code).toBe(0);
    }, 60_000);
  }

  test("a machine that keeps every workspace holds one scratch over three rounds, each on the newest main", () => {
    const s = setup({ "feature.txt": "new\n" });
    for (const round of [1, 2, 3]) {
      const main = git(s.repo, "commit-tree", "origin/main^{tree}", "-p", "origin/main", "-m", `main ${round}`);
      git(s.repo, "update-ref", "refs/remotes/origin/main", main);
      const r = runStation(s, {}, { FAKE_HELD: "1" });
      expect(r.out).toContain("rebased onto origin/main");
      expect(r.out).toContain(`on main ${main}`);
      expect(r.code).toBe(0);
      expect(inTree(r)).toBe("local-ci-change");
      expect(r.out).toContain("Local CI left its scratch workspace local-ci-change in place: its removal was refused");
      expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
      // A held machine keeps the branch too, and the next round copes with it.
      expect(scratchBranches(s.repo)).toEqual(["codecast/local-ci-change"]);
    }
    expect(fs.readFileSync(path.join(s.bin, "destroys"), "utf-8")).not.toContain("--force");
    // Off hold, the next round uses it once more and removes it.
    expect(inTree(runStation(s))).toBe("local-ci-change");
    scratchGone(s.repo);
  }, 60_000);

  test("a scratch a process still works in is left to it, and nothing is ended", () => {
    const s = setup({ "feature.txt": "new\n" });
    runStation(s, {}, { FAKE_HELD: "1" });
    const p = spawn("sleep", ["60"], { cwd: path.join(s.repo, ".codecast/worktrees/local-ci-change"), stdio: "ignore" });
    try {
      const r = runStation(s);
      expect(r.out).toContain("Local CI left its scratch workspace local-ci-change alone: a process still works in it.");
      expect(inTree(r)).toBe("local-ci-change-2");
      expect([p.exitCode, p.signalCode]).toEqual([null, null]);
      expect(() => process.kill(p.pid!, 0)).not.toThrow();
    } finally {
      p.kill();
    }
  }, 60_000);

  test("a name cast cannot look up is not free", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s, {}, { PATH_FAILS: "local-ci-change" });
    expect(r.out).toContain("Local CI left its scratch workspace local-ci-change alone: cast could not say whether it exists.");
    expect(inTree(r)).toBe("local-ci-change-2");
    expect(fs.readFileSync(path.join(s.bin, "acquires"), "utf-8").trim().split("\n")).toEqual(["local-ci-change-2"]);
  }, 60_000);

  test("a workspace acquire attached to is somebody else's: it stays, and the round makes the next one", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s, {}, { ATTACHES: "local-ci-change" });
    expect(r.out).toContain("Local CI left its scratch workspace local-ci-change alone: somebody else made it meanwhile.");
    expect(inTree(r)).toBe("local-ci-change-2");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
    expect(git(path.join(s.repo, ".codecast/worktrees/local-ci-change"), "rev-parse", "HEAD")).toBe(s.head);
  }, 60_000);

  test("with every name taken, the change runs as committed, saying so, and nothing is removed", () => {
    const s = setup({ "feature.txt": "new\n" });
    for (const _ of [1, 2, 3]) runStation(s, {}, { LEAVE: "file" });
    const names = ["local-ci-change", "local-ci-change-2", "local-ci-change-3"];
    expect(scratchDirs(s.repo).sort()).toEqual(names);
    const r = runStation(s);
    for (const n of names) expect(r.out).toContain(`Local CI left its scratch workspace ${n} alone: it holds files that are not committed.`);
    expect(r.out).toContain("on its older base: no scratch workspace could be made");
    expect(r.out).toContain(`ran in ${s.repo} guard red`);
    expect(r.code).toBe(1);
    expect(scratchDirs(s.repo).sort()).toEqual(names);
  }, 60_000);

  // bun's own install, with a package from a folder of the repo as @platform's are.
  const PLATFORM = "platform/packages/x";
  const withPlatform = (install: string) => {
    const s = setup({ "feature.txt": "new\n" });
    const onMain = (files: Record<string, string>, msg: string, gone?: string) => {
      git(s.repo, "checkout", "-q", "main");
      git(s.repo, "reset", "-q", "--hard", "origin/main");
      if (gone) fs.rmSync(path.join(s.repo, gone));
      commit(s.repo, files, msg);
      if (files["package.json"]) {
        const r = spawnSync(process.execPath, ["install"], { cwd: s.repo, encoding: "utf-8" });
        if (r.status !== 0) throw new Error(r.stderr);
        git(s.repo, "add", "bun.lock");
        git(s.repo, "commit", "-q", "-m", "lock");
        fs.rmSync(path.join(s.repo, "node_modules"), { recursive: true });
      }
      git(s.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(s.repo, "checkout", "-q", "codecast/change");
    };
    onMain({
      "package.json": JSON.stringify({ name: "r", dependencies: { "@platform/x": `file:${PLATFORM}` } }),
      "bunfig.toml": '[install]\nlinker = "isolated"\n',
      [`${PLATFORM}/package.json`]: JSON.stringify({ name: "@platform/x", version: "1.0.0" }),
      [`${PLATFORM}/index.txt`]: "one",
      [`${PLATFORM}/old.txt`]: "only at first",
      ".codecast/workspace.toml": `[setup]\ninstall = ["${install}"]\n`,
    }, "platform");
    return { s, onMain };
  };

  test("a scratch used again has the @platform packages of the commit it was moved to", () => {
    const { s, onMain } = withPlatform("command rm -rf node_modules/.bun/@platform+* && (bun install --frozen-lockfile || bun install)");
    const env = { FAKE_HELD: "1", REAL_INSTALL: "1" };
    expect(runStation(s, {}, env).out).toContain("package one");
    onMain({ [`${PLATFORM}/index.txt`]: "two", [`${PLATFORM}/new.txt`]: "added" }, "platform moves on", `${PLATFORM}/old.txt`);
    const r = runStation(s, {}, env);
    expect(inTree(r)).toBe("local-ci-change");
    expect(r.out).toContain("It used its scratch workspace local-ci-change again");
    expect(r.out).toContain("package two with index.txt new.txt package.json\n");
  }, 60_000);

  test("an install that leaves an older @platform copy counts as failed", () => {
    // Whether bun keeps an older copy differs by version and machine, so this install keeps it on purpose.
    const { s, onMain } = withPlatform("[ -d node_modules ] || bun install --frozen-lockfile");
    const env = { FAKE_HELD: "1", REAL_INSTALL: "1" };
    expect(runStation(s, {}, env).out).toContain("package one");
    onMain({ [`${PLATFORM}/index.txt`]: "two" }, "platform moves on");
    const r = runStation(s, {}, env);
    expect(r.out).toContain("on its older base: the packages of its scratch workspace local-ci-change could not be brought to its commit");
    expect(r.out).toContain(`ran in ${s.repo} guard red`);
  }, 60_000);

  test("a scratch whose packages cannot be installed is not used, and the change runs as committed", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s, {}, { FAKE_HELD: "1", INSTALL_EXIT: "1" });
    expect(r.out).toContain(`ran in ${s.repo} guard red`);
    expect(r.out).toContain("on its older base: the packages of its scratch workspace local-ci-change could not be brought to its commit");
    expect(r.code).toBe(1);
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
    // It is clean and at the commit on record, so once the install works again it is used.
    expect(inTree(runStation(s))).toBe("local-ci-change");
    scratchGone(s.repo);
  }, 60_000);

  test("a round killed as it ran left its scratch clean, so the next one uses it", () => {
    const s = setup({ "feature.txt": "new\n" });
    runStation(s, {}, { KILL_LEAVING: "none" });
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
    const r = runStation(s);
    expect(inTree(r)).toBe("local-ci-change");
    expect(r.code).toBe(0);
    scratchGone(s.repo);
  }, 60_000);

  test("two rounds of one change at once do not share a scratch", async () => {
    const s = setup({ "feature.txt": "new\n" });
    const gate = path.join(s.runDir, "gate");
    const first = startStation(s, {}, { HOLD_AT: gate });
    await pollUntil(() => fs.existsSync(`${gate}.in`), "the first round to reach its tests");
    const runDir = path.join(s.runDir, "second");
    fs.mkdirSync(runDir);
    const second = runStation({ ...s, runDir });
    expect(inTree(second)).toBe("local-ci-change-2");
    expect(second.out).toContain("Local CI left local-ci-change alone: another round uses it.");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
    fs.writeFileSync(gate, "");
    const r = await first;
    expect(inTree(r)).toBe("local-ci-change");
    expect([r.code, second.code]).toEqual([0, 0]);
    scratchGone(s.repo);
    expect(fs.readdirSync(path.join(s.repo, ".git/codecast/local-ci-scratch"))).toEqual([]);
  }, 60_000);

  for (const [leave, why] of [["file", "it holds files that are not committed"], ["edit", "it holds files that are not committed"], ["commit", "it holds a commit Local CI did not make"]] as const) {
    test(`a scratch workspace left with its own ${leave} stays and is named, and the verdict stands`, () => {
      const s = setup({ "feature.txt": "new\n" });
      const r = runStation(s, {}, { LEAVE: leave });
      const [dir, ...more] = scratchDirs(s.repo);
      expect(more).toEqual([]);
      expect(r.out).toContain(`Local CI left its scratch workspace ${dir} in place: ${why}.`);
      expect(r.code).toBe(0);
      const at = path.join(s.repo, ".codecast/worktrees", dir);
      if (leave === "file") expect(fs.readFileSync(path.join(at, "unsaved.txt"), "utf-8")).toBe("only here");
      if (leave === "edit") expect(fs.readFileSync(path.join(at, "guard.txt"), "utf-8")).toBe("green, edited");
      if (leave === "commit") expect(git(at, "log", "-1", "--format=%s")).toBe("own commit");
      expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.head);
    }, 60_000);
  }

  // Where nothing holds a copy, cast ws destroy would take it: the run asks its own rule first (ct-120471).
  const destroys = (s: Setup) => (fs.existsSync(path.join(s.bin, "destroys")) ? fs.readFileSync(path.join(s.bin, "destroys"), "utf-8") : "");
  for (const [what, ctx, env, why] of [
    ["another run of the same task left", { run_id: "run-2" }, {}, "another run made it"],
    ["with an ignored file nobody can build again", {}, { LEAVE: "ignored" }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/results.json"],
    ["on a machine kept for records", {}, { FAKE_DEVICES: devices("records, until somebody lifts it") }, "this machine is reserved: records, until somebody lifts it"],
    ["on a machine cast's list does not name", {}, { FAKE_DEVICES: "{}" }, "cast's list of machines does not name this one"],
  ] as Array<[string, Record<string, string>, Record<string, string>, string]>) {
    test(`with no hold, a copy ${what} stays and is named, and the verdict stands`, () => {
      const s = setup({ "feature.txt": "new\n" });
      runStation(s, {}, { FAKE_HELD: "1" });
      const before = destroys(s);
      const r = runStation(s, ctx, env);
      expect(inTree(r)).toBe("local-ci-change");
      expect(r.out).toContain(`Local CI left its scratch workspace local-ci-change in place: the run may not remove it itself: ${why}.`);
      expect(r.code).toBe(0);
      expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
      expect(scratchBranches(s.repo)).toEqual(["codecast/local-ci-change"]);
      expect(destroys(s)).toBe(before);
    }, 60_000);
  }

  /** Main moves on by what `act` does to its checkout. */
  const mainMoves = (s: Setup, act: () => void) => {
    git(s.repo, "checkout", "-q", "main");
    act();
    git(s.repo, "update-ref", "refs/remotes/origin/main", commit(s.repo, {}, "main moves"));
    git(s.repo, "checkout", "-q", "codecast/change");
  };
  const ignoreOnMain = (s: Setup, line: string) => fs.appendFileSync(path.join(s.repo, ".gitignore"), `${line}\n`);

  // git checkout writes over an ignored file without a word, so the copy is judged where the run left it.
  test("a file only newer main ignores is seen before the copy moves back to a commit that has one of that name", () => {
    const s = setup({ "feature.txt": "new\n" }, { "report.csv": "old\n" });
    mainMoves(s, () => { git(s.repo, "rm", "-q", "--cached", "report.csv"); fs.rmSync(path.join(s.repo, "report.csv")); ignoreOnMain(s, "report.csv"); });
    const r = runStation(s, {}, { LEAVE: "report" });
    expect(inTree(r)).toBe("local-ci-change");
    expect(r.out).toContain("the run may not remove it itself: it holds 1 ignored file not known to be rebuildable, the first is report.csv.");
    expect(fs.readFileSync(path.join(s.repo, ".codecast/worktrees/local-ci-change/report.csv"), "utf-8")).toBe("only here");
  }, 60_000);

  test("a copy is not used again where newer main has a file of the name of one it ignores", () => {
    const s = setup({ "feature.txt": "new\n" });
    runStation(s, {}, { FAKE_HELD: "1", LEAVE: "ignored" });
    mainMoves(s, () => {
      fs.mkdirSync(path.join(s.repo, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(s.repo, "node_modules/results.json"), "main's");
      git(s.repo, "add", "-f", "node_modules/results.json");
    });
    const r = runStation(s);
    expect(r.out).toContain("Local CI left its scratch workspace local-ci-change alone: git could not move it");
    expect(inTree(r)).toBe("local-ci-change-2");
    expect(fs.readFileSync(path.join(s.repo, ".codecast/worktrees/local-ci-change/node_modules/results.json"), "utf-8")).toBe("only here");
  }, 60_000);

  test("a run an agent started makes its copies as the station, so they may go", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s, {}, Object.fromEntries(SESSION_ID_KEYS.map((k) => [k, "agent-1"])));
    expect(inTree(r)).toBe("local-ci-change");
    expect(r.out).not.toContain("Local CI left");
    scratchGone(s.repo);
  }, 60_000);

  test("with no hold, a machine reserved for something else lets the run's own copy go", () => {
    const s = setup({ "feature.txt": "new\n" });
    expect(runStation(s, {}, { FAKE_DEVICES: devices("Union CI") }).code).toBe(0);
    scratchGone(s.repo);
  }, 60_000);

  test("while main has no rule, nothing is removed", () => {
    const s = setup({ "feature.txt": "new\n" });
    mainMoves(s, () => git(s.repo, "rm", "-q", "packages/cli/src/workspace/ownCopy.ts"));
    const r = runStation(s);
    expect(r.out).toContain("local-ci-change in place: the run may not remove it itself: main has no rule for it yet.");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
    expect(destroys(s)).toBe("");
  }, 60_000);

  // The run's own rule for a held machine (workspace/ownCopy.ts), read from main and run by the station's script.
  const held = (name: string, extra: Record<string, string> = {}) => ({ FAKE_HELD: "1", HELD_AS: `${name} is kept: on this host's never-touch list: records`, ...extra });
  const withRule = () => {
    const s = setup({ "feature.txt": "new\n" });
    const root = path.dirname(s.repo);
    const github = fakeGithub(root, s.repo);
    const onMain = (files: Record<string, string>, msg: string) => {
      git(s.repo, "checkout", "-q", "main");
      const sha = commit(s.repo, files, msg);
      git(s.repo, "push", "-q", github.bare, "main");
      git(s.repo, "update-ref", "refs/remotes/origin/main", sha);
      git(s.repo, "checkout", "-q", "codecast/change");
    };
    // This machine's services are not Linux B's, so the copy main has here passes over every process it cannot read.
    const rule = RULE.replace("mayPassOver(p, os.userInfo().uid)", "true");
    expect(rule).not.toBe(RULE);
    onMain({ "packages/cli/src/workspace/ownCopy.ts": rule, ".codecast/workspace.toml": "[setup]\n" }, "the rule");
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codecast/host-trees.json"), '{"hold":{"host":"records","paths":[]}}');
    const isMachine = (id: string) => fs.writeFileSync(path.join(home, ".codecast/.device_binding.json"), JSON.stringify({ hw: fs.readFileSync("/etc/machine-id", "utf-8").trim(), id }));
    return { s, onMain, isMachine, env: { ...github.env, HOME: home, CODECAST_DIR: "", FAKE_DEVICES: devices(null) } };
  };
  const keptNames = (repo: string) => git(repo, "for-each-ref", "--format=%(refname)", "refs/codecast/kept/").split("\n").filter(Boolean);

  test("a held machine that may not remove copies keeps this one, with why", () => {
    const { s, env } = withRule();
    const r = runStation(s, {}, held("local-ci-change", env));
    expect(r.out).toMatch(/Local CI left its scratch workspace local-ci-change in place: its removal was refused \(.*\), and the run may not remove it itself: /);
    expect(r.code).toBe(0);
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
    expect(keptNames(s.repo)).toEqual([]);
    // As the run left it, so the next round uses it again.
    expect(inTree(runStation(s, {}, held("local-ci-change", env)))).toBe("local-ci-change");
  }, 60_000);

  const onLinux = process.platform === "linux" && fs.existsSync("/etc/machine-id");
  test.skipIf(!onLinux)("on the held machine that may, each round removes its own copy and names the commit it tested", () => {
    const { s, env, onMain, isMachine } = withRule();
    isMachine("39fb0c61ff273cac");
    for (const round of [1, 2]) {
      onMain({ "round.txt": `${round}` }, `round ${round}`);
      const r = runStation(s, {}, held("local-ci-change", env));
      expect(inTree(r)).toBe("local-ci-change");
      expect(r.out).toContain("Removed the run's own copy ");
      expect(r.out).not.toContain("Local CI left");
      expect(r.code).toBe(0);
      scratchGone(s.repo);
      expect(keptNames(s.repo).length).toBe(round);
      const named = keptNames(s.repo).map((ref) => git(s.repo, "log", "-1", "--format=%s", ref));
      expect(named).toEqual(named.map(() => "the change"));
    }
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.head);
  }, 60_000);

  test.skipIf(!onLinux)("on that machine a build folder only newer main ignores does not keep the copy", () => {
    const { s, env, onMain, isMachine } = withRule();
    isMachine("39fb0c61ff273cac");
    onMain({ ".gitignore": `${git(s.repo, "show", "main:.gitignore")}\ndist/\n` }, "main ignores its build folder");
    const r = runStation(s, {}, held("local-ci-change", { ...env, LEAVE: "build" }));
    expect(inTree(r)).toBe("local-ci-change");
    expect(r.out).toContain("Removed the run's own copy ");
    scratchGone(s.repo);
  }, 60_000);

  test.skipIf(!onLinux)("on that machine a copy another run of the same task left is used again and stays", () => {
    const { s, env, isMachine } = withRule();
    runStation(s, {}, held("local-ci-change", env));
    isMachine("39fb0c61ff273cac");
    // The same folder for the run's files, as two runs of one task have.
    const r = runStation(s, { run_id: "run-2" }, held("local-ci-change", env));
    expect(inTree(r)).toBe("local-ci-change");
    expect(r.out).toContain("the run may not remove it itself: another run made it");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
  }, 60_000);

  test.skipIf(!onLinux)("on that machine a removal killed halfway leaves a copy no round uses again", () => {
    const { s, env, isMachine } = withRule();
    isMachine("39fb0c61ff273cac");
    // git worktree remove ends the process that called it, as a kill of the check alone does.
    const real = Bun.which("git")!;
    const shim = path.join(s.bin, "git");
    fs.writeFileSync(shim, `#!/bin/bash\ncase " $* " in *" worktree remove "*) kill -9 $PPID; exit 1;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const r = runStation(s, {}, held("local-ci-change", env));
    fs.rmSync(shim);
    expect(r.out).toContain("and the run's own removal was cut short (exit 137), so no round uses it again");
    const next = runStation(s, {}, held("local-ci-change-2", env));
    expect(next.out).toContain("Local CI left its scratch workspace local-ci-change alone: Local CI has no record of it.");
    expect(inTree(next)).toBe("local-ci-change-2");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
  }, 60_000);

  test.skipIf(!onLinux)("on that machine the copy stays once somebody reserved it, or while cast cannot say", () => {
    const { s, env, isMachine } = withRule();
    isMachine("39fb0c61ff273cac");
    expect(runStation(s, {}, held("local-ci-change", { ...env, FAKE_DEVICES: devices("records") })).out).toContain("may not remove it itself: this machine is reserved: records");
    expect(runStation(s, {}, held("local-ci-change", { ...env, FAKE_DEVICES: "{}" })).out).toContain("may not remove it itself: cast's list of machines does not name this one");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
  }, 60_000);

  test.skipIf(!onLinux)("on that machine a copy refused for another reason than the hold stays", () => {
    const { s, env, isMachine } = withRule();
    isMachine("39fb0c61ff273cac");
    const r = runStation(s, {}, { ...env, FAKE_HELD: "1", HELD_AS: "a run still uses local-ci-change" });
    expect(r.out).toContain("Local CI left its scratch workspace local-ci-change in place: its removal was refused");
    expect(scratchDirs(s.repo)).toEqual(["local-ci-change"]);
  }, 60_000);

  test("a scratch branch with a commit of its own stays and is named", () => {
    const s = setup({ "feature.txt": "new\n" });
    const r = runStation(s, {}, { LEAVE: "branch" });
    const [branch] = scratchBranches(s.repo);
    expect(git(s.repo, "log", "-1", "--format=%s", branch)).toBe("own commit");
    expect(r.out).toContain(`Local CI left its scratch branch ${branch} in place: it holds a commit that is nowhere else.`);
    expect(scratchDirs(s.repo)).toEqual([]);
    expect(r.code).toBe(0);
  }, 60_000);
});

describe("Local CI station: before a red goes to the session", () => {
  // Stands in for scripts/ci/local-main-check.ts: says what it was asked, and exits as CHECK_EXIT says.
  const CHECK = `console.log("asked " + process.argv.slice(2).join(" ")); process.exit(Number(process.env.CHECK_EXIT)); // "--main-tree"\n`;
  const red = (check: string) => {
    const s = setup({ "guard.txt": "red, this change's own\n", "scripts/ci/local-main-check.ts": check });
    return s;
  };
  test("a red the check clears does not go to the session; one it does not clear does", () => {
    const s = red(CHECK);
    const cleared = runStation(s, { task_id: "ct-1" }, { CHECK_EXIT: "0" });
    expect(cleared.out).toContain(`--task ct-1 --main-tree ${s.repo}/.codecast/worktrees/local-main-change --tree ${s.repo} --until `);
    expect(cleared.code).toBe(0);
    expect(runStation(s, { task_id: "ct-1" }, { CHECK_EXIT: "1" }).code).toBe(1);
    // A check that crashed judged nothing, so the red stands.
    expect(runStation(s, { task_id: "ct-1" }, { CHECK_EXIT: "2" }).code).toBe(1);
  }, 60_000);

  test("on a machine that keeps every workspace the check against main uses one scratch again, on the newest main", () => {
    const s = red(CHECK);
    for (const round of [1, 2]) {
      const main = git(s.repo, "commit-tree", "origin/main^{tree}", "-p", "origin/main", "-m", `main ${round}`);
      git(s.repo, "update-ref", "refs/remotes/origin/main", main);
      const r = runStation(s, { task_id: "ct-1" }, { CHECK_EXIT: "0", FAKE_HELD: "1" });
      expect(r.out).toContain(`--onto ${main} --task ct-1 --main-tree ${s.repo}/.codecast/worktrees/local-main-change --tree`);
      expect(git(path.join(s.repo, ".codecast/worktrees/local-main-change"), "rev-parse", "HEAD")).toBe(main);
      expect(scratchBranches(s.repo)).toContain("codecast/local-main-change");
    }
  }, 60_000);

  test("a check against main whose packages cannot be brought to main's is told so", () => {
    const s = red(CHECK);
    runStation(s, {}, { CHECK_EXIT: "0", FAKE_HELD: "1" });
    const r = runStation(s, {}, { CHECK_EXIT: "1", INSTALL_EXIT: "1" });
    expect(r.out).toContain("--main-problem the packages of its scratch workspace local-main-change could not be brought to main's");
    expect(r.code).toBe(1);
  }, 60_000);

  test("a tree whose check predates --main-tree keeps its red, and the check never runs", () => {
    const r = runStation(red(CHECK.replace(' // "--main-tree"', "")), {}, { CHECK_EXIT: "0" });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("asked");
  }, 60_000);

  test("a green run asks nothing", () => {
    const s = setup({ "feature.txt": "new\n", "scripts/ci/local-main-check.ts": CHECK });
    const r = runStation(s, {}, { CHECK_EXIT: "1" });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("asked");
  }, 60_000);
});

// Back from a fix that changed nothing, a round is judged by the last run's verdict against main instead of a second
// full run. A run killed for memory leaves the change it was judging on record and no verdict, and the change went on
// to Land with no test run on it (ct-116717's kill showed it).
describe("Local CI station: back from a fix that changed nothing", () => {
  const unmoved = { sent_back_from: "checks_fix", "checks_fix.moved": "false" };
  const CHECK = `console.log("judged the last verdict against main " + process.argv.slice(2).join(" ")); process.exit(process.argv.includes("--tree") ? 1 : 0); // "--main-tree"\n`;
  const onMain = (changeFiles: Record<string, string>) => {
    const s = setup(changeFiles);
    git(s.repo, "rebase", "-q", "origin/main");
    return s;
  };

  for (const left of ["none", "half"]) {
    test(`a last run killed with ${left} of its verdict written runs again in full`, () => {
      const s = onMain({ "scripts/ci/local-main-check.ts": CHECK });
      runStation(s, {}, { KILL_LEAVING: left });
      expect(fs.existsSync(path.join(s.runDir, "local-ci.head"))).toBe(true);
      expect(fs.existsSync(path.join(s.runDir, "local-ci.json"))).toBe(left === "half");
      const r = runStation(s, unmoved);
      expect(r.out).toContain(`ran in ${s.repo} guard green`);
      expect(r.out).not.toContain("judged the last verdict");
      expect(r.code).toBe(0);
    }, 60_000);
  }

  test("a killed last run runs again in full in a tree that predates the check against main", () => {
    const s = onMain({ "feature.txt": "new\n" });
    runStation(s, {}, { KILL_LEAVING: "none" });
    expect(runStation(s, unmoved).out).toContain(`ran in ${s.repo} guard green`);
  }, 60_000);

  test("a last run that finished red is judged against main, with no second full run", () => {
    const s = onMain({ "scripts/ci/local-main-check.ts": CHECK });
    commit(s.repo, { "guard.txt": "red, this change's own\n" }, "the change goes red");
    expect(runStation(s).code).toBe(1);
    const r = runStation(s, unmoved);
    expect(r.out).toContain("judged the last verdict against main");
    // Killed at the station's limit, the check would hold nothing: it is told when to be done.
    const until = Number(/ --until (\d+)/.exec(r.out)?.[1]);
    expect(until - Date.now() / 1000).toBeGreaterThan(30 * 60);
    expect(until - Date.now() / 1000).toBeLessThan(40 * 60);
    expect(r.out).not.toContain("ran in");
    expect(r.code).toBe(0);
  }, 60_000);
});
