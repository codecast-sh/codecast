import { runDeviceFor } from "./placedChange.js";
import { spawnSync } from "node:child_process";
// cast flow run --device (ct-98920): which machine a run goes to, and how its
// change gets there. Real git: an origin, the asking machine's clone and the
// run machine's clone; the run machine's `cast ws` is a stand-in that makes a
// plain git worktree.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { flowDeviceChoice, preparePlacedChange, pushChangeBranch, pushDenied, repoKeyMatches, roomierDevice, runNameHere, standInDevice, startPlacedChange, unfitForRuns, type CastRun, type RunDevice } from "./placedChange";
import { changeReturnWords, readFrozenChange, type FrozenChange } from "./flowChangeFile";
import { refreezeSessionChange } from "./flowChange";
import { claimRunBranch, YOUNG_TREE_MS, type RunLiveness } from "./runBranch";
import { lineRunDir } from "./runner";
import { madeTree } from "../workspace/madeTree";
import { runCopyRecord } from "./runOwnCopy";

const ORIGIN = "git@github.com:codecast-sh/codecast.git";

describe("flowDeviceChoice", () => {
  const config = { device: "nose", devices: { "codecast-sh/codecast": "acme-box" } };
  test("--device wins over every default, and here keeps the run local", () => {
    expect(flowDeviceChoice("b8335a40", config, ORIGIN)).toEqual({ name: "b8335a40", from: "--device" });
    expect(flowDeviceChoice("here", config, ORIGIN)).toBeNull();
    expect(flowDeviceChoice("Local", config, ORIGIN)).toBeNull();
  });
  test("a repository's default comes before the default for every repository", () => {
    expect(flowDeviceChoice(undefined, config, ORIGIN)).toEqual({ name: "acme-box", from: "flow.device.codecast-sh/codecast" });
    expect(flowDeviceChoice(undefined, config, "https://github.com/someone/else")).toEqual({ name: "nose", from: "flow.device" });
    expect(flowDeviceChoice(undefined, { devices: config.devices }, "https://github.com/someone/else")).toBeNull();
    expect(flowDeviceChoice(undefined, undefined, null)).toBeNull();
  });
  test("a repository key matches by owner/name or by a full origin, never by a shared suffix alone", () => {
    expect(repoKeyMatches("codecast-sh/codecast", "github.com/codecast-sh/codecast")).toBe(true);
    expect(repoKeyMatches("https://github.com/codecast-sh/codecast.git", "github.com/codecast-sh/codecast")).toBe(true);
    expect(repoKeyMatches("sh/codecast", "github.com/codecast-sh/codecast")).toBe(false);
  });
});

describe("a default machine that cannot take the run", () => {
  const REPO = "github.com/codecast-sh/codecast";
  const box = (id: string, o: Partial<RunDevice> & { fetch_ok?: boolean; push_ok?: boolean } = {}): RunDevice => ({ device_id: id, online: true, git_plane: [{ root: `/home/${id}/codecast`, origin: ORIGIN, fetch_ok: o.fetch_ok ?? true, push_ok: o.push_ok }], ...o });
  const run = (id: string, status: string, root = `/home/${id}/codecast`) => ({ runner_device: id, status, project_path: root });

  test("offline, frozen for records, kept for CI, off, or failing to fetch is unfit; another job's reservation is not", () => {
    expect(unfitForRuns(box("a", { online: false }), REPO)).toContain("offline");
    for (const reserved_for of ["records, until lifted", "ci: pool", "off: blocked", "off until Friday"]) expect(unfitForRuns(box("a", { reserved_for }), REPO)).toContain(reserved_for);
    expect(unfitForRuns(box("a", { fetch_ok: false }), REPO)).toContain("cannot fetch");
    expect(unfitForRuns(box("a"), REPO)).toBeNull();
    for (const reserved_for of ["codecast runs", "Office builds"]) expect(unfitForRuns(box("a", { reserved_for }), REPO)).toBeNull();
  });

  test("a machine that cannot push is unfit for a run that lands its change, and for no other", () => {
    expect(unfitForRuns(box("a", { push_ok: false }), REPO, true)).toContain("cannot push");
    for (const fit of [unfitForRuns(box("a", { push_ok: false }), REPO), unfitForRuns(box("a"), REPO, true), unfitForRuns(box("a", { push_ok: true }), REPO, true)]) expect(fit).toBeNull();
    const runs = [run("reads", "completed"), run("pushes", "completed"), run("pushes", "running")];
    expect(standInDevice([box("reads", { push_ok: false }), box("pushes", { push_ok: true })], runs, REPO, true)?.device_id).toBe("pushes");
  });

  test("the stand-in has finished a run in its checkout of the repository, and the fewest going", () => {
    const devices = [box("frozen", { reserved_for: "records" }), box("busy"), box("free"), box("unproven"), box("other-repo"), box("kept", { reserved_for: "Union line" })];
    const runs = [
      run("frozen", "completed"), run("kept", "completed"), run("unproven", "failed"), run("other-repo", "completed", "/home/other-repo/union"),
      run("busy", "completed"), run("busy", "running"), run("busy", "running"),
      run("free", "completed", "/home/free/codecast/.codecast/worktrees/x"), run("free", "running"),
    ];
    expect(standInDevice(devices, runs, REPO)?.device_id).toBe("free");
    expect(standInDevice(devices.filter((d) => d.device_id !== "free"), runs, REPO)?.device_id).toBe("busy");
    expect(standInDevice([devices[0], devices[3]], runs, REPO)).toBeNull();
    const loaded = box("free", { reserved_for: "load too high, new runs elsewhere until it is under 40" });
    expect(standInDevice([loaded, box("busy")], runs, REPO)?.device_id).toBe("busy");
    expect(standInDevice([loaded, devices[0], devices[5]], runs, REPO)?.device_id).toBe("free");
  });

  test("a machine with usage left stands in before a freer one without, and a run leaves a spent machine only for one with room", () => {
    const runs = [run("spent", "completed"), run("busy", "completed"), run("busy", "running")];
    const spent = box("spent", { out_of_usage: true });
    expect(standInDevice([spent, box("busy")], runs, REPO)?.device_id).toBe("busy");
    expect(roomierDevice([spent, box("busy")], runs, REPO)?.device_id).toBe("busy");
    expect(standInDevice([spent], runs, REPO)?.device_id).toBe("spent");
    expect(roomierDevice([spent, box("busy", { out_of_usage: true })], runs, REPO)).toBeNull();
  });
});

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const saved: Record<string, string | undefined> = {};
let sandbox = "";
beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-placed-")));
  for (const [k, v] of Object.entries({ ...ENV, HOME: sandbox })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(sandbox, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...ENV } }).trim();

/** The run machine's `cast ws`: path answers where an earlier worktree is, acquire makes one on the branch. */
function fakeCast(worktrees: string): CastRun {
  return async (args, cwd) => {
    const dir = path.join(worktrees, args[2] ?? "");
    if (args[1] === "path") return { code: 0, out: fs.existsSync(dir) ? dir : "", err: "" };
    if (args[1] === "acquire") {
      const created = !fs.existsSync(dir);
      if (created) git(cwd, "worktree", "add", "-q", dir, args[4]);
      return { code: 0, out: JSON.stringify({ path: dir, created, ...(created ? { made: madeTree(dir) } : {}) }), err: "" };
    }
    return { code: 1, out: "", err: `unexpected cast ${args.join(" ")}` };
  };
}

describe("a change placed on another machine", () => {
  test("the asking machine pushes the frozen branch; the run machine fetches it, makes the worktree, and follows each refreeze by fetching", async () => {
    const origin = path.join(sandbox, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    const laptop = path.join(sandbox, "laptop");
    execFileSync("git", ["clone", "-q", origin, laptop]);
    fs.writeFileSync(path.join(laptop, "a.ts"), "one\n");
    git(laptop, "add", "a.ts");
    git(laptop, "commit", "-q", "-m", "base");
    git(laptop, "push", "-q", "origin", "main");
    const box = path.join(sandbox, "box");
    execFileSync("git", ["clone", "-q", origin, box]);

    // The session's edit, frozen onto the run's branch without touching the laptop's tree (as freezeSessionChange does).
    const branch = "codecast/change-ct-1";
    git(laptop, "checkout", "-q", "-b", branch);
    fs.writeFileSync(path.join(laptop, "a.ts"), "two\n");
    git(laptop, "commit", "-q", "-am", "the change");
    const tip = git(laptop, "rev-parse", "HEAD");
    git(laptop, "checkout", "-q", "main");
    const change: FrozenChange = { source: "session", session: "jx70y3y", conversation: "conv1", base: tip, tip, branch, worktree: "change-ct-1", paths: ["a.ts"], shared: [], held: [], pushed: true };
    expect(pushChangeBranch(laptop, change)).toBeNull();

    const runDir = path.join(box, ".git", "codecast-runs", change.worktree);
    const worktrees = path.join(sandbox, "box-worktrees");
    const ready = await preparePlacedChange(box, runDir, change, fakeCast(worktrees), "run1");
    expect(ready).toMatchObject({ tip, pushed: true, branch, run: "run1" });
    expect(readFrozenChange(runDir)).toMatchObject({ tip, pushed: true, session: "jx70y3y" });
    const wt = path.join(worktrees, change.worktree);
    expect(fs.readFileSync(path.join(wt, "a.ts"), "utf-8")).toBe("two\n");
    // The run made this worktree, so it is marked as the run's own (runOwnCopy.ts).
    expect(JSON.parse(fs.readFileSync(runCopyRecord(box, "run1"), "utf-8"))).toMatchObject({ run: "run1", tree: wt });

    // The subject freezes its fix on the laptop with cast flow refreeze, which never touches the shared tree, and pushes
    // (the commit below stands in for that freeze); the run fetches, never freezes the box's tree.
    expect(changeReturnWords(ready)).toContain("`cast flow refreeze run1` in this checkout");
    expect(changeReturnWords(ready)).not.toMatch(/git (checkout|switch|stash)/);
    expect(changeReturnWords({ ...ready, source: "branch" })).toContain("never by switching a shared tree");
    git(laptop, "checkout", "-q", branch);
    fs.writeFileSync(path.join(laptop, "a.ts"), "three\n");
    git(laptop, "commit", "-q", "-am", "the fix");
    expect(pushChangeBranch(laptop, change)).toBeNull();
    const { change: after, moved } = await refreezeSessionChange(box, runDir, wt);
    expect(moved).toBe(true);
    expect(after.tip).toBe(git(laptop, "rev-parse", "HEAD"));
    expect(fs.readFileSync(path.join(wt, "a.ts"), "utf-8")).toBe("three\n");

    // A second run of the same change on the box, after the tip moved to new content: the clean earlier worktree is
    // read before its branch moves (never refused as holding work), then follows the new tip.
    fs.writeFileSync(path.join(laptop, "a.ts"), "four\n");
    git(laptop, "commit", "-q", "--amend", "-am", "the fix, again");
    expect(pushChangeBranch(laptop, change)).toBeNull();
    const again = await preparePlacedChange(box, runDir, change, fakeCast(worktrees), "run2");
    // It found the worktree there, so it is not run2's to remove.
    expect(fs.existsSync(runCopyRecord(box, "run2"))).toBe(false);
    expect(again.tip).toBe(git(laptop, "rev-parse", "HEAD"));
    expect(git(wt, "rev-parse", "HEAD")).toBe(again.tip);
    expect(fs.readFileSync(path.join(wt, "a.ts"), "utf-8")).toBe("four\n");

    // A commit made on the box and never pushed is never dropped: the rerun is refused and the branch keeps it.
    fs.writeFileSync(path.join(wt, "a.ts"), "box-only\n");
    git(wt, "commit", "-q", "-am", "made on the box, never pushed");
    const boxOnly = git(wt, "rev-parse", "HEAD");
    await expect(preparePlacedChange(box, runDir, change, fakeCast(worktrees))).rejects.toThrow(/has commits origin does not/);
    expect(git(box, "rev-parse", branch)).toBe(boxOnly);
    expect(git(wt, "rev-parse", "HEAD")).toBe(boxOnly);
    git(wt, "reset", "-q", "--hard", again.tip);

    // Work left uncommitted in that worktree is never reset: the rerun is refused and the branch stays where it was.
    fs.writeFileSync(path.join(wt, "a.ts"), "someone's work\n");
    const before = git(box, "rev-parse", branch);
    fs.writeFileSync(path.join(laptop, "a.ts"), "five\n");
    git(laptop, "commit", "-q", "-am", "more");
    expect(pushChangeBranch(laptop, change)).toBeNull();
    await expect(preparePlacedChange(box, runDir, change, fakeCast(worktrees))).rejects.toThrow(/holds uncommitted work/);
    expect(git(box, "rev-parse", branch)).toBe(before);
    expect(fs.readFileSync(path.join(wt, "a.ts"), "utf-8")).toBe("someone's work\n");
  }, 180_000);

  test("a named branch is never forced: a copy behind origin is refused and origin keeps what was pushed there", () => {
    const origin = path.join(sandbox, "origin.git");
    const laptop = path.join(sandbox, "laptop");
    const other = path.join(sandbox, "other");
    execFileSync("git", ["clone", "-q", origin, other]);
    const branch = "codecast/change-ct-9";
    git(laptop, "branch", "-f", branch, "main");
    const named = { source: "branch" as const, branch };
    expect(pushChangeBranch(laptop, named)).toBeNull();
    // An implementer pushes to the branch from elsewhere; the laptop's copy is now behind.
    git(other, "fetch", "-q", "origin", branch);
    git(other, "checkout", "-q", "-b", branch, "FETCH_HEAD");
    fs.writeFileSync(path.join(other, "b.ts"), "pushed\n");
    git(other, "add", "b.ts");
    git(other, "commit", "-q", "-m", "an implementer's commit");
    git(other, "push", "-q", "origin", branch);
    const pushed = git(other, "rev-parse", "HEAD");
    for (const source of ["branch", "task"] as const) {
      expect(pushChangeBranch(laptop, { source, branch })).toContain("has commits this copy lacks");
    }
    expect(git(origin, "rev-parse", branch)).toBe(pushed);
    // The run's own frozen branch is forced, the way a refreeze rewrites it.
    expect(pushChangeBranch(laptop, { source: "session", branch })).toBeNull();
    expect(git(origin, "rev-parse", branch)).toBe(git(laptop, "rev-parse", branch));
  });

  test("a branch origin already holds at this tip is not pushed again", () => {
    const laptop = path.join(sandbox, "laptop");
    const branch = "codecast/change-ct-up-to-date";
    git(laptop, "branch", "-f", branch, "main");
    git(laptop, "push", "-q", "origin", branch);
    // Any push from here now fails: only a skipped push answers null.
    const fetchUrl = git(laptop, "remote", "get-url", "origin");
    git(laptop, "remote", "set-url", "--push", "origin", path.join(sandbox, "no-such-remote.git"));
    try {
      for (const source of ["branch", "task", "session"] as const) expect(pushChangeBranch(laptop, { source, branch })).toBeNull();
      // A tip origin lacks still goes through the push, and says it could not.
      fs.writeFileSync(path.join(laptop, "c.ts"), "new\n");
      git(laptop, "checkout", "-q", branch);
      git(laptop, "add", "c.ts");
      git(laptop, "commit", "-q", "-m", "not on origin");
      git(laptop, "checkout", "-q", "main");
      expect(pushChangeBranch(laptop, { source: "branch", branch })).toContain("Could not push");
    } finally {
      git(laptop, "remote", "set-url", "--push", "origin", fetchUrl);
    }
  });

  test("a clean worktree an ended run left holding the branch on the run's machine is released, and the run starts (jx74kqazb:515)", async () => {
    const laptop = path.join(sandbox, "laptop");
    const box = path.join(sandbox, "box");
    const branch = "codecast/decision-open-session";
    git(laptop, "branch", "-f", branch, "main");
    git(laptop, "push", "-q", "-f", "origin", branch);
    const tip = git(laptop, "rev-parse", branch);
    // An earlier run of another task (ct-715) ran this branch here and ended, its worktree still on it.
    git(box, "fetch", "-q", "origin", `${branch}:${branch}`);
    const leftover = path.join(box, ".codecast", "worktrees", "change-ct-715");
    git(box, "worktree", "add", "-q", leftover, branch);
    fs.mkdirSync(lineRunDir(box, "change-ct-715"), { recursive: true });
    const change: FrozenChange = { source: "branch", base: tip, tip, branch, worktree: "change-ct-906", paths: [], shared: [], held: [], pushed: true };
    const worktrees = path.join(box, ".codecast", "worktrees");
    const live: RunLiveness = { trees: async () => new Map(), taskRun: async () => null };
    const claim = (b: string) => claimRunBranch(box, change.worktree, b, { rewrites: false, live, cwd: box, now: Date.now() + YOUNG_TREE_MS + 60_000, processes: async () => [] });
    const log = console.log;
    console.log = () => {};
    try {
      const ready = await preparePlacedChange(box, lineRunDir(box, change.worktree), change, fakeCast(worktrees), "run906", { claim });
      expect(ready).toMatchObject({ tip, branch });
    } finally {
      console.log = log;
    }
    expect(git(path.join(worktrees, "change-ct-906"), "symbolic-ref", "--short", "HEAD")).toBe(branch);
    expect(git(leftover, "rev-parse", "HEAD")).toBe(tip);
  }, 180_000);

  // ct-116426 and ct-122518: on a host that keeps its worktrees, a task's second change with a new branch failed at start.
  test("a second change on a task goes to a folder of its own where the first one's worktree must stay", async () => {
    const laptop = path.join(sandbox, "laptop");
    const box = path.join(sandbox, "box");
    const worktrees = path.join(sandbox, "kept-worktrees");
    const cast = fakeCast(worktrees);
    const start = async (branch: string, run: string) => {
      const tip = git(laptop, "rev-parse", branch);
      const worktree = await runNameHere(box, "change-ct-77", branch, cast);
      await preparePlacedChange(box, lineRunDir(box, worktree), { source: "branch", base: tip, tip, branch, worktree, paths: [], shared: [], held: [], pushed: true }, cast, run);
      return worktree;
    };
    for (const [i, branch] of ["codecast/kept-1", "codecast/kept-2", "codecast/kept-3"].entries()) {
      git(laptop, "checkout", "-q", "-B", branch, "main");
      fs.writeFileSync(path.join(laptop, "a.ts"), `kept ${i + 1}\n`);
      git(laptop, "commit", "-q", "-am", branch);
      git(laptop, "push", "-q", "-f", "origin", branch);
    }
    git(laptop, "checkout", "-q", "main");
    const dir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = path.join(sandbox, "kept-policy");
    fs.mkdirSync(process.env.CODECAST_DIR, { recursive: true });
    const list = path.join(process.env.CODECAST_DIR, "host-trees.json");
    try {
      expect(await start("codecast/kept-1", "run1")).toBe("change-ct-77");
      fs.writeFileSync(path.join(worktrees, "change-ct-77", "note.txt"), "kept\n");
      fs.writeFileSync(list, JSON.stringify({ hold: { host: "records are kept" } }));
      expect(await start("codecast/kept-2", "run2")).toBe("change-ct-77-2");
      expect(await start("codecast/kept-3", "run3")).toBe("change-ct-77-3");
      // The same branch again goes back to its own folder.
      expect(await start("codecast/kept-2", "run4")).toBe("change-ct-77-2");
      expect(fs.readFileSync(path.join(worktrees, "change-ct-77-2", "a.ts"), "utf-8")).toBe("kept 2\n");
      // Nothing of the first one moved.
      expect(git(path.join(worktrees, "change-ct-77"), "symbolic-ref", "--short", "HEAD")).toBe("codecast/kept-1");
      expect(fs.readFileSync(path.join(worktrees, "change-ct-77", "note.txt"), "utf-8")).toBe("kept\n");
      // Where a worktree may go, the name stays the task's.
      fs.rmSync(list);
      expect(await runNameHere(box, "change-ct-77", "codecast/another", cast)).toBe("change-ct-77");
    } finally {
      if (dir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = dir;
    }
  }, 180_000);

  // chg-5, Dec 31: its cancelled run left a worktree on a machine that keeps them, and every restart there failed.
  test("a change whose branch a worktree must keep starts on a branch of its own at the same commit, and nothing of that worktree moves", async () => {
    const laptop = path.join(sandbox, "laptop");
    const box = path.join(sandbox, "box");
    const branch = "codecast/held-one";
    git(laptop, "checkout", "-q", "-B", branch, "main");
    fs.writeFileSync(path.join(laptop, "a.ts"), "held\n");
    git(laptop, "commit", "-q", "-am", "held");
    git(laptop, "push", "-q", "-f", "origin", branch);
    const tip = git(laptop, "rev-parse", branch);
    // Origin has the next name at another commit already, so it is somebody else's.
    git(laptop, "push", "-q", "-f", "origin", `main:refs/heads/${branch}-2`);
    git(laptop, "checkout", "-q", "main");
    const dir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = path.join(sandbox, "held-policy");
    fs.mkdirSync(process.env.CODECAST_DIR, { recursive: true });
    const log = console.log;
    console.log = () => {};
    // The holder is the change's own earlier worktree, or an ended run's of another name.
    try {
      for (const [holder, name] of [["change-chg-51", "change-chg-51"], ["change-ct-52", "change-chg-52"]]) {
        const worktrees = path.join(box, ".codecast", "worktrees");
        const tree = path.join(worktrees, holder);
        git(box, "fetch", "-q", "origin", `+${branch}:${branch}`);
        git(box, "worktree", "add", "-q", tree, branch);
        fs.mkdirSync(lineRunDir(box, holder), { recursive: true });
        fs.writeFileSync(path.join(tree, "a.ts"), "left uncommitted\n");
        fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { host: "records are kept", paths: [{ path: tree, reason: "it stays" }] } }));
        const live: RunLiveness = { trees: async () => new Map(), taskRun: async () => null };
        const moves: string[] = [];
        const go = (move: (b: string) => Promise<void>, run: string) => {
          const placed: FrozenChange = { source: "branch", base: tip, tip, branch, worktree: name, paths: [], shared: [], held: [], pushed: true };
          const claim = (b: string) => claimRunBranch(box, placed.worktree, b, { rewrites: false, live, cwd: box, now: Date.now() + YOUNG_TREE_MS + 60_000, processes: async () => [] });
          return startPlacedChange(box, placed, fakeCast(worktrees), run, { claim, move });
        };
        // Where the change may not move, the start says why the worktree stays and why the change does, and nothing starts.
        await expect(go(async () => { throw new Error("chg-51 has a pull request on it"); }, "run50")).rejects.toThrow(/cannot be released.*(it stays|records are kept).*has a pull request on it/s);
        // A fix committed there and never pushed would be left out of the change, so nothing starts, moves or is pushed.
        const heads = () => git(laptop, "ls-remote", "origin", "refs/heads/*");
        const before = heads();
        const unpushed = git(tree, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "a fix only here");
        git(tree, "update-ref", `refs/heads/${branch}`, unpushed);
        await expect(go(async (b) => { moves.push(b); }, "run49")).rejects.toThrow(/^codecast\/held-one here has commits origin does not/);
        expect([moves, heads(), git(box, "rev-parse", branch)]).toEqual([[], before, unpushed]);
        // One merely behind origin holds nothing of its own, and goes on.
        const behind = git(box, "rev-parse", `${tip}~1`);
        git(tree, "update-ref", `refs/heads/${branch}`, behind);
        const ready = await go(async (b) => { moves.push(b); }, "run51");
        expect(moves).toEqual([`${branch}-3`]);
        expect(ready).toMatchObject({ branch: `${branch}-3`, tip });
        const own = path.join(worktrees, ready.worktree);
        expect([git(own, "symbolic-ref", "--short", "HEAD"), git(own, "rev-parse", "HEAD"), fs.readFileSync(path.join(own, "a.ts"), "utf-8")]).toEqual([`${branch}-3`, tip, "held\n"]);
        expect(readFrozenChange(lineRunDir(box, ready.worktree))).toMatchObject({ branch: `${branch}-3`, run: "run51" });
        // What must stay stayed: its files, its branch, and both where they were.
        expect([git(tree, "symbolic-ref", "--short", "HEAD"), git(box, "rev-parse", branch), git(laptop, "ls-remote", "origin", `refs/heads/${branch}`).split(/\s/)[0]]).toEqual([branch, behind, tip]);
        expect(fs.readFileSync(path.join(tree, "a.ts"), "utf-8")).toBe("left uncommitted\n");
        // Ready for the other holder: this one goes, by hand, as no run may.
        for (const t of [tree, own]) git(box, "worktree", "remove", "--force", t);
        git(box, "branch", "-q", "-D", `${branch}-3`);
      }
    } finally {
      console.log = log;
      if (dir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = dir;
    }
  }, 180_000);

  // Dec 20-22: five change runs on Union's line hosts failed at start with "has commits origin does not" over tips origin
  // had held; another session's fetch in the shared checkout had moved the last fetched tip on (ct-100801).
  test("an earlier tip origin once had is superseded, not unpushed, whoever fetched in the checkout since; a commit origin never had still refuses", async () => {
    const laptop = path.join(sandbox, "laptop");
    const box = path.join(sandbox, "box");
    const branch = "codecast/rebased-twice";
    const push = (text: string) => {
      git(laptop, "checkout", "-q", "-B", branch, "main");
      fs.writeFileSync(path.join(laptop, "a.ts"), text);
      git(laptop, "commit", "-q", "-am", text.trim());
      git(laptop, "push", "-q", "-f", "origin", branch);
      return git(laptop, "rev-parse", "HEAD");
    };
    const change: FrozenChange = { source: "branch", base: "x", tip: push("first\n"), branch, worktree: "change-ct-77", paths: ["a.ts"], shared: [], held: [], pushed: true };
    const runDir = lineRunDir(box, change.worktree);
    const cast = fakeCast(path.join(box, ".codecast", "worktrees"));
    await preparePlacedChange(box, runDir, change, cast);

    // The author rebases twice, and other sessions fetch here each time.
    push("second\n");
    git(box, "fetch", "-q", "origin");
    const third = push("third\n");
    git(box, "fetch", "-q", "origin");
    expect((await preparePlacedChange(box, runDir, change, cast)).tip).toBe(third);
    const wt = path.join(box, ".codecast", "worktrees", change.worktree);
    expect(git(wt, "rev-parse", "HEAD")).toBe(third);

    fs.writeFileSync(path.join(wt, "a.ts"), "only here\n");
    git(wt, "commit", "-q", "-am", "never pushed");
    const only = git(wt, "rev-parse", "HEAD");
    push("fourth\n");
    git(box, "fetch", "-q", "origin");
    await expect(preparePlacedChange(box, runDir, change, cast)).rejects.toThrow(/has commits origin does not/);
    expect(git(box, "rev-parse", branch)).toBe(only);
  });

  // ct-117427: a run on a commit of main's own passed every station, and Land would have said it landed.
  test("a flow that lands the branch fails at its start when the branch has nothing main lacks; one that does not goes on", async () => {
    const laptop = path.join(sandbox, "laptop");
    const box = path.join(sandbox, "box");
    const branch = "codecast/nothing-new";
    git(laptop, "push", "-q", "-f", "origin", `main:refs/heads/${branch}`);
    const tip = git(laptop, "rev-parse", "main");
    const change: FrozenChange = { source: "pr", base: tip, tip, branch, worktree: "change-ct-655", paths: [], shared: [], held: [], pushed: true };
    const runDir = lineRunDir(box, change.worktree);
    const cast = fakeCast(path.join(box, ".codecast", "worktrees"));
    await expect(preparePlacedChange(box, runDir, { ...change, lands: true }, cast)).rejects.toThrow(`${branch} has no commits that main lacks`);
    expect(readFrozenChange(runDir)).toBeNull();
    expect((await preparePlacedChange(box, runDir, change, cast)).tip).toBe(tip);
  });

  test("a machine origin takes no push from fails the start of a change that lands, before any review", async () => {
    const box = path.join(sandbox, "box");
    const origin = git(box, "remote", "get-url", "origin");
    git(box, "checkout", "-q", "-B", "no-push", "main");
    fs.writeFileSync(path.join(box, "np.ts"), "np\n");
    git(box, "add", "np.ts");
    git(box, "commit", "-q", "-m", "np");
    git(box, "push", "-q", "origin", "no-push");
    git(box, "checkout", "-q", "--detach");
    const tip = git(box, "rev-parse", "no-push");
    const denied = path.join(sandbox, "denied.sh");
    const says = (words: string) => { fs.writeFileSync(denied, `#!/bin/sh\necho '${words}' >&2\nexit 1\n`, { mode: 0o755 }); git(box, "config", "remote.origin.receivepack", denied); };
    const change: FrozenChange = { source: "branch", base: git(box, "rev-parse", "main"), tip, branch: "no-push", worktree: "np", paths: ["np.ts"], shared: [], held: [], pushed: true, lands: true };
    expect(await pushDenied(box, "no-push", tip)).toBeNull();
    says("ERROR: Permission to acme/app denied to deploy key");
    // Another session takes the name while the push is asked, and its edits are there after the refusal.
    const cast = fakeCast(sandbox);
    let taken = "";
    const takes: CastRun = async (args, cwd) => {
      const r = await cast(args, cwd);
      if (args[1] === "acquire") fs.writeFileSync(path.join((taken = (await cast(["ws", "path", "np"], cwd)).out.trim()), "theirs.txt"), "unsaved");
      return r;
    };
    await expect(preparePlacedChange(box, path.join(sandbox, "rd4"), change, takes)).rejects.toThrow(/cannot push to origin.*denied to deploy key/);
    expect(fs.readFileSync(path.join(taken, "theirs.txt"), "utf-8")).toBe("unsaved");
    // An origin that did not answer says nothing about access.
    says("ssh: connect to host example.com port 22: Connection timed out");
    expect(await pushDenied(box, "no-push", tip)).toBeNull();
    git(box, "config", "--unset", "remote.origin.receivepack");
    expect(git(box, "remote", "get-url", "origin")).toBe(origin);
  });

  test("a worktree the run's machine cannot make fails the run with why", async () => {
    const box = path.join(sandbox, "box");
    const change: FrozenChange = { source: "branch", base: "x", tip: "x", branch: "main", worktree: "no-room", paths: [], shared: [], held: [], pushed: true };
    const refuse: CastRun = async (args) => (args[1] === "acquire" ? { code: 1, out: "", err: "disk full\n" } : { code: 0, out: "", err: "" });
    await expect(preparePlacedChange(box, path.join(sandbox, "rd2"), change, refuse)).rejects.toThrow(/Could not make the worktree for the change: disk full/);
    // An acquire that ran out of its wait (acquireWithin) fails the run with what it was doing (ct-112040).
    const stuck: CastRun = async (args) => (args[1] === "acquire" ? { code: 1, out: "", err: "", stopped: { afterMs: 20 * 60_000, doing: "acquire: running setup install `bun install`" } } : { code: 0, out: "", err: "" });
    await expect(preparePlacedChange(box, path.join(sandbox, "rd3"), change, stuck)).rejects.toThrow('cast ws acquire was still at "running setup install `bun install`" after 20 minutes');
  });

  test("a branch origin does not have, and a checkout not on this machine, fail with why", async () => {
    const box = path.join(sandbox, "box");
    const change: FrozenChange = { source: "branch", base: "x", tip: "x", branch: "nowhere", worktree: "w", paths: [], shared: [], held: [], pushed: true };
    await expect(preparePlacedChange(box, path.join(sandbox, "rd"), change, fakeCast(sandbox))).rejects.toThrow(/Could not fetch nowhere from origin/);
    await expect(preparePlacedChange("/no/such/checkout", path.join(sandbox, "rd"), change, fakeCast(sandbox))).rejects.toThrow(/not on this machine/);
  });
});

describe("a run nobody named a machine for", () => {
  const repo = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "any-")); spawnSync("git", ["init", "-q", d]); spawnSync("git", ["-C", d, "remote", "add", "origin", ORIGIN]); return d; };
  const place = (config: any, explicit: string | undefined, foreground: boolean, answer: unknown) => {
    const asked: any[] = [];
    return runDeviceFor(explicit, config, repo(), foreground, async () => [], async (ask) => { asked.push(ask); if (answer instanceof Error) throw answer; return answer; }).then((to) => ({ to, asked }));
  };

  test("goes to a machine codecast picks, when one can take it", async () => {
    const { to, asked } = await place(undefined, undefined, false, { project_path: "/src/x" });
    expect(to).toMatchObject({ device_id: "any" });
    expect(asked).toEqual(["github.com/codecast-sh/codecast"]);
  });

  test("runs here when none can, or the server cannot say", async () => {
    expect((await place(undefined, undefined, false, { refusal: "no machine" })).to).toBeNull();
    expect((await place(undefined, undefined, false, new Error("down"))).to).toBeNull();
  });

  test("goes to codecast's pick when the default machine cannot take it, and to a stand-in when codecast finds none", async () => {
    const box = (id: string, o: Partial<RunDevice> = {}): RunDevice => ({ device_id: id, online: true, git_plane: [{ root: `/home/${id}/codecast`, origin: ORIGIN }], ...o });
    const go = (kept: string | undefined, explicit: string | undefined, answer: unknown) => {
      const row = box("kept", { reserved_for: kept });
      return runDeviceFor(explicit, { device: "kept" }, repo(), false, async () => [{ status: "completed", runner_device: "other", project_path: "/home/other/codecast" }], async () => answer,
        async () => ({ device_id: "kept", name: "Kept", online: true, knows_changes: true, row, devices: [row, box("other")] }));
    };
    expect(await go("records", undefined, { project_path: "/src/x" })).toMatchObject({ device_id: "any" });
    expect(await go("records", undefined, { refusal: "no machine" })).toMatchObject({ device_id: "other" });
    expect(await go(undefined, undefined, { project_path: "/src/x" })).toMatchObject({ device_id: "kept" });
    expect(await go("records", "kept", { project_path: "/src/x" })).toMatchObject({ device_id: "kept" });
  });

  test("a default that cannot push gives way for a flow that lands, and keeps one that lands nothing", async () => {
    const row: RunDevice = { device_id: "kept", online: true, git_plane: [{ root: "/home/kept/codecast", origin: ORIGIN, fetch_ok: true, push_ok: false }] };
    const go = (lands: boolean) => runDeviceFor(undefined, { device: "kept" }, repo(), false, async () => [], async () => ({ project_path: "/src/x" }),
      async () => ({ device_id: "kept", name: "Kept", online: true, knows_changes: true, row, devices: [row] }), lands);
    expect(await go(true)).toMatchObject({ device_id: "any" });
    expect(await go(false)).toMatchObject({ device_id: "kept" });
  });

  test("stays here, unasked, when told to: in the foreground, by --device or by the setting", async () => {
    for (const [config, explicit, foreground] of [[undefined, undefined, true], [undefined, "here", false], [{ device: "here" }, undefined, false], [{ devices: { "codecast-sh/codecast": "here" } }, undefined, false]] as const) {
      expect(await place(config, explicit, foreground, { project_path: "/src/x" })).toEqual({ to: null, asked: [] });
    }
  });
});
