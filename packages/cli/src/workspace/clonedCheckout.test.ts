import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownCheckout } from "../worktreeLegacy.js";
import { canFill, worthCloning } from "./clonedCheckout.js";
import { addWorktree } from "./worktreeAdd.js";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-cloned-")));
const { bytes: usual } = worthCloning;
worthCloning.bytes = 1;
afterAll(() => { worthCloning.bytes = usual; fs.rmSync(base, { recursive: true, force: true }); });

/** Whether this disk clones files: macOS on APFS. */
const clones = process.platform === "darwin" && (() => {
  const from = path.join(base, "probe");
  fs.writeFileSync(from, "x");
  try { fs.copyFileSync(from, `${from}-2`, fs.constants.COPYFILE_FICLONE_FORCE); return true; } catch { return false; }
})();

let root = "";
let n = 0;
let settled = 0;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const at = (...p: string[]) => path.join(root, ...p);
const tree = (name: string) => `${root}-${name}`;
/** Over the size from which a file is cloned, and different for each name. */
const big = (name: string, eol = "\n") => `${name}${eol}`.repeat(Math.ceil(20_000 / (name.length + eol.length)));
const write = (file: string, body: string, mode?: number) => { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); fs.writeFileSync(at(file), body, { mode }); };
/** An index as new as its files vouches for none of them, so the files are made to look older, as a day's checkout is. */
const settle = () => {
  // A minute further back each time: git compares whole seconds, and records a file anew only when they differ.
  const old = new Date(Date.now() - 60_000 * ++settled);
  for (const f of git(root, "ls-files", "-z").split("\0").filter(Boolean)) if (fs.lstatSync(at(f)).isFile()) fs.utimesSync(at(f), old, old);
  git(root, "update-index", "-q", "--refresh");
};

/** What stands in a tree: each file's kind, permissions and bytes. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    if (rel === ".git") continue;
    const s = fs.lstatSync(path.join(dir, rel));
    out[rel] = s.isSymbolicLink() ? `link ${fs.readlinkSync(path.join(dir, rel))}` : `${(s.mode & 0o7777).toString(8)} ${s.isDirectory() ? "dir" : Bun.hash(fs.readFileSync(path.join(dir, rel)))}`;
  }
  return out;
}

/** The bytes no other file shares, as APFS counts them (getattrlist(2), ATTR_CMNEXT_PRIVATESIZE). */
function privateBytes(file: string): number {
  const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const libc = dlopen("libSystem.B.dylib", { getattrlist: { args: ["ptr", "ptr", "ptr", "usize", "u32"], returns: "i32" } });
  const want = new Uint32Array([5, 0, 0, 0, 0, 0x8]);
  const got = new DataView(new ArrayBuffer(64));
  const name = Buffer.from(`${file}\0`);
  if (libc.symbols.getattrlist(ptr(name), ptr(want), ptr(got.buffer as ArrayBuffer), 64, 0x20) !== 0) throw new Error(`getattrlist ${file}`);
  return Number(got.getBigInt64(4, true));
}

/** The files git's index knows by the inode that stands there now: those a status need not read again. */
const knownToGit = (dir: string) => [...git(dir, "ls-files", "--debug", "-z").matchAll(/([^\0\n]+)\0[^\0]*?ino: (\d+)/g)].filter(([, f, ino]) => (fs.lstatSync(path.join(dir, f!), { bigint: true }).ino & 0xffffffffn) === BigInt(ino!)).length;

beforeEach(() => {
  root = path.join(base, `repo${++n}`);
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
});

/** A worktree of `commit` made by addWorktree, held against one plain git makes. */
async function bothWays(commit = "HEAD"): Promise<string> {
  await addWorktree(root, tree("ours"), ["--detach", tree("ours"), commit]);
  git(root, "worktree", "add", "-q", "--detach", tree("git"), commit);
  expect(contents(tree("ours"))).toEqual(contents(tree("git")));
  expect(git(tree("ours"), "status", "--porcelain")).toBe("");
  expect(git(tree("ours"), "ls-files", "-s")).toBe(git(tree("git"), "ls-files", "-s"));
  expect(knownToGit(tree("ours"))).toBe(git(tree("git"), "ls-files").split("\n").length);
  return tree("ours");
}

describe("a worktree added beside a checkout", () => {
  test("equals what git writes, whatever state the checkout is in", async () => {
    for (const f of ["same", "deep/er/same", "späce and ünicode", "edited", "edited-quietly", "staged", "gone", "now-a-link", "now-a-folder", "other-commit", "private", "swapped"]) write(f, big(f));
    write("tool.sh", big("#!/bin/sh"), 0o755);
    write("small", "x");
    write("empty", "");
    fs.symlinkSync("same", at("link"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "one");
    const one = git(root, "rev-parse", "HEAD");
    write("other-commit", big("other-commit, later"));
    write("only-later", big("only-later"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "two");
    // Permissions git does not record, so it calls the file unchanged.
    fs.chmodSync(at("private"), 0o600);
    settle();

    write("edited", big("edited by hand"));
    // The same size and the same modification time: only the change time tells.
    const before = fs.statSync(at("edited-quietly"));
    write("edited-quietly", big("EDITED-QUIETLY"));
    fs.utimesSync(at("edited-quietly"), before.atime, before.mtime);
    write("staged", big("staged by hand"));
    git(root, "add", "staged");
    fs.rmSync(at("gone"));
    fs.rmSync(at("now-a-link"));
    fs.symlinkSync("same", at("now-a-link"));
    fs.rmSync(at("now-a-folder"));
    write("now-a-folder/inside", big("inside"));
    fs.renameSync(at("swapped"), at("swapped-old"));
    fs.copyFileSync(at("edited"), at("swapped"));
    const ours = await bothWays(one);
    const cloned = (f: string) => privateBytes(path.join(ours, f)) === 0;
    if (clones) {
      expect(["same", "deep/er/same", "späce and ünicode", "private", "tool.sh"].filter((f) => !cloned(f))).toEqual([]);
      expect(["edited", "edited-quietly", "staged", "gone", "now-a-link", "now-a-folder", "other-commit", "swapped"].filter(cloned)).toEqual([]);
    }
  }, 30_000);

  test("gets what git makes of a file on checkout: line endings, keywords and filters", async () => {
    git(root, "config", "filter.shout.smudge", "tr a-z A-Z");
    git(root, "config", "filter.shout.clean", "tr A-Z a-z");
    for (const f of ["plain.txt", "win.bat", "crlf.txt", "id.c", "loud.up"]) write(f, big(f === "id.c" ? "$Id$" : f));
    write(".gitattributes", "*.txt text\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "stored");
    settle();
    // The checkout keeps its files as they were written before these rules, and git still calls them unchanged.
    write("crlf.txt", big("crlf.txt", "\r\n"));
    write(".gitattributes", "*.txt text\n*.bat text eol=crlf\n*.c ident\n*.up filter=shout\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "rules");
    settle();
    expect(git(root, "status", "--porcelain")).toBe("");
    const ours = await bothWays();
    expect(fs.readFileSync(path.join(ours, "crlf.txt"), "utf-8")).not.toContain("\r");
    expect(fs.readFileSync(path.join(ours, "win.bat"), "utf-8")).toContain("\r\n");
    if (clones) expect(privateBytes(path.join(ours, "plain.txt"))).toBe(0);
  }, 30_000);

  test("leaves out what a sparse checkout leaves out", async () => {
    write("in/a", big("a"));
    write("out/b", big("b"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "one");
    settle();
    git(root, "sparse-checkout", "set", "in");
    await addWorktree(root, tree("ours"), ["--detach", tree("ours")]);
    expect(Object.keys(contents(tree("ours")))).toEqual(["in", "in/a"]);
    expect(git(tree("ours"), "status", "--porcelain")).toBe("");
  }, 30_000);

  test("is whole when the checkout cannot be read", async () => {
    write("a", big("a"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "one");
    const index = fs.readFileSync(at(".git", "index"));
    fs.writeFileSync(at(".git", "index"), "no index");
    await addWorktree(root, tree("ours"), ["--detach", tree("ours")]);
    expect(fs.readFileSync(path.join(tree("ours"), "a"), "utf-8")).toBe(big("a"));
    expect(git(tree("ours"), "status", "--porcelain")).toBe("");
    fs.writeFileSync(at(".git", "index"), index);
  }, 30_000);

  test("is made of the right repository when a git hook started this process", async () => {
    write("a", big("a"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "one");
    settle();
    const index = fs.readFileSync(at(".git", "index"));
    process.env.GIT_DIR = at(".git");
    process.env.GIT_INDEX_FILE = at(".git", "index");
    try { await addWorktree(root, tree("ours"), ["--detach", tree("ours")]); } finally { delete process.env.GIT_DIR; delete process.env.GIT_INDEX_FILE; }
    expect(git(tree("ours"), "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(at(".git", "index")).equals(index)).toBe(true);
  }, 30_000);

  test("runs the checkout hook as git does, and a failing hook fails it with the worktree left standing", async () => {
    write("a", big("a"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "one");
    settle();
    // No interpreter line: git runs such a hook through a shell.
    fs.writeFileSync(at(".git", "hooks", "post-checkout"), `echo "$PWD $* \${GIT_DIR-none} $(ls)" >> ${at("../hook-ran")}\n`, { mode: 0o755 });
    await bothWays();
    const [ours, theirs] = fs.readFileSync(at("../hook-ran"), "utf-8").trim().split("\n");
    expect(ours!.replace("-ours ", "-git ")).toBe(theirs!);

    fs.writeFileSync(at(".git", "hooks", "post-checkout"), "echo no >&2\nexit 3\n", { mode: 0o755 });
    await expect(addWorktree(root, tree("hook"), ["-b", "ours", tree("hook")])).rejects.toThrow("no");
    expect(() => git(root, "worktree", "add", "-q", "-b", "theirs", tree("plain"))).toThrow();
    expect(contents(tree("hook"))).toEqual(contents(tree("plain")));
  }, 30_000);

  test("runs the hook its checkout names, never one that only the commit brings", async () => {
    const ran = at("../hooks-ran");
    const hook = (file: string) => write(file, `#!/bin/sh\necho ${file} >> ${ran}\n`, 0o755);
    const ranBoth = async (commit: string) => {
      fs.writeFileSync(ran, "");
      await bothWays(commit);
      for (const t of ["ours", "git"]) git(root, "worktree", "remove", "--force", tree(t));
      return fs.readFileSync(ran, "utf-8").split("\n").filter(Boolean);
    };
    write("a", big("a"));
    write(".gitignore", ".husky/_\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "no hook");
    const before = git(root, "rev-parse", "HEAD");
    hook(".githooks/post-checkout");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "a hook");
    const withHook = git(root, "rev-parse", "HEAD");
    settle();

    // Tracked here, and absent from the older commit.
    git(root, "config", "core.hooksPath", ".githooks");
    expect(await ranBoth(before)).toEqual([".githooks/post-checkout", ".githooks/post-checkout"]);
    // Ignored, so no worktree holds it.
    hook(".husky/_/post-checkout");
    git(root, "config", "core.hooksPath", ".husky/_");
    expect(await ranBoth("HEAD")).toEqual([".husky/_/post-checkout", ".husky/_/post-checkout"]);
    // Turned off by the caller, as an archive's restore does.
    fs.writeFileSync(ran, "");
    await addWorktree(root, tree("quiet"), ["--detach", tree("quiet")], ["-c", "core.hooksPath=/dev/null"]);
    expect(git(tree("quiet"), "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(ran, "utf-8")).toBe("");
    // Only in the commit being checked out.
    git(root, "config", "core.hooksPath", ".githooks");
    git(root, "reset", "-q", "--hard", before);
    settle();
    expect(await ranBoth(withHook)).toEqual([]);
  }, 30_000);

  test("cut short, is no checkout of its own until it has an index", async () => {
    write("a", big("a"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "one");
    git(root, "worktree", "add", "-q", "--no-checkout", "--detach", tree("ours"));
    expect(ownCheckout(tree("ours"))).toBe(false);
    git(tree("ours"), "reset", "-q", "--hard");
    expect(ownCheckout(tree("ours"))).toBe(true);
  }, 30_000);
});

test("settings only git can follow leave the whole checkout to git", () => {
  const list = (...entries: string[]) => entries.map((e) => `${e}\0`).join("");
  expect(canFill(list("core.bare\nfalse", "core.autocrlf\ninput", "core.hookspath\n/x"))).toBe(true);
  expect(canFill(list("core.autocrlf\ntrue"))).toBe(false);
  expect(canFill(list("core.autocrlf"))).toBe(false);
  expect(canFill(list("core.autocrlf\ntrue", "core.autocrlf\nfalse"))).toBe(true);
  expect(canFill(list("core.eol\nCRLF"))).toBe(false);
  expect(canFill(list("hook.lint.event\npost-checkout"))).toBe(false);
});

test.skipIf(process.platform !== "darwin")("a worktree that could not be filled is taken away, as git does", async () => {
  write("a", big("a"));
  write("small", "needs writing");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "one");
  settle();
  const blob = git(root, "rev-parse", "HEAD:small");
  fs.rmSync(at(".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
  await expect(addWorktree(root, tree("ours"), ["--detach", tree("ours")])).rejects.toThrow();
  expect(fs.existsSync(tree("ours"))).toBe(false);
  expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
}, 30_000);

test.skipIf(!clones)("a small checkout is left to git", async () => {
  write("a", big("a"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "one");
  settle();
  worthCloning.bytes = usual;
  try { await addWorktree(root, tree("ours"), ["--detach", tree("ours")]); } finally { worthCloning.bytes = 1; }
  expect(privateBytes(path.join(tree("ours"), "a"))).toBeGreaterThan(0);
}, 30_000);

test.skipIf(!clones)("on APFS an unchanged file takes no room of its own, and stays apart from the checkout's", async () => {
  const body = "0123456789abcdef".repeat(64 * 1024);
  write("dir/shared", body);
  write("edited", body);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "one");
  settle();
  write("edited", `${body}!`);
  const ours = await bothWays();
  expect(privateBytes(path.join(tree("git"), "dir/shared"))).toBe(body.length);
  expect(privateBytes(path.join(ours, "dir/shared"))).toBe(0);
  expect(privateBytes(path.join(ours, "edited"))).toBe(body.length);

  fs.writeFileSync(at("dir/shared"), "changed in the checkout");
  expect(fs.readFileSync(path.join(ours, "dir/shared"), "utf-8")).toBe(body);
  expect(fs.readdirSync(git(ours, "rev-parse", "--absolute-git-dir")).filter((f) => f.startsWith("index"))).toEqual(["index"]);
}, 30_000);
