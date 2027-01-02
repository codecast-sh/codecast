// The commands around archived worktrees and the never-touch list, as a person or the daemon's host runs them, and the
// removal paths outside the disk sweep that must honour the list.
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { sweepHostDisk } from "../hostDiskSweep.js";
import { planArchive } from "../worktreeArchivePlan.js";
import { printPlan } from "./archiveCli.js";
import { readTreePolicy, treePolicyFile } from "./treePolicy.js";

setDefaultTimeout(60_000);

let home: string;
let repo: string;
let dir: IsolatedCodecastDir;
let savedHome: string | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const cast = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [path.resolve(import.meta.dir, "../main.ts"), "ws", ...args], { cwd, encoding: "utf-8", env: { ...process.env, CODECAST_NO_AUTOSTART: "1" } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

beforeEach(() => {
  dir = isolateCodecastDir();
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "archive-cli-")));
  savedHome = process.env.HOME;
  process.env.HOME = home;
  repo = path.join(home, "work", "app");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nnode_modules/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
});
afterEach(() => {
  process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
  dir.restore();
});

function oldTree(name: string): string {
  const tree = path.join(repo, ".codecast", "worktrees", name);
  git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, tree);
  fs.writeFileSync(path.join(tree, "work.txt"), `${name}\n`);
  fs.writeFileSync(path.join(tree, ".env"), "K=v\n");
  fs.mkdirSync(path.join(tree, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(tree, "node_modules", "dep", "big.js"), "x".repeat(300_000));
  const at = Date.now() - 10 * 86_400_000;
  const gitDir = git(tree, "rev-parse", "--absolute-git-dir");
  for (const root of [tree, gitDir]) execFileSync("find", [root, "-exec", "touch", "-h", "-d", new Date(at).toISOString(), "{}", "+"]);
  const log = path.join(gitDir, "logs", "HEAD");
  fs.writeFileSync(log, fs.readFileSync(log, "utf-8").replace(/> \d+ /g, `> ${Math.floor(at / 1000)} `));
  return tree;
}
const sweep = () => sweepHostDisk({ workDir: path.join(home, "work"), inUsePaths: [], processCwds: async () => [], processArgs: async () => [], log: () => {} });

test("the dry run names what would go and the room it frees, and changes nothing", async () => {
  const [one, two] = [oldTree("one"), oldTree("two")];
  const refs = git(repo, "for-each-ref");
  const objects = git(repo, "count-objects");
  const plan = (paths: string[] = []) => planArchive({ home, idleMs: 3 * 86_400_000, live: async () => ({ inUsePaths: paths, liveSessionIds: new Set() }), runTreesInUse: async () => new Set() });
  const { trees, freed } = await plan([two]);
  expect(trees.find((t) => t.path === one)?.archive).toMatchObject({ files: 2, private: [".env"] });
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((l: string) => void said.push(l));
  try { printPlan(trees, freed); } finally { log.mockRestore(); }
  expect(said.filter((l) => l.includes("outside git"))).toEqual(["    outside git  .env"]);
  expect(said.join("\n")).not.toContain("K=v");
  expect(trees.find((t) => t.path === two)?.stays).toBe("a live session sits in it");
  if (process.platform === "linux") expect(freed!).toBeGreaterThan(300_000);
  // A file with another name outside the trees gives no room back.
  fs.linkSync(path.join(one, "node_modules", "dep", "big.js"), path.join(home, "elsewhere.js"));
  if (process.platform === "linux") expect(freed! - (await plan([two])).freed!).toBeGreaterThanOrEqual(300_000);
  expect([git(repo, "for-each-ref"), git(repo, "count-objects")]).toEqual([refs, objects]);
  expect(fs.existsSync(path.join(process.env.CODECAST_DIR!, "kept-trees"))).toBe(false);
});

test("switched on, held, swept, listed and brought back, then acquired again with its work intact", async () => {
  const [one, two] = [oldTree("one"), oldTree("two")];
  expect(cast(repo, "archive", "--on", "--idle-days", "4").out).toContain("archiving is on here, for trees unused 4 day(s); nothing held");
  expect(cast(repo, "hold", two, "--reason", "keep it").out).toContain(`${two}  (keep it)`);
  expect(readTreePolicy()).toEqual({ archive: { on: true, idleDays: 4 }, hold: { host: null, paths: [{ path: two, reason: "keep it" }] } });
  expect((await sweep()).released).toEqual([one]);
  // Asked from another worktree of the repository, as an agent would.
  expect(cast(two, "archived").out).toMatch(/one .*uncommitted changes/);
  const back = cast(two, "unarchive", "one");
  expect(back.out.split("\n")[0]).toBe(one);
  expect(back.out).toContain("cast ws acquire one");
  expect([fs.readFileSync(path.join(one, "work.txt"), "utf-8"), fs.readFileSync(path.join(one, ".env"), "utf-8")]).toEqual(["one\n", "K=v\n"]);
  const { acquireWorkspace } = await import("./lifecycle.js");
  const again = await acquireWorkspace(repo, "one", { skipPool: true, despiteDiskHold: true });
  expect(again.workspace.path).toBe(one);
  expect(fs.readFileSync(path.join(one, "work.txt"), "utf-8")).toBe("one\n");

  expect(cast(repo, "unhold", two).out).toContain("nothing held");
  expect(cast(repo, "archive", "--off").out).toContain("archiving is off");
  expect((await sweep()).released).toEqual([]);
});

test("holding the host says how much room the kept records use, and holding a path does not", () => {
  fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "daemon.log.1"), "x".repeat(2 * 1024 * 1024));
  expect(cast(repo, "hold", repo).out).not.toContain("kept besides worktrees");
  const held = cast(repo, "hold", "--host", "--reason", "records are being kept").out;
  expect(held).toContain("the whole host: records are being kept");
  expect(held).toMatch(/kept besides worktrees: .*logs 2 MB.*GB free/);
  expect(cast(repo, "hold").out).toContain("kept besides worktrees");
});

test("unhold lets a piece of kept trash go, and leaves the list as it is", () => {
  const kept = path.join(repo, ".codecast", "worktrees", "_trash-kept-x");
  fs.mkdirSync(kept, { recursive: true });
  const held = path.join(repo, "held");
  cast(repo, "hold", held);
  expect(cast(repo, "unhold", kept)).toMatchObject({ out: expect.stringContaining("no longer kept") });
  expect(fs.readdirSync(path.dirname(kept)).filter((n) => n.startsWith("_trash-"))).toEqual([expect.stringMatching(/^_trash-[^@]+@let-go$/)]);
  expect(cast(repo, "hold").out).toContain(held);
});

test("no command writes over a list it cannot read", () => {
  fs.mkdirSync(path.dirname(treePolicyFile()), { recursive: true });
  fs.writeFileSync(treePolicyFile(), "{ broken");
  for (const args of [["archive", "--on"], ["hold", repo], ["unhold", "--host"]]) {
    const r = cast(repo, ...args);
    expect(r.code).toBe(1);
    expect(r.out).toContain("no worktree on this host is touched");
  }
  expect(fs.readFileSync(treePolicyFile(), "utf-8")).toBe("{ broken");
});

test("the warm pool, cast land prune and the levelling of a checkout honour the list", async () => {
  const tree = oldTree("pool-0");
  fs.mkdirSync(path.dirname(treePolicyFile()), { recursive: true });
  fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { paths: [tree] } }));
  const { writePoolState } = await import("./pool/state.js");
  const { drainPool } = await import("./pool/manager.js");
  const { writeState } = await import("./contract.js");
  writeState(repo, { name: "pool-0", path: tree, branch: "codecast/pool-0", resourceIndex: 0, state: "ready", ports: {}, env: {}, updatedAt: new Date().toISOString(), manifest: {} as any });
  writePoolState(repo, { version: 1, updatedAt: new Date().toISOString(), slots: [{ slotId: "pool-0", workspaceName: "pool-0", state: "ready" }] } as any);
  await drainPool(repo);
  expect(fs.readFileSync(path.join(tree, "work.txt"), "utf-8")).toBe("pool-0\n");

  const { pruneTree } = await import("../land/prune.js");
  const pruned = await pruneTree({ path: tree, primary: false, files: [], head: "", branch: "" } as any, repo);
  expect(pruned.error).toMatch(/never-touch/);
  const { heldReason } = await import("./treePolicy.js");
  // The checkout around a held tree may still be levelled, but not removed.
  expect([heldReason(repo, true), heldReason(repo)]).toEqual([null, expect.stringMatching(/never-touch/)]);
});
