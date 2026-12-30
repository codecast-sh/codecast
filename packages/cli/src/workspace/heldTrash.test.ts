// A tree on the host's never-touch list that a run's end trashed all the same: no sweep deletes it, and the daemon's
// tick puts it back (heldTrash.ts). Real git and the real release. The release runs before the list names the tree,
// which leaves what a runner from before the list leaves: its removal asked nothing.
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { tryFileLockSync } from "../lockFile.js";
import { releaseEndedRunTree, restoreRunWorktree } from "../workflow/runWorktree.js";
import { reapDestroyed } from "./destroyGuard.js";
import { birthMoves, heldRecordFile, noteHeldTrees } from "./heldRecord.js";
import { heldTrashTick, startHeldTrashRestorer } from "./heldTrash.js";
import { acquireWorkspace, destroyWorkspace } from "./lifecycle.js";
import { CHECKING_PREFIX, KEPT_PREFIX, letGo, SWEEPING_PREFIX, sweepLockPath, sweepTrashAtLowPriority, sweepTrashDetached, TRASH_GRACE_MS } from "./trash.js";

/** The pass reads this machine's reservation from the server; never in a test. */
const NO_SERVER = { refreshReservation: async () => {} };

setDefaultTimeout(60_000);

const NAME = "change-ct-1";
const KEYS = ["CODECAST_DIR", "CODECAST_TRASH_SWEEP_LOCK_DIR"] as const;
let base: string;
let repo: string;
let saved: (string | undefined)[];
let said: string[];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const root = () => path.join(repo, ".codecast", "worktrees");
const tree = () => path.join(root(), NAME);
const trash = () => fs.readdirSync(root()).filter((n) => n.startsWith("_trash-")).map((n) => path.join(root(), n));
const hold = (...paths: string[]) => fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { paths } }));
/** One tick of a fresh daemon clock; the listed trees that came back in it. */
const restore = async () => {
  const from = said.length;
  await heldTrashTick((l) => said.push(l), NO_SERVER)();
  return said.slice(from).flatMap((l) => / put (\S+) back from the trash/.exec(l)?.[1] ?? []);
};
const full = () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); };
const trashedAgo = (t: string, ms: number) => { const at = new Date(Date.now() - ms); fs.utimesSync(t, at, at); };
const makeDue = (t: string) => trashedAgo(t, 2 * TRASH_GRACE_MS);
const make = () => acquireWorkspace(repo, NAME, { skipSetup: true, skipHooks: true, skipPool: true, noPorts: true });
/** End the run as a runner from before the list leaves it: its trash does not say where it stood. `current` keeps the name this codecast gives. */
async function endRun(current = false) {
  const log = console.log;
  console.log = () => {};
  const before = new Set(trash());
  try { await releaseEndedRunTree(repo, { worktree: NAME }); } finally { console.log = log; }
  if (!fs.existsSync(tree())) expect(trash()).toHaveLength(before.size + 1);
  if (!current) for (const t of trash()) if (!before.has(t)) fs.renameSync(t, t.replace(/@.*$/, ""));
}
/** Have the host note the listed tree while it stands, then forget the listing, so that its run's end trashes it as an old runner would. */
function noteWhileItStands() {
  hold(tree());
  noteHeldTrees();
  hold();
}
/** Make the note say its trees have stood for `ms`. */
function noteAgo(ms: number) {
  const record = JSON.parse(fs.readFileSync(heldRecordFile(), "utf8"));
  for (const t of Object.values(record.trees) as { since: number }[]) t.since = Date.now() - ms;
  fs.writeFileSync(heldRecordFile(), JSON.stringify(record));
}
/** Another worktree of the same folder name elsewhere, which takes that name in git. */
function namesake(): string {
  const other = path.join(base, "elsewhere", NAME);
  git(repo, "worktree", "add", "-q", "--detach", other);
  return other;
}
/** The run's tree with a commit, a change it left uncommitted and an ignored file, trashed as its run ends. */
async function endedRun(): Promise<string> {
  await make();
  fs.writeFileSync(path.join(tree(), "built.ts"), "export {};\n");
  git(tree(), "add", "built.ts");
  git(tree(), "commit", "-qm", "built");
  fs.writeFileSync(path.join(tree(), "left.ts"), "left\n");
  fs.writeFileSync(path.join(tree(), "notes.local"), "mine\n");
  await endRun();
  expect(fs.existsSync(tree())).toBe(false);
  expect(trash()).toHaveLength(1);
  return trash()[0];
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-held-")));
  repo = path.join(base, "repo");
  said = [];
  saved = KEYS.map((k) => process.env[k]);
  process.env.CODECAST_DIR = path.join(base, "state");
  process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = base;
  fs.mkdirSync(process.env.CODECAST_DIR);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".codecast/\n*.local\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
});
afterEach(() => {
  birthMoves.back = process.platform === "darwin";
  KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  fs.rmSync(base, { recursive: true, force: true });
});

test("a held tree is still there after its run ends", async () => {
  await make();
  hold(tree());
  await endRun();
  expect(fs.existsSync(path.join(tree(), ".gitignore"))).toBe(true);
  expect(trash()).toEqual([]);
});

test("no sweep deletes a held tree a run trashed, however old the trash is", async () => {
  const t = await endedRun();
  hold(tree());
  makeDue(t);
  const deletes: string[][] = [];
  expect(sweepTrashDetached(root(), (_f, args) => { deletes.push(args); })).toEqual([]);
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([]);
  expect(deletes).toEqual([]);
  expect(fs.readFileSync(path.join(t, "notes.local"), "utf8")).toBe("mine\n");

  fs.mkdirSync(path.join(root(), "another"));
  hold(path.join(root(), "another"));
  noteHeldTrees();
  noteAgo(3 * TRASH_GRACE_MS);
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([t]);
});

test("a held tree a run trashed goes back whole, and git lists it on its branch", async () => {
  await endedRun();
  hold(tree());
  expect(await restore()).toEqual([tree()]);
  expect(trash()).toEqual([]);
  expect(fs.readFileSync(path.join(tree(), "notes.local"), "utf8")).toBe("mine\n");
  expect(fs.readFileSync(path.join(tree(), "left.ts"), "utf8")).toBe("left\n");
  expect(git(tree(), "symbolic-ref", "HEAD")).toBe(`refs/heads/codecast/${NAME}`);
  expect(git(tree(), "status", "--porcelain")).toBe("");
  expect(git(repo, "worktree", "list")).toContain(tree());
  expect(said).toEqual([expect.stringMatching(/put .*change-ct-1 back from the trash/), expect.stringMatching(/change-ct-1 git lists it again on codecast\/change-ct-1$/)]);
  expect(await restore()).toEqual([]);
});

test("a server question that hangs holds up neither the note nor a put-back, and the pass waits for it", async () => {
  await endedRun();
  hold(tree());
  let release = () => {};
  const asked = new Promise<void>((r) => { release = r; });
  let done = false;
  const pass = heldTrashTick((l) => said.push(l), { refreshReservation: () => asked })().then(() => { done = true; });
  await pollUntil(() => said.some((l) => / put \S+ back from the trash/.test(l)), "the put-back", { ms: 30_000 });
  expect(fs.existsSync(path.join(tree(), "notes.local"))).toBe(true);
  await pollUntil(() => { try { return fs.readFileSync(heldRecordFile(), "utf8").includes(NAME); } catch { return false; } }, "the note of the tree", { ms: 30_000 });
  expect(done).toBe(false);
  release();
  await pass;
  expect(done).toBe(true);
});

test("a path held inside the tree brings the tree back, under a held folder too", async () => {
  await endedRun();
  hold(repo, path.join(tree(), "deep", "inside"));
  expect(await restore()).toEqual([tree()]);
});

test("its branch checked out elsewhere meanwhile, the tree goes back detached at the same commit", async () => {
  await endedRun();
  git(repo, "worktree", "add", "-q", path.join(base, "other"), `codecast/${NAME}`);
  hold(tree());
  await restore();
  expect(git(tree(), "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", `codecast/${NAME}`));
  expect(git(tree(), "status", "--porcelain")).toBe("");
  expect(git(path.join(base, "other"), "symbolic-ref", "HEAD")).toBe(`refs/heads/codecast/${NAME}`);
});

test("its branch gone, the files still go back and the log says git does not list the tree", async () => {
  await endedRun();
  git(repo, "branch", "-D", `codecast/${NAME}`);
  hold(tree());
  expect(await restore()).toEqual([tree()]);
  expect(fs.existsSync(path.join(tree(), "left.ts"))).toBe(true);
  expect(said[1]).toContain("git does not list it: there is no branch");
});

test("a destroyed tree that is listed afterwards goes back with its own git directory", async () => {
  await make();
  fs.writeFileSync(path.join(tree(), "wip.ts"), "wip\n");
  await destroyWorkspace(repo, NAME, { force: true, despiteRuns: true });
  hold(tree());
  expect(await restore()).toEqual([tree()]);
  expect(git(tree(), "status", "--porcelain")).toBe("?? wip.ts");
  expect(git(tree(), "symbolic-ref", "HEAD")).toBe(`refs/heads/codecast/${NAME}`);
});

test("a claimed destroy that is listed before its recheck is not deleted", async () => {
  await make();
  await destroyWorkspace(repo, NAME, { force: true, despiteRuns: true });
  const claim = path.join(root(), `${CHECKING_PREFIX}x`);
  fs.renameSync(trash()[0], claim);
  hold(tree());
  expect(await reapDestroyed(claim, { processes: async () => [] })).toEqual({ deleted: false, deferred: ["it is on this host's never-touch list"] });
  expect(fs.existsSync(claim)).toBe(true);
});

test("trash stays as it lies when only its folder is held, it is listed itself, or a tree stands in its place", async () => {
  const t = await endedRun();
  for (const list of [[], [root()], [tree(), t]]) {
    hold(...list);
    expect(await restore()).toEqual([]);
  }
  hold(tree());
  fs.mkdirSync(tree());
  expect(await restore()).toEqual([]);
  expect(fs.existsSync(path.join(t, "left.ts"))).toBe(true);
});

test("a tree nested under another tree goes back too", async () => {
  await endedRun();
  const outer = path.join(root(), "outer");
  const nested = path.join(outer, ".codecast", "worktrees", NAME);
  git(repo, "worktree", "add", "-q", "--detach", outer);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.renameSync(trash()[0], path.join(path.dirname(nested), "_trash-n"));
  hold(outer, nested);
  expect(await restore()).toEqual([nested]);
  expect(git(nested, "status", "--porcelain")).toBe("");
});

test("the daemon starts the clock, and its timer puts a held tree back", async () => {
  expect(fs.readFileSync(path.join(import.meta.dir, "..", "daemon.ts"), "utf8")).toMatch(/^ {2}startHeldTrashRestorer\(log\);$/m);
  await endedRun();
  hold(tree());
  const timer = startHeldTrashRestorer((l) => said.push(l), 20, NO_SERVER);
  try {
    await pollUntil(() => said.some((l) => l.includes("git lists it again")), "the tree back", { ms: 20_000 });
  } finally {
    clearInterval(timer);
  }
  expect(git(tree(), "status", "--porcelain")).toBe("");
});

test("a move that fails is said once, tried at every tick, and works once it can", async () => {
  await endedRun();
  hold(tree());
  const tick = heldTrashTick((l) => said.push(l), NO_SERVER);
  const rename = fs.renameSync;
  // The path is taken between the look and the move, then the disk is full.
  let why = () => { throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" }); };
  let tries = 0;
  const spy = spyOn(fs, "renameSync").mockImplementation(((from: string, to: string) => {
    if (to !== tree()) return rename(from, to);
    tries++;
    why();
  }) as typeof fs.renameSync);
  try {
    for (let n = 0; n < 3; n++) await tick();
    expect(said).toEqual([expect.stringMatching(/could not go back from the trash: ENOTEMPTY/)]);
    why = full;
    for (let n = 0; n < 3; n++) await tick();
    expect(said).toHaveLength(2);
    expect(said[1]).toContain("ENOSPC");
    expect(tries).toBe(6);
    expect(trash()).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
  await tick();
  expect(said.at(-1)).toContain("git lists it again");
  expect(fs.existsSync(path.join(tree(), "left.ts"))).toBe(true);
});

test("on a full disk the files go back at once, and git lists the tree at a later tick", async () => {
  await endedRun();
  hold(tree());
  const tick = heldTrashTick((l) => said.push(l), NO_SERVER);
  // Only the writes of the new git directory fail: the move and the operation lock need next to no room.
  const write = fs.writeFileSync;
  const some = spyOn(fs, "writeFileSync").mockImplementation(((file: string, ...rest: [string]) => (String(file).includes("/held-") ? full() : write(file, ...rest))) as typeof fs.writeFileSync);
  try {
    for (let n = 0; n < 3; n++) await tick();
  } finally {
    some.mockRestore();
  }
  expect(fs.readFileSync(path.join(tree(), "left.ts"), "utf8")).toBe("left\n");
  expect(said).toEqual([expect.stringContaining("back from the trash"), expect.stringMatching(/git does not list it yet: ENOSPC/)]);
  expect(fs.readdirSync(path.join(repo, ".git")).includes("worktrees") ? fs.readdirSync(path.join(repo, ".git", "worktrees")) : []).toEqual([]);
  await tick();
  expect(said).toHaveLength(3);
  expect(said[2]).toContain("git lists it again");
  expect(git(tree(), "status", "--porcelain")).toBe("");
});

test("a tree git gave another name is known by its folder: no sweep deletes it, and it goes back on its own branch", async () => {
  const other = namesake();
  await make();
  expect(fs.readFileSync(path.join(tree(), ".git"), "utf8").trim()).toEndWith(`/${NAME}1`);
  git(tree(), "checkout", "-qb", "a-branch-of-its-own");
  fs.writeFileSync(path.join(tree(), "notes.local"), "mine\n");
  noteWhileItStands();
  // A run's end keeps a branch not its own unless origin has it.
  const origin = `${repo}-origin.git`;
  git(repo, "clone", "-q", "--bare", repo, origin);
  git(repo, "remote", "add", "origin", origin);
  await endRun();
  const [t] = trash();
  hold(tree());
  makeDue(t);
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([]);
  expect(await restore()).toEqual([tree()]);
  expect(fs.readFileSync(path.join(tree(), "notes.local"), "utf8")).toBe("mine\n");
  expect(git(tree(), "symbolic-ref", "HEAD")).toBe("refs/heads/a-branch-of-its-own");
  expect(git(tree(), "status", "--porcelain")).toBe("");
  expect(git(other, "status", "--porcelain")).toBe("");
});

/** Note the tree, which git gave another name, with a birth `ms` after its own for each of `offsets`, then end its run. */
async function endedRunNotedBorn(...offsets: number[]): Promise<string> {
  namesake();
  await make();
  noteWhileItStands();
  const [[key, noted]] = Object.entries(JSON.parse(fs.readFileSync(heldRecordFile(), "utf8")).trees);
  const cut = key.lastIndexOf(":");
  const trees = Object.fromEntries(offsets.map((ms) => [`${key.slice(0, cut)}:${BigInt(key.slice(cut + 1)) + BigInt(ms) * 1_000_000n}`, noted]));
  fs.writeFileSync(heldRecordFile(), JSON.stringify({ trees }));
  await endRun();
  return trash()[0];
}

test("where a birth moves back, a folder born before its note is the noted tree and goes back", async () => {
  birthMoves.back = true;
  await endedRunNotedBorn(60_000);
  hold(tree());
  expect(await restore()).toEqual([tree()]);
});

test.each([
  ["born after its note, which took over the folder's number", true, [-60_000]],
  ["that two notes with its number could be", true, [60_000, 120_000]],
  ["born before its note where births never move", false, [60_000]],
])("a folder %s does not go back, and is kept", async (_what, moves, offsets) => {
  birthMoves.back = moves;
  const t = await endedRunNotedBorn(...offsets); // left young: on a Mac, making it due would move its birth
  hold(tree());
  expect(await restore()).toEqual([]);
  expect((await sweepTrashAtLowPriority(root())).held.map((h) => h.path)).toEqual([t]);
});

test("a folder born before the note of a tree no longer listed is any trash: kept while it may be a listed tree", async () => {
  birthMoves.back = true;
  const t = await endedRunNotedBorn(60_000);
  const stands = path.join(root(), "stands");
  fs.mkdirSync(stands);
  hold(stands);
  makeDue(t);
  const { swept, held } = await sweepTrashAtLowPriority(root());
  expect(swept).toEqual([]);
  expect(held).toHaveLength(1);
});

/** Two sweeps, then a daemon that starts afresh, then two more: the marked piece is still there with the file only it holds. */
async function staysKept(): Promise<string> {
  for (let n = 0; n < 2; n++) {
    for (let k = 0; k < 2; k++) {
      expect((await sweepTrashAtLowPriority(root())).swept).toEqual([]);
      expect(sweepTrashDetached(root(), () => {})).toEqual([]);
    }
    await heldTrashTick((l) => said.push(l), NO_SERVER)();
  }
  const [kept, ...more] = trash();
  expect(more).toEqual([]);
  expect(path.basename(kept)).toStartWith(KEPT_PREFIX);
  expect(fs.readFileSync(path.join(kept, "notes.local"), "utf8")).toBe("mine\n");
  expect(said.filter((l) => l.includes(`${kept} is kept`))).toHaveLength(1);
  return kept;
}

test("trash that may be a listed tree stays kept when its run resumes and makes the tree again", async () => {
  namesake();
  await make();
  fs.writeFileSync(path.join(tree(), "notes.local"), "mine\n");
  await endRun();
  makeDue(trash()[0]);
  hold(tree());
  await restore();
  expect(await restoreRunWorktree(repo, NAME, `codecast/${NAME}`, { noPorts: true })).toBe("restored");
  expect(fs.existsSync(tree())).toBe(true);
  const kept = await staysKept();
  hold();
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([]);
  letGo(kept);
  makeDue(trash()[0]);
  expect((await sweepTrashAtLowPriority(root())).swept).toHaveLength(1);
});

test("a noted tree made again, trashed before the next note, and made once more: its trash stays kept", async () => {
  namesake();
  await make();
  noteWhileItStands();
  git(repo, "worktree", "remove", "--force", tree());
  git(repo, "worktree", "add", "-q", tree(), `codecast/${NAME}`);
  fs.writeFileSync(path.join(tree(), "notes.local"), "mine\n");
  await endRun();
  makeDue(trash()[0]);
  hold(tree());
  await make();
  await staysKept();
});

test("a known tree goes back, and the newer trash beside it that nothing places stays kept", async () => {
  namesake();
  await make();
  noteWhileItStands();
  noteAgo(3 * TRASH_GRACE_MS);
  await endRun();
  const [old] = trash();
  trashedAgo(old, 120_000);
  // As a resumed run makes it, with a workspace record: a tree without one is deleted by its run's end at once.
  expect(await restoreRunWorktree(repo, NAME, `codecast/${NAME}`, { noPorts: true })).toBe("restored");
  fs.writeFileSync(path.join(tree(), "notes.local"), "mine\n");
  await endRun();
  for (const t of trash()) if (t !== old) trashedAgo(t, 10_000);
  hold(tree());
  expect(await restore()).toEqual([tree()]);
  expect(fs.existsSync(path.join(tree(), "notes.local"))).toBe(false);
  expect(trash()).toHaveLength(1);
  expect((await sweepTrashAtLowPriority(root())).held.map((h) => h.path)).toEqual(trash()); // too young for its mark, and kept
  makeDue(trash()[0]);
  await staysKept();
});

test("unplaced trash goes when every listed tree has stood since before it, and trash just made is kept before it is marked", async () => {
  namesake();
  await make();
  await endRun();
  const stands = path.join(root(), "stands");
  fs.mkdirSync(stands);
  hold(stands);
  noteHeldTrees();
  expect((await sweepTrashAtLowPriority(root())).held).toEqual([{ path: trash()[0], reason: expect.stringContaining("may be a tree") }]);
  noteAgo(3 * TRASH_GRACE_MS);
  const [t] = trash();
  makeDue(t);
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([t]);
});

test("a noted tree whose trash was moved to the repository's worktrees root goes back where it stood", async () => {
  const at = path.join(repo, ".claude", "worktrees", "elsewhere");
  git(repo, "worktree", "add", "-q", "-b", "elsewhere", at);
  hold(at);
  noteHeldTrees();
  fs.mkdirSync(root(), { recursive: true });
  fs.renameSync(at, path.join(root(), "_trash-moved"));
  expect(await restore()).toEqual([at]);
  expect(git(at, "symbolic-ref", "HEAD")).toBe("refs/heads/elsewhere");
});

test("its name in git taken by another worktree meanwhile, the tree gets a git directory of its own", async () => {
  await endedRun();
  const other = namesake();
  fs.writeFileSync(path.join(other, "staged.ts"), "theirs\n");
  git(other, "add", "staged.ts");
  const head = git(other, "rev-parse", "HEAD");
  hold(tree());
  expect(await restore()).toEqual([tree()]);
  expect(git(tree(), "rev-parse", "--absolute-git-dir")).not.toBe(git(other, "rev-parse", "--absolute-git-dir"));
  expect(git(tree(), "symbolic-ref", "HEAD")).toBe(`refs/heads/codecast/${NAME}`);
  expect(git(tree(), "status", "--porcelain")).toBe("");
  expect(git(other, "rev-parse", "HEAD")).toBe(head);
  expect(git(other, "status", "--porcelain")).toBe("A  staged.ts");
  expect(git(repo, "worktree", "list")).toContain(other);
});

test("trash a recheck or a sweep claimed goes back once no delete runs on the disk", async () => {
  for (const prefix of [CHECKING_PREFIX, SWEEPING_PREFIX]) {
    hold();
    await make();
    fs.writeFileSync(path.join(tree(), "notes.local"), "mine\n");
    if (prefix === CHECKING_PREFIX) await destroyWorkspace(repo, NAME, { force: true, despiteRuns: true });
    else await endRun();
    fs.renameSync(trash()[0], path.join(root(), `${prefix}x`));
    hold(tree());
    const from = said.length;
    const tick = heldTrashTick((l) => said.push(l), NO_SERVER);
    const lock = tryFileLockSync(sweepLockPath(root())!, { staleMs: 60_000 });
    await tick();
    expect(fs.existsSync(tree())).toBe(false);
    expect(said.at(-1)).toContain("another delete is running on this disk");
    lock!.release();
    await tick();
    expect(fs.readFileSync(path.join(tree(), "notes.local"), "utf8")).toBe("mine\n");
    expect(said.slice(from).some((l) => l.includes("files may be missing"))).toBe(prefix === SWEEPING_PREFIX);
    hold();
    await destroyWorkspace(repo, NAME, { force: true, despiteRuns: true });
    for (const t of trash()) fs.rmSync(t, { recursive: true });
  }
});

test("a tree listed through a symlink goes back, destroyed or ended", async () => {
  const link = path.join(base, "link");
  fs.symlinkSync(repo, link);
  const listed = path.join(link, ".codecast", "worktrees", NAME);
  await make();
  await endRun();
  hold(listed);
  expect(await restore()).toEqual([tree()]);
  hold();
  await destroyWorkspace(repo, NAME, { force: true, despiteRuns: true });
  hold(listed);
  expect(await restore()).toEqual([tree()]);
});

test("what was noted outlives a list that names the trash itself or cannot be read, and goes with the listing", async () => {
  namesake();
  await make();
  noteWhileItStands();
  await endRun();
  const [t] = trash();
  hold(tree(), t);
  expect(await restore()).toEqual([]);
  fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), "{");
  noteHeldTrees();
  hold(tree());
  expect(await restore()).toEqual([tree()]);
  hold();
  noteHeldTrees();
  expect(JSON.parse(fs.readFileSync(heldRecordFile(), "utf8"))).toEqual({ trees: {} });
});

test("trash that says where it stood goes when that is not listed, and goes back when it is, whatever git named it", async () => {
  namesake();
  await make();
  await endRun(true);
  const [t] = trash();
  expect(path.basename(t)).toEndWith(`@${NAME}`);
  hold(tree());
  makeDue(t);
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([]);
  expect(await restore()).toEqual([tree()]);

  hold();
  await make();
  await endRun(true);
  hold(path.join(root(), "gone"));
  const [again] = trash();
  makeDue(again);
  expect((await sweepTrashAtLowPriority(root())).swept).toEqual([again]);
});

test("a disk that has another number after a reboot changes nothing: the tree is known and goes back", async () => {
  namesake();
  await make();
  noteWhileItStands();
  await endRun();
  hold(tree());
  const stat = fs.statSync;
  const spy = spyOn(fs, "statSync").mockImplementation(((p: string, o?: { bigint?: boolean }) => {
    const st = stat(p, o as object) as unknown as { dev: bigint } | undefined;
    if (st && o?.bigint) st.dev += 1n;
    return st;
  }) as unknown as typeof fs.statSync);
  try {
    expect(await restore()).toEqual([tree()]);
  } finally {
    spy.mockRestore();
  }
});

test("a daemon that starts afresh lists a tree put back without its git directory", async () => {
  const t = await endedRun();
  hold(tree());
  fs.renameSync(t, tree()); // the last daemon stopped, or met a full disk, right after the move
  expect(() => git(tree(), "status")).toThrow();
  const tick = heldTrashTick((l) => said.push(l), NO_SERVER);
  for (let n = 0; n < 3; n++) await tick();
  expect(said).toEqual([expect.stringContaining("git lists it again")]);
  expect(git(tree(), "symbolic-ref", "HEAD")).toBe(`refs/heads/codecast/${NAME}`);
  expect(git(tree(), "status", "--porcelain")).toBe("");
});

test("a listed tree moved by hand keeps the git directory it has", async () => {
  await make();
  const moved = path.join(base, "moved");
  fs.renameSync(tree(), moved);
  hold(moved);
  const link = fs.readFileSync(path.join(moved, ".git"), "utf8");
  await restore();
  expect(said).toEqual([]);
  expect(fs.readFileSync(path.join(moved, ".git"), "utf8")).toBe(link);
});
