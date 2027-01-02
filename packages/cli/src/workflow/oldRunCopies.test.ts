import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "../proc.js";
import { fakeGithub } from "../test-helpers/fakeGithub.js";
import { folderId } from "../workspace/madeTree.js";
import { findOldCopies } from "./oldRunCopies.js";
import { BACKLOG_SPACING, noteFile, tryDueCopies, tryLaterCopy } from "./runCopyLater.js";
import { RUN_COPY_MACHINES } from "./runOwnCopy.js";
import { claimRun } from "./runResume.js";

setDefaultTimeout(120_000);
const name = "change-ct-1";
const machine = () => "39fb0c61ff273cac";
let root: string, repo: string, tree: string, marker: string, state: string, log: string;
let saved: Record<string, string | undefined>;
let created: number;
let status: string;
let stations: Array<{ node_id: string; started_at?: number }>;
const write = (file: string, value: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
};
const checkpoint = (run = "one", worktree = name) =>
  write(path.join(repo, ".git/cast-line", worktree, "runs", run + ".json"), JSON.stringify({ run_id: run, context: { worktree, task_id: "ct-1" } }));
const call = async (route: string, body: Record<string, unknown>) => {
  expect(route).toBe("/cli/workflow-runs/list");
  return { runs: [{ _id: body.run_id, status, created_at: created, node_statuses: stations }] };
};
const scan = (opts: Parameters<typeof findOldCopies>[1] = {}) =>
  findOldCopies(call, { roots: [repo], machine, live: new Set(), busy: () => false, rollout: Infinity, ...opts });
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
function setup() {
  const start = new Date(Math.ceil(fs.statSync(tree).birthtimeMs) + 1);
  log = path.join(tree, ".codecast/logs", "setup-" + start.toISOString().replace(/[:.]/g, "-") + ".log");
  write(log, `=== workspace setup @ ${start.toISOString()} ===\ncwd: ${tree}\n=== setup complete ===\n`);
  Bun.sleepSync(Math.max(0, start.getTime() + 3 - Date.now()));
  fs.utimesSync(log, start, new Date(start.getTime() + 2));
  stations = [{ node_id: "start", started_at: start.getTime() + 1000 }];
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "old-copy-")));
  repo = path.join(root, "repo");
  tree = path.join(repo, ".codecast/worktrees", name);
  state = path.join(repo, ".codecast/workspaces", name, "state.json");
  marker = path.join(repo, ".git/codecast/run-copies/one.json");
  saved = { CODECAST_DIR: process.env.CODECAST_DIR };
  process.env.CODECAST_DIR = path.join(root, "cast");
  write(path.join(root, "cast/host-trees.json"), JSON.stringify({ hold: { host: true, paths: [] } }));
  write(path.join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(tree, { recursive: true });
  created = fs.statSync(tree).birthtimeMs - 1000;
  status = "completed";
  write(state, JSON.stringify({ name, manifest: {}, path: tree }));
  checkpoint();
  setup();
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test("a proved old copy goes through the ordinary checks without a comment", async () => {
  git("init", "-q", "-b", "main");
  const { env } = fakeGithub(root, repo);
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  write(path.join(repo, ".gitignore"), ".codecast/*\n");
  git("add", ".gitignore");
  git("-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "first");
  git("push", "-q", "origin", "main");
  fs.renameSync(tree, path.join(root, "fixture"));
  git("worktree", "add", "-q", "-b", name, tree, "main");
  setup();
  expect(await scan()).toEqual({ "new marker": 1 });
  const note = JSON.parse(fs.readFileSync(noteFile("one"), "utf8"));
  expect(note.at).toBe(fs.statSync(log).mtime.toISOString());
  expect(note.waits).toBe(true);
  const result = await tryLaterCopy("one", call, { live: async () => new Set(), checks: { machine, reservedFor: () => null, nothingOpen: () => {} } });
  expect(result).toContain("Removed the run's own copy");
  expect(fs.existsSync(tree)).toBe(false);
});

for (const [why, change] of [
  ["checkpoint does not name it", () => write(path.join(repo, ".git/cast-line", name, "runs/one.json"), JSON.stringify({ run_id: "one", context: {} }))],
  ["state absent", () => fs.renameSync(state, state + ".old")],
  ["state names another tree", () => write(state, JSON.stringify({ name, manifest: {}, path: repo }))],
  ["the run was over before the folder was made", () => { stations = [{ node_id: "start", started_at: created + 1 }]; }],
  ["no station right after the setup", () => { stations = [{ node_id: "start", started_at: Date.now() + 3_600_000 }]; }],
  ["the server names no station times", () => { stations = [{ node_id: "start" }]; }],
  ["run started later", () => { created = Date.now() + 1000; }],
  ["setup missing", () => fs.renameSync(log, log + ".old")],
  ["setup before birth", () => fs.renameSync(log, path.join(path.dirname(log), "setup-2020-01-01T00-00-00-000Z.log"))],
  ["first setup incomplete despite later success", () => {
    fs.copyFileSync(log, path.join(path.dirname(log), "setup-2099-01-01T00-00-00-000Z.log"));
    fs.appendFileSync(log, "interrupted");
  }],
  ["setup was for another folder", () => write(log, fs.readFileSync(log, "utf8").replace(tree, repo))],
  ["unreadable checkpoint", () => write(path.join(repo, ".git/cast-line/other/runs/other.json"), "{")],
  ["another checkpoint names it", () => checkpoint("two")],
  ["recorded session", () => write(state, JSON.stringify({ name, manifest: {}, path: tree, sessions: ["someone"] }))],
  ["run still active", () => { status = "running"; }],
  ["host not held", () => write(path.join(root, "cast/host-trees.json"), "{}")],
] as const) test(why, async () => {
  change();
  await scan();
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(noteFile("one"))).toBe(false);
  expect(fs.existsSync(tree)).toBe(true);
});

test("a run-copy host outside the backlog list does nothing", async () => {
  const other = RUN_COPY_MACHINES.find(id => id !== machine());
  expect(other).toBeDefined();
  expect(await scan({ machine: () => other! })).toEqual({});
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(noteFile("one"))).toBe(false);
});

const copyMarker = () => JSON.stringify({ run: "one", repo: path.join(repo, ".git"), tree, id: folderId(tree), at: new Date().toISOString() });

function holdTree() {
  write(path.join(root, "cast/host-trees.json"), JSON.stringify({ hold: { host: true, paths: [{ path: tree }] } }));
}

test("a held path is skipped before inspection with or without a marker", async () => {
  holdTree();
  const busy = () => { throw new Error("inspected a held path"); };
  expect(await scan({ busy })).toEqual({});
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(noteFile("one"))).toBe(false);
  const original = copyMarker();
  write(marker, original);
  expect(await scan({ busy })).toEqual({});
  expect(fs.readFileSync(marker, "utf8")).toBe(original);
  expect(fs.existsSync(noteFile("one"))).toBe(false);
});

test("a hold added while checking a run prevents both writes", async () => {
  await scan({ busy: () => { holdTree(); return false; } });
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(noteFile("one"))).toBe(false);
});

test("outside the list, after rollout, or while in use, no marker", async () => {
  await scan({ machine: () => "other" });
  await scan({ rollout: 0 });
  await scan({ live: new Set(["one"]) });
  await scan({ busy: () => true });
  const claim = claimRun("one");
  if ("heldBy" in claim) throw new Error("unexpected claim");
  try { await scan(); } finally { claim.release(); }
  expect(fs.existsSync(marker)).toBe(false);
});

test("a marker alone suffices and a settled copy is left alone thereafter", async () => {
  git("init", "-q", "-b", "main");
  const original = copyMarker();
  write(marker, original);
  write(log, "no log needed");
  expect(await scan()).toEqual({ "existing marker": 1 });
  expect(fs.readFileSync(marker, "utf8")).toBe(original);
  const checks = { machine, reservedFor: () => "legal records" };
  expect(await tryLaterCopy("one", call, { checks, live: async () => new Set() })).toContain("stays");
  await scan();
  expect(fs.existsSync(noteFile("one"))).toBe(false);
  fs.renameSync(tree, tree + "-old");
  fs.mkdirSync(tree);
  write(marker, JSON.stringify({ ...JSON.parse(original), id: folderId(tree) }));
  expect(await scan()).toEqual({ "existing marker": 1 });
});

test("a failed run waits, and a dry pass writes nothing", async () => {
  status = "failed";
  write(state, JSON.stringify({ name, manifest: {}, path: tree, sessions: [] }));
  expect(await scan({ dryRun: true })).toEqual({ "new marker": 1 });
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(noteFile("one"))).toBe(false);
  await scan();
  expect(await tryLaterCopy("one", call)).toContain("its copy waits");
  expect(fs.existsSync(tree)).toBe(true);
});

test("overdue first tries still start minutes apart", async () => {
  const other = path.join(path.dirname(tree), "other");
  fs.mkdirSync(other);
  checkpoint("two", "other");
  write(path.join(repo, ".git/codecast/run-copies/two.json"), JSON.stringify({
    run: "two", tree: other, repo: path.join(repo, ".git"), id: folderId(other), at: new Date().toISOString(),
  }));
  await scan();
  // Folders are listed in another order on each file system, so either can be first.
  const [first, second] = ["one", "two"].map((run) => JSON.parse(fs.readFileSync(noteFile(run), "utf8"))).sort((a, b) => a.next - b.next);
  expect(second.next - first.next).toBeGreaterThanOrEqual(BACKLOG_SPACING);
  const started: string[] = [];
  const tick = (now: number) => tryDueCopies(() => {}, async run => { started.push(run); return run; }, now);
  await tick(second.next);
  await tick(second.next + 1);
  expect(started).toEqual([first.run]);
  await tick(second.next + BACKLOG_SPACING);
  expect(started).toEqual([first.run, second.run]);
});

test("a nested checkpoint cannot give the same name in the main checkout a marker", async () => {
  const parent = path.join(repo, ".codecast/worktrees/parent");
  write(path.join(repo, ".git/cast-line", name, "runs/one.json"), JSON.stringify({
    run_id: "one", context: { worktree: name, project_path: parent },
  }));
  await scan();
  expect(fs.existsSync(marker)).toBe(false);
  tree = path.join(parent, ".codecast/worktrees", name);
  fs.mkdirSync(tree, { recursive: true });
  write(path.join(parent, ".codecast/workspaces", name, "state.json"), JSON.stringify({ name, manifest: {}, path: tree }));
  setup();
  expect(await scan()).toEqual({ "new marker": 1 });
  expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toMatchObject({ tree, repo: path.join(repo, ".git") });
});
