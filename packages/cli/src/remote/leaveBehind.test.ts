// A move leaves the named credential files on this machine. Real git, rsync and
// folders on both sides; a stand-in ssh runs each host command here.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { LEFT_BEHIND_BY_DEFAULT, leaveBehindNames, leftBehindInFolder, leftBehindInRepo } from "./leaveBehind.js";
import { pullPath, pushPath, type RemoteHost } from "./session-move.js";

setDefaultTimeout(60_000);

const [CONVEX, SECOND] = LEFT_BEHIND_BY_DEFAULT as [string, string];
let dir: string, home: string, hostHome: string, host: RemoteHost;
let saved: NodeJS.ProcessEnv;

const write = (root: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", stdio: "pipe", env: process.env }).trim();
const onHost = (rel: string) => fs.existsSync(path.join(hostHome, rel));
const config = (text: string) => write(home, ".codecast/config.json", text);
/** Every file under the host's home that holds `text`. */
const hostFilesHolding = (text: string) => spawnSync("grep", ["-rlF", text, hostHome], { encoding: "utf-8" }).stdout.split("\n").filter(Boolean);

/** A checkout at ~/src/app with a commit, whose setup.copy asks for both named files and an ordinary one. */
function checkout(ignore = ".env\n.env.local\n"): string {
  const repo = path.join(home, "src", "app");
  write(repo, ".gitignore", ignore);
  write(repo, ".codecast/workspace.toml", `[setup]\ncopy = [".env", "packages/convex", "${SECOND}"]\n`);
  write(repo, "main.txt", "main\n");
  git(home, "init", "-q", repo);
  fs.rmSync(path.join(repo, ".git", "info", "exclude"), { force: true });
  git(repo, "add", ".gitignore", ".codecast", "main.txt");
  git(repo, "commit", "-qm", "base");
  write(repo, ".env", "ORDINARY\n");
  return repo;
}
const addNamed = (root: string) => { write(root, CONVEX, "ADMINKEY\n"); write(root, SECOND, "ADMINKEY\n"); };

/** pushSession, and pullSession after it when asked, in a process whose HOME is the fixture's. */
function move(cwd: string, opts: { bring?: string[]; back?: boolean; forget?: boolean; breakConfig?: boolean } = {}) {
  const projects = path.join(home, ".claude", "projects", claudeProjectDirName(cwd));
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, "s1.jsonl"), JSON.stringify({ type: "user", cwd }) + "\n");
  const script = `const m = await import(${JSON.stringify(path.join(import.meta.dir, "session-move.ts"))});
    const host = ${JSON.stringify(host)};
    const { moveHome } = await import(${JSON.stringify(path.join(import.meta.dir, "../migrate/io.ts"))});
    const r = await m.pushSession("s1", host, ${JSON.stringify({ bring: opts.bring })});
    if (${!!opts.forget}) (await import("node:fs")).writeFileSync(${JSON.stringify(path.join(home, ".codecast/config.json"))}, "{}");
    if (${!!opts.breakConfig}) {
      const fs = await import("node:fs");
      fs.mkdirSync(${JSON.stringify(path.join(home, ".codecast"))}, { recursive: true });
      fs.writeFileSync(${JSON.stringify(path.join(home, ".codecast/config.json"))}, "{ not json");
      fs.appendFileSync(r.remoteProjectDir + "/s1.jsonl", JSON.stringify({ type: "user", text: "HOSTLINE" }) + "\\n");
    }
    if (${!!opts.back}) await m.pullSession("s1", host, moveHome({ sessionId: "s1", localCwd: r.localCwd, remoteCwd: r.remoteCwd, remoteRoot: r.remoteRoot, remoteProjectDir: r.remoteProjectDir }, r));
    console.log("RESULT" + JSON.stringify(r)); process.exit(0);`;
  const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf-8", env: process.env });
  const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT"));
  return { result: line ? JSON.parse(line.slice(6)) : null, stderr: r.stderr };
}

beforeEach(() => {
  saved = { ...process.env };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "leave-behind-")));
  home = path.join(dir, "home");
  hostHome = path.join(dir, "host");
  const bin = path.join(dir, "bin");
  for (const d of [home, hostHome, bin]) fs.mkdirSync(d);
  process.env.HOME = home;
  delete process.env.CODECAST_DIR;
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@local\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");
  // Everything after the destination is the host command, as ssh joins it (rsync passes several words).
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in *@host.invalid|host.invalid) shift; break;; esac; shift; done\nHOME=${hostHome} exec /bin/sh -c "$*"\n`, { mode: 0o755 });
  // Copies like scp, both ends being this machine. Where the temp dir is /tmp the two paths are one file.
  fs.writeFileSync(path.join(bin, "scp"), '#!/bin/sh\nwhile [ $# -gt 2 ]; do shift; done\nto=${2#*:}\n[ "$1" -ef "$to" ] || cp "$1" "$to"\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  host = { address: "host.invalid", user: "u", keyPath: "/dev/null", remoteBaseDir: path.join(hostHome, "work"), homeDir: hostHome };
});

afterEach(() => {
  process.env = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a session's move", () => {
  test("leaves both named files of a checkout here, says so, and still carries the ordinary .env", () => {
    const repo = checkout();
    addNamed(repo);
    write(repo, "packages/convex/other.env.local", "x\n");
    const { result, stderr } = move(repo);
    expect(result?.left?.sort()).toEqual([path.join(repo, SECOND), path.join(repo, CONVEX)].sort());
    expect(stderr).toContain(`left on this machine: `);
    expect(stderr).toContain(path.join(repo, CONVEX));
    expect(fs.readFileSync(path.join(hostHome, "src/app/.env"), "utf-8")).toBe("ORDINARY\n");
    expect(hostFilesHolding("ADMINKEY")).toEqual([]);
  });

  test("names nothing when the files are not there", () => {
    const { result, stderr } = move(checkout());
    expect(result).not.toBeNull();
    expect(result.left).toBeUndefined();
    expect(stderr).not.toContain("left on this machine");
    expect(onHost("src/app/.env")).toBe(true);
  });

  test("leaves a file the config names", () => {
    config(JSON.stringify({ move_leave_behind: ".env" }));
    const repo = checkout();
    const { result } = move(repo);
    expect(result?.left).toEqual([path.join(repo, ".env")]);
    expect(onHost("src/app/main.txt")).toBe(true);
    expect(hostFilesHolding("ORDINARY")).toEqual([]);
  });

  test("a plain folder holding a repository leaves them, and coming home does not delete them", () => {
    const folder = path.join(home, "stuff");
    write(folder, "notes.txt", "notes\n");
    addNamed(path.join(folder, "clones/app"));
    const { result, stderr } = move(folder, { back: true });
    expect(stderr).not.toContain("rror:");
    expect(result?.left?.length).toBe(2);
    expect(onHost("stuff/notes.txt")).toBe(true);
    expect(hostFilesHolding("ADMINKEY")).toEqual([]);
    expect(fs.existsSync(path.join(folder, "clones/app", CONVEX))).toBe(true);
    expect(fs.existsSync(path.join(folder, "clones/app", SECOND))).toBe(true);
  });

  test("coming home keeps a file that was left even when the config has stopped naming it", () => {
    config(JSON.stringify({ move_leave_behind: "keys/admin" }));
    const folder = path.join(home, "stuff");
    write(folder, "notes.txt", "notes\n");
    write(folder, "keys/admin", "ADMINKEY\n");
    const { result } = move(folder, { back: true, forget: true });
    expect(result?.left).toEqual([path.join(folder, "keys/admin")]);
    expect(fs.existsSync(path.join(folder, "keys/admin"))).toBe(true);
  });

  test("refuses before anything crosses when git would carry a named file", () => {
    const repo = checkout(".env\n");
    write(repo, CONVEX, "ADMINKEY\n");
    const own = move(repo);
    expect(own.result).toBeNull();
    expect(own.stderr).toContain(`git carries ${CONVEX}`);
    expect(fs.readdirSync(hostHome)).toEqual([]);
  });

  test("refuses before anything crosses when git would carry a named file of a checkout it brings", () => {
    const repo = checkout(".env\n");
    write(repo, CONVEX, "ADMINKEY\n");
    const folder = path.join(home, "stuff");
    write(folder, "notes.txt", "notes\n");
    const brought = move(folder, { bring: [repo] });
    expect(brought.result).toBeNull();
    expect(brought.stderr).toContain(`git carries ${CONVEX}`);
    expect(fs.readdirSync(hostHome)).toEqual([]);
  });

  test("refuses when HEAD still tracks a named file that the index and .gitignore have let go", () => {
    const repo = checkout();
    write(repo, CONVEX, "ADMINKEY\n");
    git(repo, "add", "-f", CONVEX);
    git(repo, "commit", "-qm", "oops");
    git(repo, "rm", "-q", "--cached", CONVEX);
    const { result, stderr } = move(repo);
    expect(result).toBeNull();
    expect(stderr).toContain(`git carries ${CONVEX}`);
    expect(fs.readdirSync(hostHome)).toEqual([]);
  });

  test("refuses when an unpushed commit on any branch holds a named file, and goes once a remote has it", () => {
    const repo = checkout();
    git(repo, "checkout", "-qb", "side");
    write(repo, CONVEX, "ADMINKEY\n");
    git(repo, "add", "-f", CONVEX);
    git(repo, "commit", "-qm", "oops");
    git(repo, "checkout", "-q", "main");
    const { result, stderr } = move(repo);
    expect(result).toBeNull();
    expect(stderr).toContain("no remote has that commit yet");
    expect(fs.readdirSync(hostHome)).toEqual([]);
    git(repo, "update-ref", "refs/remotes/origin/side", "side");
    expect(move(repo).result).not.toBeNull();
  });

  test("the person's git log settings do not hide an unpushed commit: a root commit, or a merge that added the file", () => {
    fs.appendFileSync(process.env.GIT_CONFIG_GLOBAL!, "[log]\n\tshowRoot = false\n\tdiffMerges = off\n\tfollow = true\n");
    const root = checkout();
    git(root, "checkout", "-q", "--orphan", "other");
    write(root, CONVEX, "ADMINKEY\n");
    git(root, "add", "-f", CONVEX);
    git(root, "commit", "-qm", "root");
    git(root, "checkout", "-q", "-f", "main");
    expect(() => leftBehindInRepo(root)).toThrow("no remote has that commit yet");

    git(root, "branch", "-qD", "other");
    expect(leftBehindInRepo(root)).toEqual([]);
    git(root, "checkout", "-qb", "side");
    git(root, "commit", "-q", "--allow-empty", "-m", "side");
    git(root, "checkout", "-qb", "merged", "main");
    git(root, "merge", "-q", "--no-ff", "--no-commit", "side");
    write(root, CONVEX, "ADMINKEY\n");
    git(root, "add", "-f", CONVEX);
    git(root, "commit", "-qm", "merge");
    git(root, "checkout", "-q", "main");
    expect(() => leftBehindInRepo(root)).toThrow("no remote has that commit yet");
  });

  test("a hidden codecast snapshot or a stash that holds a named file does not cross", () => {
    const repo = checkout();
    write(repo, CONVEX, "ADMINKEY\n");
    git(repo, "stash", "push", "-qa");
    git(repo, "update-ref", "refs/codecast/cloud/old", "stash@{0}^3");
    const secret = git(repo, "rev-parse", `stash@{0}^3:${CONVEX}`);
    expect(move(repo).result).not.toBeNull();
    const kept = spawnSync("git", ["-C", path.join(hostHome, "src/app"), "cat-file", "-e", secret], { env: process.env });
    expect(git(path.join(hostHome, "src/app"), "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
    expect(kept.status).not.toBe(0);
  });

  test("everything under a folder the config names stays in a checkout", () => {
    config(JSON.stringify({ move_leave_behind: "secrets" }));
    const repo = checkout(".env\nsecrets/\n");
    write(repo, ".codecast/workspace.toml", `[setup]\ncopy = [".env", "secrets"]\n`);
    write(repo, "secrets/deep/admin.key", "ADMINKEY\n");
    expect(move(repo).result?.left).toEqual([path.join(repo, "secrets")]);
    expect(onHost("src/app/.env")).toBe(true);
    expect(hostFilesHolding("ADMINKEY")).toEqual([]);
  });

  test("a plain folder leaves a named folder, and refuses to move from inside one", async () => {
    config(JSON.stringify({ move_leave_behind: "secrets" }));
    const folder = path.join(home, "stuff");
    write(folder, "notes.txt", "notes\n");
    write(folder, "secrets/deep/admin.key", "ADMINKEY\n");
    expect(move(folder, { back: true, forget: true }).result?.left).toEqual([path.join(folder, "secrets")]);
    expect(onHost("stuff/notes.txt")).toBe(true);
    expect(hostFilesHolding("ADMINKEY")).toEqual([]);
    expect(fs.existsSync(path.join(folder, "secrets/deep/admin.key"))).toBe(true);
    config(JSON.stringify({ move_leave_behind: "secrets" }));
    expect((await pushPath(host, path.join(folder, "secrets/deep"))).error).toContain("in a folder named secrets");
    expect(hostFilesHolding("ADMINKEY")).toEqual([]);
  });

  test("a refusal on the way home comes before the transcript is copied back", () => {
    const folder = path.join(home, "stuff");
    write(folder, "notes.txt", "notes\n");
    const projects = path.join(home, ".claude", "projects", claudeProjectDirName(folder));
    const { result, stderr } = move(folder, { back: true, breakConfig: true });
    expect(result).toBeNull();
    expect(stderr).toContain("cannot be read, so the files to leave behind are unknown");
    expect(fs.readFileSync(path.join(projects, "s1.jsonl"), "utf-8")).not.toContain("HOSTLINE");
  });

  test("refuses before anything crosses when the config cannot be read", () => {
    config("{ not json");
    const { result, stderr } = move(checkout());
    expect(result).toBeNull();
    expect(stderr).toContain("cannot be read, so the files to leave behind are unknown");
    expect(fs.readdirSync(hostHome)).toEqual([]);
  });
});

describe("settings a project leaves out of its copies", () => {
  const SETUP = "PAY_KEY=LISTEDVALUE\nPORT=3000\n";
  const listed = (root: string) => {
    write(root, ".codecast/workspace.toml", `[setup]\ncopy = [".env", "config/dev.settings"]\n`);
    write(root, ".codecast/leave-out", "PAY_KEY\n");
    write(root, "main.txt", "main\n");
    for (const f of [".env", "config/dev.settings"]) write(root, f, SETUP);
  };
  const whole = (root: string) => [".env", "config/dev.settings"].map((f) => fs.readFileSync(path.join(root, f), "utf-8"));

  test("a repository's setup files go trimmed, ignored by git or not, and the whole ones are still here after the way home", async () => {
    const repo = path.join(home, "src", "paid");
    git(home, "init", "-q", repo);
    write(repo, ".gitignore", ".env\n");
    listed(repo);
    git(repo, "add", ".gitignore", ".codecast", "main.txt");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
    const brought = await pushPath(host, repo);
    expect(brought.error).toBeUndefined();
    const there = path.join(hostHome, "src/paid");
    for (const text of whole(there)) expect(text).toEndWith("PORT=3000\n");
    expect(hostFilesHolding("LISTEDVALUE")).toEqual([]);
    write(there, "main.txt", "from the host\n");
    expect(await pullPath(host, brought)).toBeNull();
    expect(fs.readFileSync(path.join(repo, "main.txt"), "utf-8")).toBe("from the host\n");
    expect(whole(repo)).toEqual([SETUP, SETUP]);
  });

  test("the same for a plain folder, though the host's copies are newer", async () => {
    const folder = path.join(home, "stuff");
    listed(folder);
    const brought = await pushPath(host, folder);
    expect(brought.error).toBeUndefined();
    const there = path.join(hostHome, "stuff");
    for (const text of whole(there)) expect(text).toEndWith("PORT=3000\n");
    expect(hostFilesHolding("LISTEDVALUE")).toEqual([]);
    for (const f of [".env", "config/dev.settings", "main.txt"]) fs.utimesSync(path.join(there, f), new Date(), new Date(Date.now() + 60_000));
    expect(await pullPath(host, brought)).toBeNull();
    expect(whole(folder)).toEqual([SETUP, SETUP]);
  });
});

describe("a brought path", () => {
  test("a repository, a repository with no commit, and packages/convex by itself all leave them", async () => {
    const repo = checkout();
    addNamed(repo);
    expect((await pushPath(host, repo)).left?.length).toBe(2);

    const unborn = path.join(home, "src", "unborn");
    write(unborn, ".gitignore", ".env\n.env.local\n");
    write(unborn, ".codecast/workspace.toml", `[setup]\ncopy = [".env", "${CONVEX}"]\n`);
    write(unborn, ".env", "ORDINARY\n");
    write(unborn, CONVEX, "ADMINKEY\n");
    git(home, "init", "-q", unborn);
    expect((await pushPath(host, unborn)).left).toEqual([path.join(unborn, CONVEX)]);
    expect(onHost("src/unborn/.env")).toBe(true);

    const plain = path.join(home, "other");
    write(plain, "packages/convex/a.ts", "a\n");
    write(plain, CONVEX, "ADMINKEY\n");
    expect((await pushPath(host, path.join(plain, "packages/convex"))).left).toEqual([path.join(plain, CONVEX)]);
    expect(onHost("other/packages/convex/a.ts")).toBe(true);
    expect(hostFilesHolding("ADMINKEY")).toEqual([]);
  });

  test("a folder coming home keeps the file it left, even when the host wrote a newer one and the config stopped naming it", async () => {
    config(JSON.stringify({ move_leave_behind: "keys/admin" }));
    const folder = path.join(home, "stuff");
    write(folder, "notes.txt", "notes\n");
    write(folder, "keys/admin", "MINE\n");
    const brought = await pushPath(host, folder);
    expect(brought.left).toEqual([path.join(folder, "keys/admin")]);
    config("{}");
    const later = new Date(Date.now() + 60_000);
    for (const [rel, text] of [["keys/admin", "HOST\n"], ["notes.txt", "edited there\n"]] as const) {
      write(path.join(hostHome, "stuff"), rel, text);
      fs.utimesSync(path.join(hostHome, "stuff", rel), later, later);
    }
    expect(await pullPath(host, brought)).toBeNull();
    expect(fs.readFileSync(path.join(folder, "keys/admin"), "utf-8")).toBe("MINE\n");
    expect(fs.readFileSync(path.join(folder, "notes.txt"), "utf-8")).toBe("edited there\n");
  });

  test("a folder coming home brings no git folder, under any spelling a Mac opens as one", async () => {
    const folder = path.join(home, "gitless");
    write(folder, "notes.txt", "notes\n");
    const brought = await pushPath(host, folder);
    write(path.join(hostHome, "gitless"), ".GIT/config", "[core]\n");
    write(path.join(hostHome, "gitless"), "sub/.Git/config", "[core]\n");
    write(path.join(hostHome, "gitless"), "new.txt", "made there\n");
    expect(await pullPath(host, brought)).toBeNull();
    expect(fs.readdirSync(folder).sort()).toEqual(["new.txt", "notes.txt", "sub"]);
    expect(fs.readdirSync(path.join(folder, "sub"))).toEqual([]);
  });

  test("a refusal is reported and copies nothing", async () => {
    const repo = checkout(".env\n");
    write(repo, CONVEX, "ADMINKEY\n");
    expect((await pushPath(host, repo)).error).toContain(`git carries ${CONVEX}`);
    expect(fs.readdirSync(hostHome)).toEqual([]);
  });
});

describe("what stays", () => {
  test("a name in another case is the same file", () => {
    write(dir, "f/Packages/Convex/.ENV.local", "k");
    expect(leftBehindInFolder(path.join(dir, "f"))).toEqual([path.join(dir, "f/Packages/Convex/.ENV.local")]);
  });

  test("a named file reached through a link refuses, since its contents have another name", () => {
    const repo = checkout();
    write(repo, "shared/.env.local", "k");
    fs.mkdirSync(path.join(repo, "packages"));
    fs.symlinkSync("../shared", path.join(repo, "packages/convex"));
    expect(() => leftBehindInRepo(repo)).toThrow("through the link");
    expect(() => leftBehindInFolder(repo)).toThrow("through the link");
  });

  test("git failing refuses", () => {
    expect(() => leftBehindInRepo(path.join(dir, "nowhere"))).toThrow("git could not say");
  });

  test("a config that names no usable path refuses", () => {
    config(JSON.stringify({ move_leave_behind: "../up" }));
    expect(() => leaveBehindNames()).toThrow("not a path inside a repository");
    config(JSON.stringify({ move_leave_behind: "*.pem" }));
    expect(() => leaveBehindNames()).toThrow("not patterns");
    config(JSON.stringify({ move_leave_behind: ["a"] }));
    expect(() => leaveBehindNames()).toThrow("not a comma-separated list");
  });
});
