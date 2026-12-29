import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VaultInfo } from "@codecast/shared/contracts";
import { git, gitBase, vaultGitStatus } from "./codeGit.js";
import { throughOwnGitDir, type GitSetting } from "./partialClone.js";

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

describe("a partial clone", () => {
  /** Three versions of `f`, the first under another name, and a clone that has only the last one's content. */
  function partial() {
    const from = repo();
    plain(from, "config", "uploadpack.allowFilter", "true");
    plain(from, "config", "uploadpack.allowAnySHA1InWant", "true");
    fs.writeFileSync(path.join(from, "before"), "one\nkept\nlines\nhere\n");
    plain(from, "rm", "-q", "f");
    plain(from, "add", ".");
    plain(from, "commit", "-qm", "before");
    plain(from, "mv", "before", "f");
    fs.writeFileSync(path.join(from, "f"), "one\nkept\nlines\nchanged\n");
    plain(from, "commit", "-qam", "renamed");
    fs.writeFileSync(path.join(from, "f"), "two\nkept\nlines\nchanged\n");
    plain(from, "commit", "-qam", "last");
    const dir = path.join(root, `partial-${made}`);
    plain(root, "clone", "-q", "--filter=blob:none", `file://${from}`, dir);
    return { from, dir, vault: { id: dir, name: "v", root: dir } as VaultInfo };
  }
  const missing = (dir: string) => plain(dir, "rev-list", "--objects", "--all", "--missing=print").split("\n").filter((l) => l.startsWith("?")).length;
  /** Everything of the repository but its objects, which a fetch adds to. */
  const kept = (dir: string) => ["config", "HEAD", "packed-refs", "refs/heads/main"].map((f) => fs.readFileSync(path.join(dir, ".git", f), "utf8")).join("\0");
  /** One git command through the git directory a partial clone's read gets. */
  const run = (args: string[], dir: string) => {
    const folder = plain(dir, "config", "--local", "--list", "-z").split("\0").filter(Boolean).map((e) => e.split(/\n(.*)/s).slice(0, 2) as GitSetting);
    const gitDir = path.join(dir, ".git");
    return throughOwnGitDir({ gitDir, commonDir: gitDir, top: dir }, folder, async (env) => execFileSync("git", args, { cwd: dir, env: { ...process.env, ...env }, encoding: "utf8" }));
  };
  const tmpDirs = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("codecast-git-"));

  test("shows blame, across a rename, and an earlier version", async () => {
    const { from, dir, vault } = partial();
    const [before, dirsBefore] = [kept(dir), tmpDirs()];
    expect(missing(dir)).toBeGreaterThan(1);
    expect(await gitBase(vault, "f", "HEAD~1")).toMatchObject({ exists: true, content: "one\nkept\nlines\nchanged\n" });
    const args = ["blame", "--porcelain", "--", "f"];
    expect(await git(dir, args)).toBe(plain(from, ...args));
    // The file as it is on disk, not as committed.
    fs.appendFileSync(path.join(dir, "f"), "new\n");
    expect(await git(dir, args)).toContain("Not Committed Yet");
    expect(await gitBase(vault, "f", "HEAD~9")).toEqual({ error: "unknown ref" });
    expect(kept(dir)).toBe(before);
    plain(dir, "fsck", "--connectivity-only");
    expect(tmpDirs().filter((d) => !dirsBefore.includes(d))).toEqual([]);
  });

  test("shows an earlier version by any name its own folder gives it", async () => {
    const { dir } = partial();
    const before = plain(dir, "rev-parse", "HEAD~1").trim();
    plain(dir, "checkout", "-q", "-b", "mine", "--no-track", "HEAD");
    plain(dir, "commit", "-q", "--allow-empty", "-m", "mine");
    plain(dir, "update-ref", "refs/remotes/origin/other", before);
    plain(dir, "branch", "-q", "--set-upstream-to=origin/other");
    plain(dir, "tag", "-a", "-m", "t", "tagged", before);
    const tree = `${dir}-linked`;
    plain(dir, "worktree", "add", "-q", "-b", "linked", "--track", tree, "origin/other");
    plain(tree, "reset", "-q", "--hard", "mine");
    const old = { exists: true, content: "one\nkept\nlines\nchanged\n" };
    for (const [root, refs] of [[dir, ["@{u}", "mine@{u}", "tagged", "origin/other", "mine@{0}~2"]], [tree, ["@{u}", "HEAD@{1}"]]] as const) {
      for (const ref of refs) expect({ ref, ...(await gitBase({ id: root, name: "v", root } as VaultInfo, "f", ref)) }).toMatchObject({ ref, ...old });
    }
    plain(dir, "branch", "-q", "--unset-upstream");
    expect(await gitBase({ id: dir, name: "v", root: dir } as VaultInfo, "f", "@{u}")).toEqual({ error: "unknown ref" });
  });

  test("has a status when a staged rename needs content it lacks", async () => {
    const { from, dir } = partial();
    plain(from, "mv", "f", "g");
    fs.writeFileSync(path.join(from, "g"), "two\nkept\nlines\nchanged\nand more\n");
    plain(from, "commit", "-qam", "g");
    plain(dir, "pull", "-q");
    // `f`, as it was two commits back, is not here; `g` is its edited successor.
    plain(dir, "reset", "-q", "--soft", "HEAD~2");
    const lacking = missing(dir);
    const status = await vaultGitStatus({ id: `${dir}-s`, name: "v", root: dir } as VaultInfo, { fresh: true });
    expect(status.files).toEqual({ f: "deleted", g: "added" });
    expect(missing(dir)).toBe(lacking);
    // Asked for that one file, it is still compared with what it was before.
    expect(await gitBase({ id: `${dir}-s`, name: "v", root: dir } as VaultInfo, "g", "HEAD")).toMatchObject({ exists: true, content: "one\nkept\nlines\nchanged\n" });
    // A rename without an edit needs no content, and is still told as one.
    plain(dir, "reset", "-q", "--hard", "origin/main");
    plain(dir, "mv", "g", "h");
    expect((await vaultGitStatus({ id: `${dir}-s`, name: "v", root: dir } as VaultInfo, { fresh: true })).files).toEqual({ h: "renamed" });
  });

  test("a staged rename with an edit is told as one where its content is here", async () => {
    const { dir } = partial();
    plain(dir, "mv", "f", "h");
    fs.appendFileSync(path.join(dir, "h"), "more\n");
    plain(dir, "add", ".");
    expect((await vaultGitStatus({ id: `${dir}-s`, name: "v", root: dir } as VaultInfo, { fresh: true })).files).toEqual({ h: "renamed" });
  });

  test("blame knows the other side of a merge, and an attributes file the config names", async () => {
    const { dir } = partial();
    plain(dir, "checkout", "-q", "-b", "mine", "HEAD~1");
    plain(dir, "commit", "-q", "--allow-empty", "-m", "mine");
    plain(dir, "merge", "-q", "--no-commit", "--no-ff", "origin/main");
    const args = ["blame", "--porcelain", "--", "f"];
    expect(await git(dir, args)).toBe(plain(dir, ...args));
    expect(await git(dir, args)).not.toContain("Not Committed Yet");
    plain(dir, "commit", "-qm", "merged");
    fs.writeFileSync(path.join(dir, ".git/attributes"), "f text eol=crlf\n");
    plain(dir, "config", "core.attributesFile", path.join(dir, ".git/attributes"));
    fs.rmSync(path.join(dir, "f"));
    plain(dir, "checkout", "--", "f");
    expect(fs.readFileSync(path.join(dir, "f"), "utf8")).toContain("\r\n");
    expect(await git(dir, args)).not.toContain("Not Committed Yet");
  });

  test("blame fetches all versions of the file in one go", async () => {
    const { from, dir } = partial();
    for (let i = 0; i < 20; i++) {
      fs.appendFileSync(path.join(from, "f"), `more ${i}\n`);
      plain(from, "commit", "-qam", `more ${i}`);
    }
    plain(dir, "pull", "-q");
    const packs = () => fs.readdirSync(path.join(dir, ".git/objects/pack")).filter((f) => f.endsWith(".promisor")).length;
    const before = packs();
    expect(await git(dir, ["blame", "--porcelain", "--", "f"])).toContain("\tmore 19");
    // One for the file, one for what its name was before.
    expect(packs() - before).toBeLessThanOrEqual(3);
  });

  test("answers in a linked worktree and from a folder below the root", async () => {
    const { dir } = partial();
    const tree = `${dir}-tree`;
    plain(dir, "worktree", "add", "-q", "--detach", tree, "HEAD");
    fs.mkdirSync(path.join(tree, "sub"));
    expect(await git(path.join(tree, "sub"), ["blame", "--porcelain", "--", path.join(tree, "f")])).toContain("\tkept");
  });

  test.each([
    ["remote.origin.uploadpack", (p: string) => p],
    ["filter.x.clean", (p: string) => p],
    ["remote.origin.vcs", () => "planted"],
  ])("starts nothing its config names as %s", async (key, value) => {
    const { dir, vault } = partial();
    plain(dir, "config", key, value(program("planted.sh")));
    expect(await gitBase(vault, "f", "HEAD~1")).toMatchObject({ content: "one\nkept\nlines\nchanged\n" });
    expect(await git(dir, ["blame", "--porcelain", "--", "f"])).toContain("\tkept");
    expect(await git(dir, STATUS)).toBe("");
    expect(fs.existsSync(mark)).toBe(false);
  });

  test("only the remote's address and how files are written come over from its config", async () => {
    const { dir } = partial();
    const url = plain(dir, "config", "remote.origin.url").trim();
    const odd = 'o"d\\d.x';
    for (const [key, value] of [
      ["core.sshCommand", "x"], ["core.gitProxy", "x"], ["core.askPass", "x"], ["core.alternateRefsCommand", "x"], ["core.fsmonitor", "x"],
      ["core.hooksPath", "x"], ["core.worktree", "/"], ["credential.helper", "!x"], ["credential.https://a.b.helper", "!x"], ["gc.recentObjectsHook", "x"],
      ["remote.origin.uploadpack", "x"], ["remote.origin.vcs", "x"], ["remote.origin.proxy", "x"], ["http.sslVerify", "false"], ["http.proxy", "x"],
      ["url.ext::x.insteadOf", "file"], ["protocol.ext.allow", "always"], ["include.path", "x"], ["maintenance.auto", "true"], ["alias.blame", "!x"],
      ["core.autocrlf", "input"], ["extensions.partialclone", "origin"], [`remote.${odd}.url`, 'a "b" \\ #c ;d\n[core]\n\tsshCommand = x'],
    ]) plain(dir, "config", key, value);
    const listed = (await run(["config", "--local", "--list", "-z"], dir)).split("\0").filter(Boolean).map((e) => e.split(/\n(.*)/s).slice(0, 2));
    expect(Object.fromEntries(listed)).toEqual({
      "core.repositoryformatversion": "1", "core.filemode": "true", "core.autocrlf": "input", "extensions.partialclone": "origin",
      "remote.origin.url": url, "remote.origin.promisor": "true", "remote.origin.partialclonefilter": "blob:none",
      [`remote.${odd}.url`]: 'a "b" \\ #c ;d\n[core]\n\tsshCommand = x',
      ...(process.platform === "darwin" ? { "core.ignorecase": "true", "core.precomposeunicode": "true" } : {}),
    });
  });

  test.each([
    'a\\n"][core] sshCommand = x ;', 'a\\n\\"][core] sshCommand = x ;', '"][core] sshCommand = x ;', '"]\\n[core]\\nsshCommand = x\\n[remote "b', "ends in \\", "ends in \\n", "\\\\n", "]\t#;'",
  ])("a remote's name is only a name: %s", async (name) => {
    const { dir } = partial();
    plain(dir, "config", "--remove-section", "remote.origin");
    plain(dir, "config", `remote.${name}.url`, "ssh://example.invalid/x");
    plain(dir, "config", `remote.${name}.promisor`, "true");
    const listed = (await run(["config", "--local", "--list", "--name-only", "-z"], dir)).split("\0").filter((k) => k && !/^core\.(repositoryformatversion|filemode|ignorecase|precomposeunicode)$|^extensions\.partialclone$/.test(k));
    expect(listed).toEqual([`remote.${name}.url`, `remote.${name}.promisor`]);
  });

  test("a HEAD that is no file is not waited for", async () => {
    const { dir } = partial();
    const gitDir = path.join(dir, ".git");
    fs.rmSync(path.join(gitDir, "HEAD"));
    execFileSync("mkfifo", [path.join(gitDir, "HEAD")]);
    await expect(throughOwnGitDir({ gitDir, commonDir: gitDir, top: dir }, [], async () => "read")).rejects.toThrow("HEAD");
  });

  test("the planted upload program does run in plain git", () => {
    const { dir } = partial();
    plain(dir, "config", "remote.origin.uploadpack", program("upload.sh"));
    firesInPlainGit(dir, ["blame", "f"]);
  });

  test("runs no program its address names, also where its config allows that", async () => {
    const { dir } = partial();
    plain(dir, "config", "protocol.ext.allow", "always");
    plain(dir, "config", "remote.origin.url", `ext::touch ${mark}`);
    await expect(git(dir, ["cat-file", "blob", "HEAD~1:f"])).rejects.toThrow();
    expect(fs.existsSync(mark)).toBe(false);
    firesInPlainGit(dir, ["cat-file", "blob", "HEAD~1:f"]);
  });

  test("a local address is used only where the person allows it", async () => {
    const { dir } = partial();
    fs.writeFileSync(globalConfig, "[user]\n\tname = t\n\temail = t@t.t\n");
    plain(dir, "config", "protocol.file.allow", "always");
    await expect(git(dir, ["cat-file", "blob", "HEAD~1:f"])).rejects.toThrow();
  });
});

test("a config git cannot read runs nothing", async () => {
  const dir = repo();
  fs.appendFileSync(path.join(dir, ".git/config"), `[filter "x"]\n\tclean = ${program("filter.sh")}\n[broken\n`);
  touch(dir);
  await expect(git(dir, STATUS)).rejects.toThrow();
  expect(fs.existsSync(mark)).toBe(false);
});
