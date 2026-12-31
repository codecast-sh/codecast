// What a start does with the worktree an earlier run of the task left on another branch: it takes it over only when
// nothing refuses, and a refusal leaves branch, index and files as they were. Real git, fake transcripts.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readState } from "../workspace/contract";
import { acquireWorkspace } from "../workspace/lifecycle";
import { putChangeInWorktree, refreezeSessionChange, writeFrozenChange } from "./flowChange";
import { checkEarlierTree } from "./freezeChecks";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const saved: Record<string, string | undefined> = {};
let sandbox = "";

beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-earlier-tree-")));
  for (const [k, v] of Object.entries({ ...ENV, HOME: sandbox, CODECAST_DIR: path.join(sandbox, ".codecast") })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// The base commit is an hour old, so the transcripts' writes (seconds ago) come after it.
const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: HOUR_AGO, GIT_COMMITTER_DATE: HOUR_AGO } }).replace(/\n$/, "");
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };

// Each test its own state dir: the sync ledger store is cached per path.
let worlds = 0;
const freshState = () => { process.env.CODECAST_DIR = path.join(sandbox, `.codecast-${++worlds}`); };

function transcript(sessionId: string, conversationId: string, lines: object[]) {
  const dir = path.join(sandbox, ".claude", "projects", "-sandbox");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const ledgerFile = path.join(process.env.CODECAST_DIR!, "sync-ledger.json");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, "utf-8")) : {};
  ledger[file] = { lastSyncedAt: Date.now(), lastSyncedPosition: 0, messageCount: lines.length, conversationId, sourceGeneration: { client: "claude", sessionId, dev: 0, ino: 0, birthtimeMs: 0, unit: "bytes", watermark: 0, prefixProven: true } };
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger));
}
const at = (ms: number) => new Date(Date.now() - ms).toISOString();
const tool = (cwd: string, name: string, input: object, ms: number) => ({ type: "assistant", timestamp: at(ms), cwd, message: { role: "assistant", content: [{ type: "tool_use", id: `t${Math.random()}`, name, input }] } });

// ct-101654 on Nov 26: the run's worktree, named per flow and task, still held the first run's -ledger branch when a
// second run on the task brought -checks, and the refreeze stopped the run on the mismatch (ct-101845). Each run here
// puts its change in the workspace as `cast flow run` does: acquire on the change's branch, then the earlier tree.
test("each run on the task with a new branch gets the workspace on that branch, its record agreeing, and the old branch keeps its work", async () => {
  const here = path.join(sandbox, "here-reused");
  fs.mkdirSync(here);
  git(here, "init", "-q", "-b", "main");
  write(here, ".codecast/workspace.toml", "[setup]\ninstall = []\n");
  write(here, ".gitignore", ".codecast/worktrees/\n.codecast/workspaces/\n.codecast/logs/\n");
  write(here, "a.txt", "base\n");
  git(here, "add", "-A");
  git(here, "commit", "-qm", "base");
  const tips: Record<string, string> = {};
  for (const b of ["ledger", "checks", "model"]) {
    git(here, "switch", "-qc", `ct-1-${b}`, "main");
    write(here, `${b}.txt`, `${b}\n`);
    git(here, "add", "-A");
    git(here, "commit", "-qm", b);
    tips[b] = git(here, "rev-parse", "HEAD");
  }
  git(here, "switch", "-q", "main");
  const slug = "change-ct-1";
  freshState();
  const hands = { live: async () => [], stop: async () => {}, taskSessions: async (task: string) => (task === "ct-1" ? ["jx7hand0000"] : []) };
  const run = async (b: string) => {
    const earlier = readState(here, slug)?.path;
    await putChangeInWorktree(here, slug, earlier && fs.existsSync(earlier) ? earlier : null, { branch: `ct-1-${b}`, tip: tips[b] }, "ct-1", async () => {
      await acquireWorkspace(here, slug, { branch: `ct-1-${b}`, skipPool: true });
    }, hands);
    const tree = readState(here, slug)!.path;
    expect(readState(here, slug)!.branch).toBe(`ct-1-${b}`);
    expect(git(tree, "symbolic-ref", "--short", "HEAD")).toBe(`ct-1-${b}`);
    expect(git(tree, "rev-parse", "HEAD")).toBe(tips[b]);
    return tree;
  };

  // The first run leaves work it never committed.
  const first = await run("ledger");
  write(first, "ledger.txt", "ledger, unfinished\n");
  write(first, "notes.md", "left behind\n");
  transcript("hand-of-ct-1", "jx7hand0000", [
    tool(first, "Write", { file_path: path.join(first, "ledger.txt"), content: "ledger, unfinished\n" }, 2_000),
    tool(first, "Write", { file_path: path.join(first, "notes.md"), content: "left behind\n" }, 1_000),
  ]);
  const second = await run("checks");
  // The old branch only gained its leftovers, on top of where it was.
  expect(git(here, "rev-parse", "ct-1-ledger^")).toBe(tips.ledger);
  expect(git(here, "show", "ct-1-ledger:ledger.txt")).toBe("ledger, unfinished");
  expect(git(here, "show", "ct-1-ledger:notes.md")).toBe("left behind");
  expect(git(second, "status", "--porcelain")).toBe("");
  const third = await run("model");
  expect(git(here, "rev-parse", "ct-1-checks")).toBe(tips.checks);

  const runDir = path.join(sandbox, "run-dir-reused");
  writeFrozenChange(runDir, { source: "branch", session: "jx7aaaa", base: tips.model, tip: tips.model, branch: "ct-1-model", worktree: slug, paths: ["model.txt"], shared: [], held: [] });
  const refrozen = await refreezeSessionChange(here, runDir, third);
  expect(refrozen.moved).toBe(false);
  expect(refrozen.change.tip).toBe(tips.model);
}, 120_000);

// ct-119251, Dec 26: a start committed all 2,442 files somebody had saved uncommitted in a task's worktree, on that
// worktree's own branch, and only then found the worktree on the host's never-touch list and refused.
describe("an earlier run's worktree on another branch, taken over by a new run", () => {
  const slug = "change-ct-1";
  const hands = { live: async () => [], stop: async () => {}, taskSessions: async () => ["jx7hand0000"] };

  /** A repo whose workspace for the task sits on `other`, holding one staged, one unstaged and one untracked file. */
  async function world(name: string) {
    freshState();
    const here = path.join(sandbox, name);
    fs.mkdirSync(here);
    git(here, "init", "-q", "-b", "main");
    write(here, ".codecast/workspace.toml", "[setup]\ninstall = []\n");
    write(here, ".gitignore", ".codecast/worktrees/\n.codecast/workspaces/\n.codecast/logs/\n");
    for (const f of ["a.txt", "b.txt"]) write(here, f, "base\n");
    git(here, "add", "-A");
    git(here, "commit", "-qm", "base");
    git(here, "branch", "other");
    git(here, "branch", "wanted");
    await acquireWorkspace(here, slug, { branch: "other", skipPool: true });
    const tree = readState(here, slug)!.path;
    write(tree, "a.txt", "staged\n");
    git(tree, "add", "a.txt");
    write(tree, "b.txt", "not staged\n");
    write(tree, "c.txt", "new\n");
    const index = git(tree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const seen = () => ({ refs: git(here, "for-each-ref"), index: fs.readFileSync(index).toString("base64"), status: execFileSync("git", ["-C", tree, "status", "--porcelain"], { encoding: "utf-8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }) });
    let acquired = 0;
    const takeOver = () => putChangeInWorktree(here, slug, tree, { branch: "wanted", tip: git(here, "rev-parse", "wanted") }, "ct-1", async () => { acquired++; await acquireWorkspace(here, slug, { branch: "wanted", skipPool: true }); }, hands);
    const check = () => checkEarlierTree(slug, tree, "wanted", [], "ct-1", here, hands);
    const wrote = (who: string, ...files: string[]) => transcript(`${name}-${who}`, who, files.map((f) => tool(tree, "Write", { file_path: path.join(tree, f), content: fs.readFileSync(path.join(tree, f), "utf-8") }, 1_000)));
    return { here, tree, seen, takeOver, check, wrote, acquired: () => acquired };
  }

  async function refuses(w: Awaited<ReturnType<typeof world>>, words: RegExp) {
    const before = w.seen();
    await expect(w.check()).rejects.toThrow(words);
    await expect(w.takeOver()).rejects.toThrow(words);
    expect(w.seen()).toEqual(before);
    expect(w.acquired()).toBe(0);
  }

  test("on the host's never-touch list it is refused with nothing committed, index included", async () => {
    const w = await world("held");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { paths: [{ path: w.tree, reason: "saved work" }] } }));
    await refuses(w, /never-touch list: saved work/);
  });

  test("files no session of the task wrote are refused by name, and nothing is committed", async () => {
    const w = await world("strangers");
    w.wrote("jx7hand0000", "a.txt");
    w.wrote("jx7else0000", "b.txt");
    await refuses(w, /b\.txt, c\.txt/);
  });

  test("a file another session wrote too is not the task's alone", async () => {
    const w = await world("both");
    w.wrote("jx7else0000", "b.txt");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    await refuses(w, /\(b\.txt\)/);
  });

  test("a release that fails puts the branch back, index and files as they were", async () => {
    const w = await world("fails");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    const before = w.seen();
    const lifecycle = await import("../workspace/lifecycle");
    const release = spyOn(lifecycle, "releaseWorkspace").mockImplementation(async () => { throw new Error("no room"); });
    try { await expect(w.takeOver()).rejects.toThrow("no room"); } finally { release.mockRestore(); }
    expect(w.seen()).toEqual(before);
  });

  test("a release that fails once the files are gone leaves the commit on the branch", async () => {
    const w = await world("half");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    const lifecycle = await import("../workspace/lifecycle");
    const release = spyOn(lifecycle, "releaseWorkspace").mockImplementation(async () => { fs.renameSync(w.tree, `${w.tree}-gone`); throw new Error("no room"); });
    try { await expect(w.takeOver()).rejects.toThrow("no room"); } finally { release.mockRestore(); }
    expect(git(w.here, "show", "other:c.txt")).toBe("new");
  });

  test("the task's own leftovers are committed on that branch and the run gets its worktree", async () => {
    const w = await world("own");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    await w.check();
    await w.takeOver();
    expect(git(w.here, "show", "--name-only", "--format=%s", "other").split("\n").filter(Boolean)).toEqual(["Left uncommitted by an earlier run on ct-1", "a.txt", "b.txt", "c.txt"]);
    expect(git(readState(w.here, slug)!.path, "symbolic-ref", "--short", "HEAD")).toBe("wanted");
  });

  test("a file staged past an ignore rule is kept with the rest", async () => {
    const w = await world("forced");
    fs.appendFileSync(path.join(w.here, ".git", "info", "exclude"), "*.log\n");
    write(w.tree, "keep.log", "kept\n");
    git(w.tree, "add", "-f", "keep.log");
    write(w.tree, "noise.log", "left out\n");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt", "keep.log");
    await w.takeOver();
    expect(git(w.here, "show", "--name-only", "--format=", "other").split("\n")).toEqual(["a.txt", "b.txt", "c.txt", "keep.log"]);
    expect(git(w.here, "show", "other:keep.log")).toBe("kept");
  });

  test("on a machine held as a whole a retry on the change's own branch goes on, while a path held by name still refuses it", async () => {
    const w = await world("line-host");
    git(w.tree, "reset", "-q", "--hard");
    git(w.tree, "clean", "-qfd");
    const list = path.join(process.env.CODECAST_DIR!, "host-trees.json");
    const again = () => putChangeInWorktree(w.here, slug, w.tree, { branch: "other", tip: git(w.here, "rev-parse", "other") }, "ct-1", async () => { await acquireWorkspace(w.here, slug, { branch: "other", skipPool: true }); }, hands);
    fs.writeFileSync(list, JSON.stringify({ hold: { host: "line host" } }));
    await again();
    expect(readState(w.here, slug)!.path).toBe(w.tree);
    expect(git(w.tree, "symbolic-ref", "--short", "HEAD")).toBe("other");
    // Another branch means releasing the tree, which the hold on the host forbids.
    await expect(w.takeOver()).rejects.toThrow("never-touch list: line host");
    fs.writeFileSync(list, JSON.stringify({ hold: { host: "line host", paths: [{ path: w.tree, reason: "saved work" }] } }));
    await expect(again()).rejects.toThrow("never-touch list: saved work");
  });
});
