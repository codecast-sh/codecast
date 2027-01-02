import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace } from "../workspace/lifecycle.js";
import { releaseLine, releaseRemoteWorkspace } from "./releaseRemote.js";
import type { RemoteHost } from "../remote/session-move.js";

// A cloud start whose placement was refused gives its worktree up only when it made the tree under a name it made up,
// and then only through the host's plain `cast ws destroy`, whose guard decides. A fake ssh runs each command here,
// against a temporary repository, with `cast` as this checkout's CLI. Contents are invented.

// Each destroy starts the CLI twice, which a busy machine does not finish in the default 5 seconds.
setDefaultTimeout(60_000);

const CLI = path.resolve(import.meta.dir, "../main.ts");
const saved = { ...process.env };
let dir: string;
let repo: string;
const host: RemoteHost = { address: "cloud-test.invalid", user: "ubuntu", keyPath: "/test key", remoteBaseDir: "/w" } as RemoteHost;

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sent = () => (fs.existsSync(path.join(dir, "ssh.log")) ? fs.readFileSync(path.join(dir, "ssh.log"), "utf-8").split("\n").filter(Boolean) : []);
const tree = (name: string) => path.join(repo, ".codecast/worktrees", name);
const acquire = async (name: string) => (await acquireWorkspace(repo, name, { skipHooks: true, skipPool: true, noPorts: true, skipSetup: true })).workspace;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-remote-")));
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(dir, "home/.codecast"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  fs.appendFileSync(path.join(repo, ".git/info/exclude"), ".codecast/workspaces/\n.codecast/worktrees/\n");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require("node:fs"), { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("-G")) process.exit(0);
let command = args.at(-1);
fs.appendFileSync(process.env.RELEASE_TEST_LOG, JSON.stringify(command) + "\\n");
// The connection drops after destroy ran to the end: its output never arrives.
if (process.env.RELEASE_TEST_DROP) { command = command.split("cast ws destroy").join(process.env.RELEASE_TEST_CAST + " ws destroy"); spawnSync("/bin/sh", ["-c", command], { stdio: "ignore" }); process.stderr.write("Connection to cloud-test.invalid closed by remote host.\\n"); process.exit(255); }
if (process.env.RELEASE_TEST_DOWN) { process.stderr.write("ssh: connect to host cloud-test.invalid port 22: Connection refused\\n"); process.exit(255); }
// A host cast from before the guard: its destroy help names no --force.
if (process.env.RELEASE_TEST_OLD_CAST) command = command.replace("cast ws destroy --help", "printf 'Usage: cast ws destroy [options] <name>\\\\n'");
command = command.split("cast ws destroy").join(process.env.RELEASE_TEST_CAST + " ws destroy");
const r = spawnSync("/bin/sh", ["-c", command], { stdio: "inherit" });
process.exit(r.status ?? 1);
`, { mode: 0o700 });
  Object.assign(process.env, {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: path.join(dir, "home"),
    CODECAST_DIR: path.join(dir, "home/.codecast"),
    CODECAST_NO_AUTOSTART: "1",
    RELEASE_TEST_LOG: path.join(dir, "ssh.log"),
    RELEASE_TEST_CAST: `${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(CLI)}`,
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  try { git(repo, "worktree", "prune"); } catch { /* gone */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** No command sent carries --force once the help probe (`cast ws destroy --help`, `grep -q -e --force`) is taken out of it. */
const noForce = () => {
  for (const c of sent()) expect(c.replace("cast ws destroy --help", "").replace("grep -q -e --force", "")).not.toContain("--force");
};

describe("a refused placement's worktree", () => {
  test("a tree that was on the host already (created false) stays, and nothing is sent", async () => {
    const ws = await acquire("cloud-aaaaaa");
    const r = releaseRemoteWorkspace(host, repo, { name: ws.name, created: false }, { nameMadeHere: true });
    expect(r).toEqual({ removed: false, kept: expect.stringContaining("did not make it") });
    expect(fs.existsSync(tree("cloud-aaaaaa"))).toBe(true);
    expect(sent()).toEqual([]);
  });

  test("a tree with an unsaved file stays: the host's guard refuses, and its reason is named", async () => {
    await acquire("cloud-bbbbbb");
    fs.writeFileSync(path.join(tree("cloud-bbbbbb"), "invented-notes.txt"), "an unsaved invented line\n");
    const r = releaseRemoteWorkspace(host, repo, { name: "cloud-bbbbbb", created: true }, { nameMadeHere: true });
    expect(r.removed).toBe(false);
    expect(r.kept).toContain("invented-notes.txt");
    expect(fs.readFileSync(path.join(tree("cloud-bbbbbb"), "invented-notes.txt"), "utf-8")).toBe("an unsaved invented line\n");
    noForce();
  });

  test("a host on its own never-touch list keeps the tree, and that counts as kept with the reason", async () => {
    await acquire("cloud-hhhhhh");
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { host: "invented hold" } }));
    const r = releaseRemoteWorkspace(host, repo, { name: "cloud-hhhhhh", created: true }, { nameMadeHere: true });
    expect(r).toEqual({ removed: false, kept: expect.stringContaining("invented hold") });
    expect(releaseLine(r, { name: "cloud-hhhhhh", path: tree("cloud-hhhhhh") }, "h-123")).toStartWith("kept worktree cloud-hhhhhh at ");
    expect(fs.existsSync(tree("cloud-hhhhhh"))).toBe(true);
    noForce();
  });

  test("this start's own fresh tree, under a name it made up, goes", async () => {
    await acquire("cloud-cccccc");
    const r = releaseRemoteWorkspace(host, repo, { name: "cloud-cccccc", created: true }, { nameMadeHere: true });
    expect(r).toEqual({ removed: true });
    expect(fs.existsSync(tree("cloud-cccccc"))).toBe(false);
    noForce();
  });

  test("a second start of the same row: the first, refused with created true under the row's name, keeps the tree", async () => {
    // The first start made the tree under the row's name; the second attached to it and was placed.
    await acquire("row-name");
    const r = releaseRemoteWorkspace(host, repo, { name: "row-name", created: true }, { nameMadeHere: false });
    expect(r).toEqual({ removed: false, kept: expect.stringContaining("name came from the row") });
    expect(fs.existsSync(tree("row-name"))).toBe(true);
    expect(sent()).toEqual([]);
  });

  test("a host cast without the destroy guard keeps the tree, and its destroy never runs", async () => {
    process.env.RELEASE_TEST_OLD_CAST = "1";
    await acquire("cloud-dddddd");
    const r = releaseRemoteWorkspace(host, repo, { name: "cloud-dddddd", created: true }, { nameMadeHere: true });
    expect(r).toEqual({ removed: false, kept: expect.stringContaining("no destroy guard") });
    expect(fs.existsSync(tree("cloud-dddddd"))).toBe(true);
    noForce();
  });

  test("a host that cannot be reached: the removal is not confirmed, and the line says why, never throwing", () => {
    process.env.RELEASE_TEST_DOWN = "1";
    const r = releaseRemoteWorkspace(host, repo, { name: "cloud-eeeeee", created: true }, { nameMadeHere: true });
    expect(r.removed).toBe(false);
    expect(r.kept).toContain("Connection refused");
    const line = releaseLine(r, { name: "cloud-eeeeee", path: tree("cloud-eeeeee") }, "h-123");
    expect(line).not.toContain("kept");
    expect(line).toContain("not confirmed");
    expect(line).toContain(tree("cloud-eeeeee"));
  });

  test("a connection that drops after destroy ran: not confirmed, never \"kept\", with name, path, host and cause", async () => {
    await acquire("cloud-gggggg");
    process.env.RELEASE_TEST_DROP = "1";
    const r = releaseRemoteWorkspace(host, repo, { name: "cloud-gggggg", created: true }, { nameMadeHere: true });
    expect(r.removed).toBe(false);
    expect(fs.existsSync(tree("cloud-gggggg"))).toBe(false);
    const line = releaseLine(r, { name: "cloud-gggggg", path: tree("cloud-gggggg") }, "h-123");
    expect(line).not.toMatch(/kept|did not remove/);
    expect(line).toContain("cloud-gggggg");
    expect(line).toContain(tree("cloud-gggggg"));
    expect(line).toContain("h-123");
    expect(line).toContain("exit 255");
    expect(r.kept).toContain("not confirmed");
    noForce();
  });

  test("no command sent ever carries --force as an option", async () => {
    await acquire("cloud-ffffff");
    releaseRemoteWorkspace(host, repo, { name: "cloud-ffffff", created: true }, { nameMadeHere: true });
    expect(sent().length).toBe(1);
    expect(sent()[0]).not.toMatch(/destroy --force|--force cloud/);
  });

  test("the line names the worktree, its path, the host and why", () => {
    expect(releaseLine({ removed: false, kept: "its name came from the row" }, { name: "row-name", path: "/w/repo/.codecast/worktrees/row-name" }, "h-123"))
      .toBe("kept worktree row-name at /w/repo/.codecast/worktrees/row-name on h-123: its name came from the row");
    expect(releaseLine({ removed: true }, { name: "cloud-1", path: "/p" }, "h-123")).toBe("removed worktree cloud-1 on h-123");
  });
});
