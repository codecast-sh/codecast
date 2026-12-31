// Every way codecast has to carry a whole repository to another machine or into
// another repository leaves the refs over its snapshot chains (snapshotRefs.ts)
// behind. Real git and rsync on both sides; a stand-in ssh runs each host
// command here.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { carryRepoToHost } from "./cloud/env/apply.js";
import { snapshotRefSweep } from "./hosts/image.js";
import { pullPath, pushPath, type RemoteHost } from "./remote/session-move.js";
import { awaitRun, localTransport, planRun, submitRun } from "./run/client.js";
import { HEAD_REF_PREFIX, REPLACED_REF_PREFIX, holdExistingHeads } from "./snapshotRefs.js";
import { createTurnSnapshot, snapshotStateDir } from "./treeSnapshot.js";
import { runSide, type SnapshotResult } from "./cloud/syncSide.js";

setDefaultTimeout(180_000);

let dir: string, home: string, hostHome: string, repo: string, host: RemoteHost;
let saved: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: "pipe", env: process.env }).trim();
const write = (root: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const kept = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname)", HEAD_REF_PREFIX, REPLACED_REF_PREFIX).split("\n").filter(Boolean);
/** Every repository under `root`, bare ones too, that holds a ref over a chain or a chain's head file. */
const holders = (root: string) => spawnSync("find", [root, "-name", "HEAD", "-not", "-path", "*/logs/*", "-not", "-path", "*/refs/*", "-not", "-path", "*/worktrees/*"], { encoding: "utf-8" }).stdout.split("\n").filter(Boolean)
  .map((f) => path.dirname(f)).filter((d) => kept(d).length > 0 || spawnSync("find", [d, "-name", "wip.head"], { encoding: "utf-8" }).stdout !== "");
/** The commits of `cwd`'s chains that `other` has, under a ref or not. */
const chainIn = (other: string, cwd: string) => git(cwd, "for-each-ref", "--format=%(objectname)", HEAD_REF_PREFIX, REPLACED_REF_PREFIX).split("\n").filter((sha) => spawnSync("git", ["-C", other, "cat-file", "-e", sha], { env: process.env }).status === 0);
const reposUnder = (root: string) => spawnSync("find", [root, "-name", "HEAD", "-not", "-path", "*/logs/*", "-not", "-path", "*/refs/*"], { encoding: "utf-8" }).stdout.split("\n").filter(Boolean).length;

beforeEach(async () => {
  saved = { ...process.env };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "snaprefs-copies-")));
  home = path.join(dir, "home");
  hostHome = path.join(dir, "host");
  const bin = path.join(dir, "bin");
  for (const d of [home, path.join(hostHome, "src"), bin]) fs.mkdirSync(d, { recursive: true });
  process.env.HOME = home;
  delete process.env.CODECAST_DIR;
  process.env.CAST_RUN_LOCAL_DIR = path.join(dir, "records");
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@local\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in *@host.invalid|host.invalid) shift; break;; esac; shift; done\nHOME=${hostHome} exec /bin/sh -c "$*"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "scp"), '#!/bin/sh\nwhile [ $# -gt 2 ]; do shift; done\nto=${2#*:}\n[ "$1" -ef "$to" ] || cp "$1" "$to"\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  host = { address: "host.invalid", user: "u", keyPath: "/dev/null", remoteBaseDir: path.join(hostHome, "work"), homeDir: hostHome };

  // A checkout and a worktree with a present chain each, and a chain that was replaced.
  repo = path.join(home, "src", "app");
  write(repo, "a.txt", "0\n");
  git(home, "init", "-q", repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const tree = path.join(home, "trees", "w1");
  git(repo, "worktree", "add", "-q", "-b", "w1", tree);
  for (const [cwd, text, restart] of [[repo, "1\n", false], [repo, "2\n", true], [tree, "3\n", false]] as const) {
    write(cwd, "a.txt", text);
    await createTurnSnapshot(cwd, { restart });
  }
  expect(kept(repo).length).toBe(3);
});

afterEach(() => {
  process.env = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a session's move, there and back, and a folder that holds the repository", async () => {
  const brought = await pushPath(host, repo);
  const there = path.join(hostHome, "src", "app");
  expect(git(there, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
  expect(holders(hostHome)).toEqual([]);
  expect(chainIn(there, repo)).toEqual([]);

  // The host's own chain stays on the host.
  const before = kept(repo);
  write(there, "a.txt", "host\n");
  await createTurnSnapshot(there, {});
  expect(kept(there).length).toBe(1);
  await pullPath(host, brought);
  expect(kept(repo)).toEqual(before);
  expect(chainIn(repo, repo).length).toBe(3);

  const folder = path.join(home, "stuff");
  write(folder, "notes.txt", "notes\n");
  fs.cpSync(repo, path.join(folder, "clones/app"), { recursive: true });
  expect(kept(path.join(folder, "clones/app")).length).toBe(3);
  await pushPath(host, folder);
  expect(fs.existsSync(path.join(hostHome, "stuff/notes.txt"))).toBe(true);
  expect(holders(path.join(hostHome, "stuff"))).toEqual([]);
});

test("the hosts sync", async () => {
  const snapshot = await runSide<SnapshotResult>({ op: "snapshot", cwd: repo, commit: true, ref: "refs/codecast/cloud-env" });
  const { remote } = await carryRepoToHost(host, { key: "app", root: repo, name: "app", snapshot, branches: { main: git(repo, "rev-parse", "main"), w1: git(repo, "rev-parse", "w1") }, branchesKey: "app-branches" }, () => {});
  expect(git(remote, "rev-parse", "w1")).toBe(git(repo, "rev-parse", "w1"));
  expect(reposUnder(hostHome)).toBeGreaterThan(0);
  expect(holders(hostHome)).toEqual([]);
  expect(chainIn(remote, repo)).toEqual([]);
});

test("cast run's mirror of the host's checkout, and the host's checkout from the laptop", async () => {
  // The host's own checkout is the one with the chains: the mirror is cloned from it.
  const checkout = path.join(hostHome, "src", "app");
  fs.cpSync(repo, checkout, { recursive: true });
  expect(kept(checkout).length).toBe(3);
  const io = { out: () => {}, err: () => {} };
  const transport = localTransport(hostHome);
  const rec = await submitRun({ plan: planRun(repo, ["cat", "a.txt"]), transport, host: { id: "local", address: "localhost", user: "", keyPath: "", local: hostHome }, hostRepo: checkout, env: {}, quiet: true, io });
  expect(await awaitRun(transport, rec, io, { quiet: true })).toBe(0);
  const mirrors = holders(hostHome).filter((d) => d !== path.join(checkout, ".git"));
  expect(spawnSync("find", [hostHome, "-name", "app-*.git"], { encoding: "utf-8" }).stdout).not.toBe("");
  expect(mirrors).toEqual([]);
});

test("a machine made from an image drops them from its copy, and its own daemon does not set them again", async () => {
  // The image copies the disk; the source's worktrees are pruned from the copy before this step.
  const copy = path.join(hostHome, "work", "app");
  fs.cpSync(repo, copy, { recursive: true });
  const branches = git(copy, "for-each-ref", "refs/heads");
  const source = kept(repo);
  expect(spawnSync("sh", ["-c", snapshotRefSweep('"$1"'), "sh", copy]).status).toBe(0);
  expect(holders(copy)).toEqual([]);
  expect(git(copy, "for-each-ref", "refs/heads")).toBe(branches);
  await holdExistingHeads({ roots: [copy], log: () => {}, pauseMs: 0 });
  expect(kept(copy)).toEqual([]);
  expect(kept(repo)).toEqual(source);
  expect(fs.existsSync(path.join((await snapshotStateDir(repo))!, "wip.head"))).toBe(true);
  expect(spawnSync("sh", ["-c", snapshotRefSweep('"$1"'), "sh", path.join(dir, "no-such")]).status).toBe(0);
});
