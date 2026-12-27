import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git } from "./codeGit.js";

// Several git processes per test: the 5s default is short on a loaded machine.
setDefaultTimeout(60_000);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-git-")));
const mark = path.join(root, "ran");
const mine = path.join(root, "ran-mine");
const globalConfig = path.join(root, "global.gitconfig");
const prior = { ...process.env };
// The person's own settings are this suite's, whoever runs it.
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
afterAll(() => {
  for (const name of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
    if (prior[name] === undefined) delete process.env[name];
    else process.env[name] = prior[name];
  }
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fs.writeFileSync(globalConfig, "[user]\n\tname = t\n\temail = t@t.t\n[protocol \"file\"]\n\tallow = always\n");
  for (const f of [mark, mine]) fs.rmSync(f, { force: true });
});

const plain = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/** A program that leaves a mark, then passes its input (or the file it is given) on. */
function program(name: string, to = mark): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, `#!/bin/sh\necho ran >>'${to}'\ncat "$@"\n`, { mode: 0o755 });
  return file;
}

let made = 0;
/** A repository with one committed file `f`, which the filter and the diff driver `name` apply to. */
function repo(name = "x"): string {
  const dir = path.join(root, `repo-${++made}`);
  plain(root, "init", "-q", "-b", "main", dir);
  fs.writeFileSync(path.join(dir, ".gitattributes"), `f filter=${name} diff=${name}\n`);
  fs.writeFileSync(path.join(dir, "f"), "one\n");
  plain(dir, "add", ".");
  plain(dir, "commit", "-qm", "first");
  return dir;
}

let clock = Date.now() / 1000 - 100_000;
/** Give `f` a new time, so the next status has to read it. */
const touch = (dir: string, file = "f") => fs.utimesSync(path.join(dir, file), (clock += 10), clock);

/** Plain git starts the planted program for `args`, so the check after it means something. Failing on it is fine. */
function firesInPlainGit(dir: string, args: string[]) {
  try { plain(dir, ...args); } catch { /* the program is no real filter */ }
  expect(fs.existsSync(mark)).toBe(true);
  fs.rmSync(mark, { force: true });
}

const STATUS = ["status", "--porcelain"];

test("reading a folder's status starts no monitor its own config names", async () => {
  const dir = repo();
  plain(dir, "config", "core.fsmonitor", program("monitor.sh"));
  fs.writeFileSync(path.join(dir, "new"), "x");
  expect(await git(dir, STATUS)).toContain("new");
  expect(fs.existsSync(mark)).toBe(false);
});

test("no hook of the folder runs, also when the index is written", async () => {
  const dir = repo();
  const refresh = ["update-index", "--refresh"];
  fs.mkdirSync(path.join(dir, ".git/hooks"), { recursive: true });
  fs.copyFileSync(program("hook.sh"), path.join(dir, ".git/hooks/post-index-change"));
  fs.chmodSync(path.join(dir, ".git/hooks/post-index-change"), 0o755);
  touch(dir);
  firesInPlainGit(dir, refresh);
  touch(dir);
  await git(dir, refresh);
  expect(fs.existsSync(mark)).toBe(false);
});

describe("a filter only the folder's config names never runs, and a required one fails nothing", () => {
  const filter = (command: string, name = "x") => `[filter "${name}"]\n\t${command} = ${program("filter.sh")}\n\trequired = true\n`;
  const append = (file: string, text: string) => fs.appendFileSync(file, text);
  const cases: Array<[string, string, (dir: string) => void]> = [
    ["clean", "x", (dir) => append(path.join(dir, ".git/config"), filter("clean"))],
    ["process", "x", (dir) => append(path.join(dir, ".git/config"), filter("process"))],
    ["process beside clean", "x", (dir) => append(path.join(dir, ".git/config"), filter("clean") + filter("process"))],
    ["a name with = and a dot", "a=b.c", (dir) => append(path.join(dir, ".git/config"), filter("clean", "a=b.c"))],
    ["config.worktree", "x", (dir) => {
      plain(dir, "config", "extensions.worktreeConfig", "true");
      append(path.join(dir, ".git/config.worktree"), filter("clean"));
    }],
    ["an included file", "x", (dir) => {
      fs.writeFileSync(path.join(dir, ".git/more"), filter("clean"));
      append(path.join(dir, ".git/config"), "[include]\n\tpath = more\n");
    }],
    ["a file included for this folder", "x", (dir) => {
      fs.writeFileSync(path.join(dir, ".git/more"), filter("clean"));
      append(path.join(dir, ".git/config"), `[includeIf "gitdir:${dir}/"]\n\tpath = more\n`);
    }],
  ];
  test.each(cases)("%s", async (_what, name, plant) => {
    const dir = repo(name);
    plant(dir);
    touch(dir);
    firesInPlainGit(dir, STATUS);
    touch(dir);
    expect(await git(dir, STATUS)).toBe("");
    expect(await git(dir, ["blame", "--porcelain", "--", "f"])).toContain("\tone");
    expect(fs.existsSync(mark)).toBe(false);
  });

  test("settings already handed down in the environment stay", async () => {
    const dir = repo();
    append(path.join(dir, ".git/config"), filter("clean"));
    const handed = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "status.showUntrackedFiles", GIT_CONFIG_VALUE_0: "no" };
    Object.assign(process.env, handed);
    try {
      fs.writeFileSync(path.join(dir, "new"), "x");
      touch(dir);
      expect(await git(dir, STATUS)).toBe("");
      expect(fs.existsSync(mark)).toBe(false);
    } finally {
      for (const name of Object.keys(handed)) {
        if (prior[name] === undefined) delete process.env[name];
        else process.env[name] = prior[name];
      }
    }
  });
});

describe("the person's own filter", () => {
  const own = (command = "clean") => fs.appendFileSync(globalConfig, `[filter "x"]\n\t${command} = ${program("mine.sh", mine)}\n\trequired = true\n`);

  test("still runs", async () => {
    const dir = repo();
    own();
    touch(dir);
    expect(await git(dir, STATUS)).toBe("");
    expect(fs.existsSync(mine)).toBe(true);
  });

  test("runs in place of the folder's of the same name", async () => {
    const dir = repo();
    own();
    plain(dir, "config", "filter.x.clean", program("theirs.sh"));
    touch(dir);
    firesInPlainGit(dir, STATUS);
    fs.rmSync(mine, { force: true });
    touch(dir);
    expect(await git(dir, STATUS)).toBe("");
    expect(fs.existsSync(mine)).toBe(true);
    expect(fs.existsSync(mark)).toBe(false);
  });

  test("a process the folder adds to it does not run, and the read does not fail", async () => {
    const dir = repo();
    own();
    plain(dir, "config", "filter.x.process", program("theirs.sh"));
    touch(dir);
    firesInPlainGit(dir, STATUS);
    touch(dir);
    expect(await git(dir, STATUS)).toBe("");
    expect(fs.existsSync(mark)).toBe(false);
  });

  test("an LFS filter is left out where the folder names an extension for it", async () => {
    const dir = repo("lfs");
    fs.appendFileSync(globalConfig, `[filter "lfs"]\n\tclean = ${program("mine.sh", mine)}\n\trequired = true\n`);
    plain(dir, "config", "lfs.extension.x.clean", program("theirs.sh"));
    touch(dir);
    expect(await git(dir, STATUS)).toBe("");
    expect(fs.existsSync(mine)).toBe(false);
  });
});

test("a submodule's own config starts nothing either", async () => {
  const dir = repo();
  plain(dir, "submodule", "add", "-q", repo(), "sub");
  plain(dir, "commit", "-qm", "sub");
  const sub = path.join(dir, "sub");
  plain(sub, "config", "filter.x.clean", program("theirs.sh"));
  touch(sub);
  firesInPlainGit(dir, STATUS);
  touch(sub);
  expect(await git(dir, STATUS)).toBe("");
  expect(fs.existsSync(mark)).toBe(false);
  // Its commit still counts.
  plain(sub, "-c", "filter.x.clean=", "commit", "-q", "--allow-empty", "-m", "ahead");
  expect(await git(dir, STATUS)).toContain("sub");
});

describe("diff drivers and signatures", () => {
  test("blame and diff run no textconv", async () => {
    const dir = repo();
    plain(dir, "config", "diff.x.textconv", program("conv.sh"));
    firesInPlainGit(dir, ["blame", "f"]);
    expect(await git(dir, ["blame", "--porcelain", "--", "f"])).toContain("\tone");
    fs.writeFileSync(path.join(dir, "f"), "two\n");
    expect(await git(dir, ["diff", "HEAD"])).toContain("+two");
    expect(fs.existsSync(mark)).toBe(false);
  });

  test.each(["diff.external", "diff.x.command"])("diff and log run no %s", async (key) => {
    const dir = repo();
    plain(dir, "config", key, program("ext.sh"));
    fs.writeFileSync(path.join(dir, "f"), "two\n");
    firesInPlainGit(dir, ["diff", "HEAD"]);
    expect(await git(dir, ["diff", "HEAD"])).toContain("+two");
    expect(await git(dir, ["log", "-p"])).toContain("+one");
    expect(fs.existsSync(mark)).toBe(false);
  });

  test("log checks no signature", async () => {
    const dir = repo();
    // A commit that says it is signed: no key is needed for git to ask the program about it.
    const raw = plain(dir, "cat-file", "commit", "HEAD").replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n invented\n -----END PGP SIGNATURE-----\n\n");
    const signed = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: dir, input: raw, encoding: "utf8" }).trim();
    plain(dir, "update-ref", "HEAD", signed);
    plain(dir, "config", "log.showSignature", "true");
    plain(dir, "config", "gpg.program", program("gpg.sh"));
    firesInPlainGit(dir, ["log", "--format=%H"]);
    expect((await git(dir, ["log", "--format=%H", "--", "f"])).trim()).toBe(signed);
    expect(fs.existsSync(mark)).toBe(false);
  });
});

test("a partial clone fetches nothing in the middle of a read", async () => {
  const from = repo();
  const old = plain(from, "rev-parse", "HEAD:f").trim();
  fs.writeFileSync(path.join(from, "f"), "two\n");
  plain(from, "commit", "-qam", "second");
  plain(from, "config", "uploadpack.allowFilter", "true");
  plain(from, "config", "uploadpack.allowAnySHA1InWant", "true");
  const dir = path.join(root, "partial");
  plain(root, "clone", "-q", "--filter=blob:none", `file://${from}`, dir);
  plain(dir, "config", "remote.origin.uploadpack", program("upload.sh"));
  await expect(git(dir, ["cat-file", "blob", old])).rejects.toThrow();
  expect(await git(dir, STATUS)).toBe("");
  expect(fs.existsSync(mark)).toBe(false);
  firesInPlainGit(dir, ["cat-file", "blob", old]);
});

test("a config git cannot read runs nothing", async () => {
  const dir = repo();
  fs.appendFileSync(path.join(dir, ".git/config"), `[filter "x"]\n\tclean = ${program("filter.sh")}\n[broken\n`);
  touch(dir);
  await expect(git(dir, STATUS)).rejects.toThrow();
  expect(fs.existsSync(mark)).toBe(false);
});
