import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { receivePushed } from "./syncRequests.js";
import { checkedReply, runSide, type LandResult, type SnapshotResult } from "./syncSide.js";
import { unsafeSyncPath } from "./syncPaths.js";

setDefaultTimeout(60_000);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, args: string[], input?: Buffer | string) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();

/** A home with a repository and the linked worktree a sync writes into. */
function laptop() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sync-paths-")));
  dirs.push(home);
  const repo = path.join(home, "repo"), copy = path.join(home, "copy");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@t"]);
  git(repo, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  git(repo, ["worktree", "add", "-q", "--detach", copy, "HEAD"]);
  return { home, repo, copy };
}

type Entry = [mode: string, name: string, sha: string];
/** A tree with exactly these entries, whatever git would think of the names. */
const tree = (cwd: string, entries: Entry[]) =>
  git(cwd, ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], Buffer.concat(entries.flatMap(([mode, name, sha]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, "hex")])));

test("a path is refused at git's own folder, above the folder, and under another spelling", () => {
  for (const p of [".git", "sub/.git/config", ".GIT/x", "../x", "a/../../x", "a//b", "/etc/x", ".g\u200cit/config", "git~1/config"]) expect([p, unsafeSyncPath(p)]).toEqual([p, true]);
  for (const p of [".gitignore", ".github/ci.yml", "a/.gitattributes", "..a/b", "x.git/y"]) expect([p, unsafeSyncPath(p)]).toEqual([p, false]);
});

test("a tree that names git's folder or a place outside lands nothing", async () => {
  const { home, copy } = laptop();
  const body = git(copy, ["hash-object", "-w", "--stdin"], "theirs\n");
  const inside = tree(copy, [["100644", "file", body]]);
  const now = await runSide<SnapshotResult>({ op: "snapshot", cwd: copy, held: true });
  const gitFile = fs.readFileSync(path.join(copy, ".git"), "utf8");
  const [, , a] = git(copy, ["ls-tree", "HEAD", "a.txt"]).split(/\s/);
  for (const bad of [["40000", "..", inside], ["100644", ".git", body], ["40000", ".GIT", inside]] as Entry[]) {
    const commit = git(copy, ["commit-tree", tree(copy, [bad, ["100644", "a.txt", a!], ["100644", "b.txt", body]]), "-p", "HEAD", "-m", "x"]);
    await expect(runSide<LandResult>({ op: "land", cwd: copy, sha: commit, expectTree: now.tree, held: true })).rejects.toThrow("refused to write");
    expect(fs.existsSync(path.join(copy, "b.txt"))).toBe(false);
  }
  expect(fs.existsSync(path.join(home, "file"))).toBe(false);
  expect(fs.readFileSync(path.join(copy, ".git"), "utf8")).toBe(gitFile);
});

test("a tree that holds a link and a folder of one name writes nothing through the link", async () => {
  const { home, copy } = laptop();
  const elsewhere = path.join(home, "elsewhere");
  fs.mkdirSync(elsewhere);
  const link = git(copy, ["hash-object", "-w", "--stdin"], elsewhere);
  const body = git(copy, ["hash-object", "-w", "--stdin"], "theirs\n");
  const [, , a] = git(copy, ["ls-tree", "HEAD", "a.txt"]).split(/\s/);
  const now = await runSide<SnapshotResult>({ op: "snapshot", cwd: copy, held: true });
  const both = tree(copy, [["100644", "a.txt", a!], ["120000", "x", link], ["40000", "x", tree(copy, [["100644", "file", body]])]]);
  const commit = git(copy, ["commit-tree", both, "-p", "HEAD", "-m", "x"]);
  await runSide<LandResult>({ op: "land", cwd: copy, sha: commit, expectTree: now.tree, held: true }).catch(() => {});
  expect(fs.readdirSync(elsewhere)).toEqual([]);
});

test("pushed files arrive, and a pushed .git does not", async () => {
  const { home, copy } = laptop();
  const host = path.join(home, "host");
  fs.mkdirSync(path.join(host, "out/.git"), { recursive: true });
  fs.writeFileSync(path.join(host, "out/run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(host, "out/.git/config"), "[core]\n");
  fs.writeFileSync(path.join(host, ".git"), "gitdir: elsewhere\n");
  fs.writeFileSync(path.join(host, "a.txt"), "two\n");
  const gitFile = fs.readFileSync(path.join(copy, ".git"), "utf8");
  await receivePushed(`tar -C '${host}' -cf - -- .git out a.txt`, copy);
  expect(fs.readFileSync(path.join(copy, "a.txt"), "utf8")).toBe("two\n");
  expect(fs.statSync(path.join(copy, "out/run.sh")).mode & 0o777).toBe(0o755);
  expect(fs.existsSync(path.join(copy, "out/.git"))).toBe(false);
  expect(fs.readFileSync(path.join(copy, ".git"), "utf8")).toBe(gitFile);
  expect(fs.readdirSync(home).sort()).toEqual(["copy", "host", "repo"]);
});

test("a push writes nothing through a link an earlier push left", async () => {
  const { home, copy } = laptop();
  const elsewhere = path.join(home, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(copy, "x"));
  const host = path.join(home, "host");
  fs.mkdirSync(path.join(host, "x"), { recursive: true });
  fs.writeFileSync(path.join(host, "x/file"), "theirs\n");
  await expect(receivePushed(`tar -C '${host}' -cf - -- x`, copy)).rejects.toThrow("is a link here");
  expect(fs.readdirSync(elsewhere)).toEqual([]);
});

test("an id in a host's reply is a git id or the reply is refused", () => {
  const id = "a".repeat(40);
  expect(checkedReply({ tree: id, head: id, branch: "main", skipped: [] })).toMatchObject({ tree: id });
  expect(checkedReply(null)).toBeNull();
  for (const key of ["tree", "sha", "head"]) expect(() => checkedReply({ tree: id, [key]: "--output=/tmp/x" })).toThrow("not a git id");
});
