// The one exception to a machine's hold on worktrees (ct-120191): a run removes the copy it made itself, and a test for
// each condition that keeps it. Every case that stays also checks that nothing of the copy, its branch or its marker moved.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeGithub } from "../test-helpers/fakeGithub";
import { pollUntil } from "../test-helpers/pollUntil";
import { madeTree } from "./madeTree";
import { markOwnCopy, mayPassOver, removeOwnCopy } from "./ownCopy";
import { withWorkspaceOperation } from "./portReservations";
import { runSetup } from "./setup";
import type { WorkspaceManifest } from "./types";

// Each case runs many git commands, which take longer on a loaded machine.
setDefaultTimeout(60_000);

const LISTED = "39fb0c61ff273cac";
const AUTHOR = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...AUTHOR } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const HELD = '{"archive":{"on":false},"hold":{"host":"records","paths":[]}}';
let root = "";
let saved: Record<string, string | undefined> = {};
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-copy-"))); });
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved = {};
  fs.rmSync(root, { recursive: true, force: true });
});

/** A repository, and a copy of its main marked as run-1's. */
function setup() {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const { env, bare } = fakeGithub(root, repo);
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
  for (const [k, v] of Object.entries({ ...env, HOME: home, CODECAST_DIR: "" })) { saved[k] = process.env[k]; process.env[k] = v; }
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\ndist/\n.env*\n*.log\nnotes/\n.codecast/*\n*.tsbuildinfo\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.mkdirSync(path.join(repo, "old"));
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(repo, `old/${n}.json`), `${n}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  git(repo, "push", "-q", "origin", "main");
  const name = "copy-x";
  const tree = path.join(repo, ".codecast/worktrees", name);
  git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, tree, "main");
  const record = path.join(repo, ".git/codecast/run-copies", `${name}.json`);
  const write = (rel: string, text = "x") => { fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true }); fs.writeFileSync(path.join(tree, rel), text); };
  write("node_modules/p/index.js");
  write("node_modules/p/README.md");
  write("dist/out.js");
  write("dist/assets/out.js.map");
  write("dist/package.json");
  write("tsconfig.tsbuildinfo");
  write(".codecast/logs/setup-1.log", "installed");
  const cast = path.join(repo, ".codecast/workspaces", name);
  fs.mkdirSync(cast, { recursive: true });
  fs.writeFileSync(path.join(cast, "state.json"), "{}");
  // The setup is done here. The pauses keep what it wrote and what a test writes apart on the file system's clock.
  Bun.sleepSync(30);
  markOwnCopy(record, { run: "run-1", tree, made: madeTree(tree) });
  Bun.sleepSync(30);
  const holds = (text: string) => fs.writeFileSync(path.join(home, ".codecast/host-trees.json"), text);
  holds(HELD);
  return { repo, bare, holds, tree, record, name, write, cast, branch: `codecast/${name}` };
}
type Copy = ReturnType<typeof setup>;
const remove = (c: Copy, run = "run-1", machine: string | null = LISTED, nothingOpen: (tree: string) => void = () => {}) =>
  removeOwnCopy(c.record, run, [LISTED], { machine: () => machine, reservedFor: () => null, nothingOpen });
const files = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();

/** The copy's own commit, then the same work put on a newer main as `text` and pushed. The first one's id. */
function rebased(c: Copy, text: string): string {
  const commit = (at: string, what: string) => git(at, "commit", "-q", "-m", what, "--author=t <t@t>", "--date=2026-01-02T03:04:05Z");
  c.write("mine.txt", "mine\n");
  git(c.tree, "add", "mine.txt");
  commit(c.tree, "mine");
  const own = git(c.tree, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(c.repo, "a.txt"), "newer\n");
  git(c.repo, "commit", "-q", "-a", "-m", "newer");
  git(c.repo, "push", "-q", "origin", "main");
  git(c.tree, "reset", "-q", "--hard", "main");
  c.write("mine.txt", text);
  git(c.tree, "add", "mine.txt");
  commit(c.tree, "mine");
  git(c.tree, "push", "-q", "origin", c.branch);
  return own;
}

/** Leaves files out of the copy as a project's own setup does: everything, but for these by name. */
function leaveOut(c: Copy, ...names: string[]) {
  git(c.repo, "config", "extensions.worktreeConfig", "true");
  git(c.tree, "sparse-checkout", "set", "--no-cone", "/*", ...names.map((n) => `!/${n}`));
}

/** Cast sets the copy up once more; `writes` is what its install puts there, and `install` how that ends. */
async function setUpAgain(c: Copy, writes: () => void, install = "true") {
  Bun.sleepSync(30);
  const step = () => { Bun.sleepSync(30); writes(); Bun.sleepSync(30); };
  const manifest = { setup: { install: [install], generate: [], migrate: [] } } as unknown as WorkspaceManifest;
  await runSetup(manifest, c.tree, { stream: null, onStep: step }).catch(() => {});
  Bun.sleepSync(30);
}

/** Marks the copy as it is now, apart on the clock from what was written before and what comes after. */
function markAgain(c: Copy) {
  Bun.sleepSync(30);
  markOwnCopy(c.record, { run: "run-1", tree: c.tree, made: madeTree(c.tree) });
  Bun.sleepSync(30);
}

/** A folder of results older than the marker, moved among the packages: from the copy's own file system, so the move leaves the files' own times alone. */
function moveOldIn(c: Copy, to = "node_modules/p/old") {
  const old = path.join(c.repo, "notes-old");
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, "results.json"), "mine");
  markAgain(c);
  fs.renameSync(old, path.join(c.tree, to));
}

async function expectStays(c: Copy, why: string | RegExp, act: () => ReturnType<typeof remove> = () => remove(c)) {
  const before = [files(c.tree), git(c.repo, "worktree", "list"), git(c.repo, "rev-parse", c.branch), fs.readFileSync(c.record, "utf-8")];
  const r = await act();
  expect(r.removed).toBe(false);
  const { again: _, ...said } = r as { again?: string };
  if (typeof why === "string") expect(said).toEqual({ removed: false, why });
  else expect((r as { why: string }).why).toMatch(why);
  expect([files(c.tree), git(c.repo, "worktree", "list"), git(c.repo, "rev-parse", c.branch), fs.readFileSync(c.record, "utf-8")]).toEqual(before);
}

describe("a run's own copy goes", () => {
  test("the folder goes; its branch stays, its log and cast's record are kept beside the marker", async () => {
    const c = setup();
    const head = git(c.tree, "rev-parse", "HEAD");
    const r = await remove(c);
    expect(r.removed && r.line).toMatch(new RegExp(`^Removed the run's own copy ${c.tree} at ${head}, \\d+ MB, 20\\S+Z\\.$`));
    expect(fs.existsSync(c.tree)).toBe(false);
    expect(git(c.repo, "worktree", "list")).not.toContain(c.tree);
    expect(git(c.repo, "rev-parse", c.branch)).toBe(head);
    const beside = path.join(path.dirname(c.record), fs.readdirSync(path.dirname(c.record))[0]);
    expect(files(beside)).toEqual(["marker.json", "setup-1.log", "workspace", "workspace/state.json"]);
    expect(fs.readFileSync(path.join(beside, "setup-1.log"), "utf-8")).toBe("installed");
    expect(fs.existsSync(c.cast)).toBe(false);
  });

  test("a package that another install linked again since is known by its other name", async () => {
    const c = setup();
    fs.linkSync(path.join(c.tree, "node_modules/p/index.js"), path.join(root, "cached.js"));
    expect(await remove(c)).toMatchObject({ removed: true });
    expect(fs.readFileSync(path.join(root, "cached.js"), "utf-8")).toBe("x");
  });

  test("what a second setup of cast's changed among the packages is the setup's", async () => {
    const c = setup();
    await setUpAgain(c, () => { c.write("node_modules/p/index.js", "patched"); c.write("node_modules/q/index.js"); });
    await setUpAgain(c, () => c.write("node_modules/p/index.js", "patched twice"));
    expect(await remove(c)).toMatchObject({ removed: true });
  });

  test("the repository's own package, linked from a source that changed since, is in a commit it stood on", async () => {
    const c = setup();
    fs.mkdirSync(path.join(c.tree, "node_modules/own"));
    fs.linkSync(path.join(c.tree, "a.txt"), path.join(c.tree, "node_modules/own/a.txt"));
    markAgain(c);
    fs.rmSync(path.join(c.tree, "a.txt"));
    c.write("a.txt", "newer\n");
    git(c.tree, "commit", "-q", "-am", "two");
    git(c.tree, "push", "-q", "origin", "HEAD");
    expect(await remove(c)).toMatchObject({ removed: true });
  });

  test("one under another worktree goes, and that one stays as it is", async () => {
    const c = setup();
    const tree = path.join(c.tree, ".codecast/worktrees/inner");
    git(c.repo, "worktree", "add", "-q", "-b", "codecast/inner", tree, "main");
    const cast = path.join(c.tree, ".codecast/workspaces/inner");
    fs.mkdirSync(cast, { recursive: true });
    fs.writeFileSync(path.join(cast, "state.json"), "{}");
    const record = path.join(path.dirname(c.record), "inner.json");
    markOwnCopy(record, { run: "run-2", tree, made: madeTree(tree) });
    expect(await removeOwnCopy(record, "run-2", [LISTED], { machine: () => LISTED, reservedFor: () => null, nothingOpen: () => {} })).toMatchObject({ removed: true });
    expect([fs.existsSync(tree), fs.existsSync(cast), fs.readFileSync(path.join(c.tree, "a.txt"), "utf-8"), git(c.tree, "status", "--porcelain")]).toEqual([false, false, "a\n", ""]);
  });

  test("a commit GitHub has only further down some other branch is found there", async () => {
    const c = setup();
    git(c.tree, "commit", "-q", "--allow-empty", "-m", "own");
    const own = git(c.tree, "rev-parse", "HEAD");
    git(c.repo, "push", "-q", "origin", `${git(c.repo, "commit-tree", `${own}^{tree}`, "-p", own, "-m", "later")}:refs/heads/other`);
    expect(git(c.repo, "ls-remote", "origin")).not.toContain(own);
    await remove(c);
    expect(fs.existsSync(c.tree)).toBe(false);
  });

  // A copy's own log is often all that names such a commit, and it goes with the copy.
  const drafts = (c: Copy) => git(c.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/codecast/drafts").split("\n").filter(Boolean);
  test("what it stood on before and GitHub lacks stays under a ref, with its content", async () => {
    for (const text of ["mine\n", "changed since\n"]) {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(root, { recursive: true });
      const c = setup();
      const own = rebased(c, text);
      expect(git(c.tree, "rev-parse", "HEAD")).not.toBe(own);
      expect(await remove(c)).toMatchObject({ removed: true, line: expect.stringContaining("; 1 earlier commit GitHub lacks stays under refs/codecast/drafts/") });
      expect(fs.existsSync(c.tree)).toBe(false);
      expect(drafts(c)).toEqual([`refs/codecast/drafts/${path.basename(c.record, ".json")}/${own} ${own}`]);
      git(c.repo, "reflog", "expire", "--expire=now", "--all");
      git(c.repo, "gc", "-q", "--prune=now");
      expect(git(c.repo, "show", `${own}:mine.txt`)).toBe("mine");
    }
  });
  test("a merge that was done away with stays under a ref too", async () => {
    const c = setup();
    git(c.tree, "checkout", "-q", "-b", "side");
    c.write("side.txt", "side\n");
    git(c.tree, "add", "side.txt");
    git(c.tree, "commit", "-q", "-m", "side");
    git(c.tree, "push", "-q", "origin", "side");
    git(c.tree, "checkout", "-q", c.branch);
    git(c.tree, "merge", "-q", "--no-ff", "-m", "both", "side");
    const both = git(c.tree, "rev-parse", "HEAD");
    git(c.tree, "reset", "-q", "--hard", "main");
    expect(await remove(c)).toMatchObject({ removed: true });
    expect(drafts(c).map((l) => l.split(" ")[1])).toEqual([both]);
  });
  test("a copy whose commits GitHub all has leaves no such ref", async () => {
    const c = setup();
    expect(await remove(c)).toMatchObject({ removed: true });
    expect(drafts(c)).toEqual([]);
  });

  for (const [what, left] of [["empty, as vite leaves it", []], ["with a config a killed vite left", ["vite.config.ts.timestamp-1798720984768-a1b2c3d4e5f6.mjs", "vite.gallery.config.ts.timestamp-1798720984768-0f.mjs"]]] as Array<[string, string[]]>) {
    test(`vite's folder for its bundled config is no reason to stay, ${what}`, async () => {
      const c = setup();
      c.write("packages/web/node_modules/q/index.js");
      markAgain(c);
      fs.mkdirSync(path.join(c.tree, "packages/web/node_modules/.vite-temp"));
      for (const name of left) c.write(`packages/web/node_modules/.vite-temp/${name}`);
      expect(await remove(c)).toMatchObject({ removed: true });
    });
  }

  test("one that leaves files out by name goes", async () => {
    const c = setup();
    leaveOut(c, "old/1.json", "old/2.json");
    expect(files(path.join(c.tree, "old"))).toEqual(["3.json"]);
    expect(await remove(c)).toMatchObject({ removed: true });
  });
});

describe("a run's own copy stays", () => {
  test("notes the main checkout has only as a link into it", async () => {
    const c = setup();
    c.write("notes/a", "mine");
    fs.symlinkSync(path.join(c.tree, "notes"), path.join(c.repo, "notes"));
    await expectStays(c, "it holds 1 ignored file not known to be rebuildable, the first is notes/a");
    fs.rmSync(path.join(c.repo, "notes"));
    fs.mkdirSync(path.join(c.repo, "notes"));
    fs.writeFileSync(path.join(c.repo, "notes/a"), "mine");
    expect(await remove(c)).toMatchObject({ removed: true });
    expect(fs.readFileSync(path.join(c.repo, "notes/a"), "utf-8")).toBe("mine");
  });
  test("one an acquire, a heal or a destroy is working on; it goes once that is done", async () => {
    const c = setup();
    await withWorkspaceOperation(c.repo, c.name, () => expectStays(c, /has an operation in progress/));
    let during: unknown;
    const r = await removeOwnCopy(c.record, "run-1", [LISTED], { machine: () => LISTED, reservedFor: () => null, nothingOpen: () => {
      during ??= fs.readdirSync(path.join(root, "home/.codecast/workspace-ports/operations")).length;
    } });
    expect(r).toMatchObject({ removed: true });
    expect(during).toBe(1);
  });
  test("a folder another one took the place of is not marked", () => {
    const c = setup();
    const made = madeTree(c.tree);
    fs.renameSync(c.tree, `${c.tree}-was`);
    fs.cpSync(`${c.tree}-was`, c.tree, { recursive: true });
    expect(() => markOwnCopy(`${c.record}.other`, { run: "run-1", tree: c.tree, made })).toThrow("another folder stands where it was made");
    expect(fs.existsSync(`${c.record}.other`)).toBe(false);
  });
  for (const [what, machine] of [["a machine that is not listed", "f68a7744aaaaaaaa"], ["a machine that cannot say which it is", null]] as const) {
    test(what, async () => { const c = setup(); await expectStays(c, "a run removes no copy on this machine", () => remove(c, "run-1", machine)); });
  }
  test("a machine whose record cannot be read", async () => {
    const c = setup();
    await expectStays(c, /ENOENT/, () => removeOwnCopy(c.record, "run-1", [LISTED], { machine: () => fs.readFileSync(path.join(root, "none"), "utf-8"), nothingOpen: () => {} }));
  });
  test("a machine somebody has reserved since", async () => {
    const c = setup();
    const as = (reservedFor: () => string | null) => () => removeOwnCopy(c.record, "run-1", [LISTED], { machine: () => LISTED, reservedFor, nothingOpen: () => {} });
    await expectStays(c, "this machine is reserved: records, until lifted", as(() => "records, until lifted"));
    let asked = 0;
    await expectStays(c, "this machine is reserved: records", as(() => (++asked === 2 ? "records" : null)));
    expect(asked).toBe(2);
    await expectStays(c, "no answer", as(() => { throw new Error("no answer"); }));
    expect(await as(() => "CI (own runner)")()).toMatchObject({ removed: true });
  });
  test.skipIf(process.getuid?.() === 0)("a folder that cannot be listed", async () => {
    const c = setup();
    c.write("dist/shut/a.js");
    fs.chmodSync(path.join(c.tree, "dist/shut"), 0o000);
    try { expect((await remove(c)).removed).toBe(false); } finally { fs.chmodSync(path.join(c.tree, "dist/shut"), 0o755); }
    expect(fs.existsSync(path.join(c.tree, "a.txt"))).toBe(true);
  });
  test("another run's marker", async () => { const c = setup(); await expectStays(c, "another run made it", () => remove(c, "run-2")); });
  test("no marker, as a copy from before has none", async () => {
    const c = setup();
    expect(await removeOwnCopy(`${c.record}.none`, "run-1", [LISTED], { machine: () => LISTED, reservedFor: () => null, nothingOpen: () => {} })).toEqual({ removed: false, why: "no run left a marker for it" });
    expect(fs.existsSync(c.tree)).toBe(true);
  });
  test("a marker that cannot be read", async () => { const c = setup(); fs.writeFileSync(c.record, "{ half"); await expectStays(c, /JSON|parse/i); });
  test("another checkout at the same path", async () => {
    const c = setup();
    fs.renameSync(c.tree, `${c.tree}-was`);
    fs.cpSync(`${c.tree}-was`, c.tree, { recursive: true });
    await expectStays(c, "it is not the copy the marker names");
  });

  for (const [what, change, why] of [
    ["an edited file", (c: Copy) => c.write("a.txt", "edited"), "it holds files that are not committed"],
    ["an untracked file", (c: Copy) => c.write("note.txt"), "it holds files that are not committed"],
    ["an edit git is told to ignore", (c: Copy) => { git(c.tree, "update-index", "--assume-unchanged", "a.txt"); c.write("a.txt", "edited"); }, "git is told to ignore changes to some of its files"],
    ["a file left out, then written again", (c: Copy) => { leaveOut(c, "old/1.json"); c.write("old/1.json", "mine"); }, "it holds files that are not committed"],
    ["the same, with git told not to look", (c: Copy) => { leaveOut(c, "old/1.json"); git(c.repo, "config", "sparse.expectFilesOutsideOfPatterns", "true"); c.write("old/1.json", "mine"); }, "a file git leaves out is there all the same"],
    ["files left out by a wider pattern", (c: Copy) => { git(c.repo, "config", "extensions.worktreeConfig", "true"); git(c.tree, "sparse-checkout", "set", "--no-cone", "/*", "!/old/*"); }, "git is told to ignore changes to some of its files"],
    ["a file hidden besides those left out", (c: Copy) => { leaveOut(c, "old/1.json"); fs.rmSync(path.join(c.tree, "a.txt")); git(c.tree, "update-index", "--skip-worktree", "a.txt"); }, "git is told to ignore changes to some of its files"],
    ["an edit git is told to skip", (c: Copy) => { git(c.tree, "update-index", "--skip-worktree", "a.txt"); c.write("a.txt", "edited"); }, "git is told to ignore changes to some of its files"],
    ["a staged change to a file left out", (c: Copy) => { leaveOut(c, "old/1.json"); git(c.tree, "update-index", "--cacheinfo", `100644,${git(c.tree, "rev-parse", "HEAD:a.txt")},old/1.json`); git(c.tree, "update-index", "--skip-worktree", "old/1.json"); }, "it holds files that are not committed"],
    ["an env file", (c: Copy) => c.write(".env.local", "KEY=1"), "it holds 1 ignored file not known to be rebuildable, the first is .env.local"],
    ["a log", (c: Copy) => c.write("run.log"), "it holds 1 ignored file not known to be rebuildable, the first is run.log"],
    ["notes", (c: Copy) => c.write("notes/a"), "it holds 1 ignored file not known to be rebuildable, the first is notes/a"],
    ["a log beside the setup log", (c: Copy) => c.write(".codecast/logs/mine.log"), "it holds 1 ignored file not known to be rebuildable, the first is .codecast/logs/mine.log"],
    ["a copy inside it", (c: Copy) => c.write(".codecast/worktrees/other/a"), "it holds 1 ignored file not known to be rebuildable, the first is .codecast/worktrees/other/a"],
    ["a table in a build folder", (c: Copy) => c.write("dist/a/results.csv"), "it holds 1 ignored file not known to be rebuildable, the first is dist/a/results.csv"],
    ["a dump in an ignored folder", (c: Copy) => c.write("notes/db.sql"), "it holds 1 ignored file not known to be rebuildable, the first is notes/db.sql"],
    ["recordings", (c: Copy) => { c.write("dist/calls/a.webm"); c.write("dist/calls/b.webm"); }, "it holds 2 ignored files not known to be rebuildable, the first is dist/calls/a.webm"],
    ["a result file in a build folder", (c: Copy) => c.write("dist/results.json"), "it holds 1 ignored file not known to be rebuildable, the first is dist/results.json"],
    ["a report in a build folder", (c: Copy) => c.write("dist/report.html"), "it holds 1 ignored file not known to be rebuildable, the first is dist/report.html"],
    ["a link in a build folder", (c: Copy) => {
      // Its own folder, since files() follows the link and not everybody may read all of /etc.
      const elsewhere = path.join(root, "elsewhere");
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(path.join(elsewhere, "a"), "x");
      fs.symlinkSync(elsewhere, path.join(c.tree, "dist/elsewhere"));
    }, "it holds 1 ignored file not known to be rebuildable, the first is dist/elsewhere"],
    ["an archive in a build folder", (c: Copy) => c.write("dist/backup.tar.gz"), "it holds 1 ignored file not known to be rebuildable, the first is dist/backup.tar.gz"],
    ["a file beside packages in a build folder", (c: Copy) => c.write("dist/node_modules/.env", "KEY=1"), "it holds 1 ignored file not known to be rebuildable, the first is dist/node_modules/.env"],
    ["a file without an ending in a build folder", (c: Copy) => c.write("dist/notes"), "it holds 1 ignored file not known to be rebuildable, the first is dist/notes"],
    ["a repository in a build folder", (c: Copy) => { c.write("dist/own/a"); git(path.join(c.tree, "dist/own"), "init", "-q"); }, "another repository lies in it"],
    ["a file beside the packages", (c: Copy) => c.write("node_modules/note.txt"), "it holds 1 ignored file not known to be rebuildable, the first is node_modules/note.txt"],
    ["a result among the packages", (c: Copy) => c.write("node_modules/.cache/experiments/results.json"), "it holds 1 ignored file not known to be rebuildable, the first is node_modules/.cache/experiments/results.json"],
    ["a package edited since", (c: Copy) => c.write("node_modules/p/index.js", "patched"), "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/index.js"],
    ["one with an old date", (c: Copy) => { c.write("node_modules/p/old.json"); fs.utimesSync(path.join(c.tree, "node_modules/p/old.json"), 1, 1); }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/old.json"],
    ["a folder of old files moved among the packages", moveOldIn, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/old"],
    ["the same, with a file in it that a commit has too", (c: Copy) => { moveOldIn(c); c.write("node_modules/p/old/a.txt", fs.readFileSync(path.join(c.tree, "a.txt"), "utf-8")); }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/old"],
    ["the same, with a file in it that a second setup wrote", async (c: Copy) => { moveOldIn(c); await setUpAgain(c, () => fs.writeFileSync(path.join(c.tree, "node_modules/p/old/k.js"), "k")); }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p"],
    ["old files moved in, where a second setup then wrote into the folder and beside it", async (c: Copy) => { moveOldIn(c); await setUpAgain(c, () => { c.write("node_modules/p/old/k.js"); c.write("node_modules/p/new.js"); }); }, "something was written among its packages before a setup ran there again, the first is node_modules/p/old"],
    ["old files moved in beside the packages, where a second setup then wrote", async (c: Copy) => { moveOldIn(c, "node_modules/.cache"); await setUpAgain(c, () => c.write("node_modules/.cache/x.js")); }, "something was written among its packages before a setup ran there again, the first is node_modules/.cache"],
    ["a result whose mode a second setup changed", async (c: Copy) => { c.write("node_modules/p/results.json"); await setUpAgain(c, () => {}, "chmod -R u+rwx node_modules"); }, "something was written among its packages before a setup ran there again, the first is node_modules/p/results.json"],
    ["a result two setups went over", async (c: Copy) => { c.write("node_modules/p/results.json"); for (const _ of [1, 2]) await setUpAgain(c, () => {}, "chmod -R u+rwx node_modules"); }, "something was written among its packages before a setup ran there again, the first is node_modules/p/results.json"],
    ["what a second setup changed, with no note of what stood there before", async (c: Copy) => {
      await setUpAgain(c, () => c.write("node_modules/p/index.js", "patched"));
      const { setups, ...marker } = JSON.parse(fs.readFileSync(c.record, "utf-8"));
      expect(Object.values(setups)).toEqual([[]]);
      fs.writeFileSync(c.record, JSON.stringify(marker));
    }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/index.js"],
    ["one written before a second setup", async (c: Copy) => { c.write("node_modules/p/results.json"); await setUpAgain(c, () => c.write("node_modules/p/index.js", "patched")); }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/results.json"],
    ["one written after a second setup", async (c: Copy) => { await setUpAgain(c, () => c.write("node_modules/p/index.js", "patched")); c.write("node_modules/p/results.json"); }, "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/results.json"],
    ["what a second setup changed that did not finish", (c: Copy) => setUpAgain(c, () => c.write("node_modules/p/index.js", "patched"), "false"), "it holds 1 ignored file not known to be rebuildable, the first is node_modules/p/index.js"],
    ["one under two names, both in it", (c: Copy) => { c.write("node_modules/p/a.json"); fs.mkdirSync(path.join(c.tree, "node_modules/q")); fs.linkSync(path.join(c.tree, "node_modules/p/a.json"), path.join(c.tree, "node_modules/q/a.json")); }, "it holds 2 ignored files not known to be rebuildable, the first is node_modules/p/a.json"],
    ["a result among packages in a build folder", (c: Copy) => c.write("dist/node_modules/p/results.json"), "it holds 1 ignored file not known to be rebuildable, the first is dist/node_modules/p/results.json"],
    ["an env file in a build folder", (c: Copy) => c.write("dist/server/.env", "KEY=1"), "it holds 1 ignored file not known to be rebuildable, the first is dist/server/.env"],
  ] as Array<[string, (c: Copy) => void | Promise<void>, string]>) {
    test(what, async () => { const c = setup(); await change(c); await expectStays(c, why); });
  }

  for (const [what, at, put] of [
    ["another file in vite's temp folder", "packages/web/node_modules/.vite-temp/results.json", null],
    ["a file named nearly as vite names them", "packages/web/node_modules/.vite-temp/notes.timestamp-1-a.mjs", null],
    ["a folder in vite's temp folder, moved in with its old times", "packages/web/node_modules/.vite-temp/old", "folder"],
    ["a folder of that name anywhere else", "node_modules/.vite-temp", "empty"],
  ] as Array<[string, string, string | null]>) {
    test(`${what}`, async () => {
      const c = setup();
      c.write("packages/web/node_modules/q/index.js");
      markAgain(c);
      if (put === "folder") { fs.mkdirSync(path.dirname(path.join(c.tree, at))); moveOldIn(c, at); }
      else if (put === "empty") fs.mkdirSync(path.join(c.tree, at));
      else c.write(at);
      await expectStays(c, `it holds 1 ignored file not known to be rebuildable, the first is ${at}`);
    });
  }

  test("one in a folder that is no checkout of this repository", async () => {
    const c = setup();
    const tree = path.join(c.repo, "notes/.codecast/worktrees/inner");
    git(c.repo, "worktree", "add", "-q", "-b", "codecast/inner", tree, "main");
    markOwnCopy(c.record, { run: "run-1", tree, made: madeTree(tree) });
    await expectStays(c, "it is not where cast keeps its worktrees");
    expect(fs.existsSync(path.join(tree, "a.txt"))).toBe(true);
  });

  test("a commit that is not on GitHub", async () => {
    const c = setup();
    git(c.tree, "commit", "-q", "--allow-empty", "-m", "own");
    await expectStays(c, `its commit ${git(c.tree, "rev-parse", "HEAD").slice(0, 12)} is not on GitHub`);
  });
  test("an earlier commit GitHub lacks that cannot be given a ref", async () => {
    const c = setup();
    rebased(c, "other\n");
    // A ref of this name leaves no room for any below it.
    git(c.repo, "update-ref", "refs/codecast/drafts", "main");
    await expectStays(c, /^git failed/);
  });
  test("a commit it stands on now, though GitHub has the same change under another one", async () => {
    const c = setup();
    const own = rebased(c, "mine\n");
    git(c.tree, "reset", "-q", "--hard", own);
    await expectStays(c, `its commit ${own.slice(0, 12)} is not on GitHub`);
  });
  test("a commit only this machine's bookmark of GitHub has", async () => {
    const c = setup();
    git(c.repo, "push", "-q", "-f", "origin", `${git(c.repo, "commit-tree", "main:old", "-m", "other")}:refs/heads/main`);
    git(c.repo, "update-ref", "refs/remotes/origin/main", "main");
    await expectStays(c, /is not on GitHub$/);
  });
  test("GitHub does not answer", async () => { const c = setup(); process.env.GIT_SSH_COMMAND = "false"; await expectStays(c, /^git failed/); });
  test("an origin that is not GitHub", async () => { const c = setup(); git(c.repo, "remote", "set-url", "origin", c.bare); await expectStays(c, "its origin is not GitHub"); });
  test("a commit this machine's own branch has, and GitHub does not", async () => {
    const c = setup();
    git(c.tree, "commit", "-q", "--allow-empty", "-m", "own");
    git(c.repo, "branch", "aside", c.branch);
    await expectStays(c, /is not on GitHub$/);
  });

  test("a rebase under way, a lock, a session", async () => {
    const c = setup();
    git(c.repo, "worktree", "lock", c.tree);
    await expectStays(c, "git has work open there (locked)");
    git(c.repo, "worktree", "unlock", c.tree);
    fs.mkdirSync(path.join(c.repo, ".git/worktrees", c.name, "rebase-merge"));
    await expectStays(c, "git has work open there (rebase-merge)");
    fs.rmdirSync(path.join(c.repo, ".git/worktrees", c.name, "rebase-merge"));
    fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":["s"]}');
    await expectStays(c, "a session worked in it");
    fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":"s"}');
    await expectStays(c, "cast's record of it cannot be read");
    fs.rmSync(path.join(c.cast, "state.json"));
    await expectStays(c, "cast has no record of it");
  });
  // git itself would refuse for the first, and say nothing about the others.
  for (const [what, change, why] of [
    ["an untracked file", (c: Copy) => c.write("late.txt"), "it holds files that are not committed"],
    ["an ignored file", (c: Copy) => c.write(".env.local", "KEY=1"), "it holds 1 ignored file not known to be rebuildable, the first is .env.local"],
    ["a commit, made and left again", (c: Copy) => { git(c.tree, "commit", "-q", "--allow-empty", "-m", "own"); git(c.tree, "reset", "-q", "--hard", "HEAD~1"); }, "its commit changed meanwhile"],
    ["more in its setup log", (c: Copy) => fs.appendFileSync(path.join(c.tree, ".codecast/logs/setup-1.log"), " more"), "its setup log changed meanwhile"],
    ["another marker", (c: Copy) => fs.writeFileSync(c.record, fs.readFileSync(c.record, "utf-8").replace('"run":"run-1"', '"run":"run-2"')), "its marker changed meanwhile"],
    ["a session's start", (c: Copy) => fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":["s"]}'), "a session worked in it"],
  ] as Array<[string, (c: Copy) => void, string]>) {
    test(`${what} while it is judged`, async () => {
      const c = setup();
      expect(await remove(c, "run-1", LISTED, () => change(c))).toEqual({ removed: false, why });
      expect(fs.existsSync(path.join(c.tree, "a.txt"))).toBe(true);
    });
  }

  test("a hold on this very copy, on what it lies in or on something in it", async () => {
    const c = setup();
    for (const held of [c.tree, path.dirname(c.tree), path.join(c.tree, "dist")]) {
      for (const entry of [held, { path: held, reason: "mine" }]) {
        c.holds(JSON.stringify({ hold: { host: "records", paths: [entry] } }));
        await expectStays(c, /^on this host's never-touch list/);
      }
    }
  });
  test("a hold list that cannot be read, or says something unknown", async () => {
    const c = setup();
    for (const text of ['{"hold":{"host":true,"until":"x"}}', '{"hold":{"host":true,"paths":"/a"}}', '{"hold":{"host":true,"paths":[{"path":"/a","by":"x"}]}}', '{"hold":{"host":true,"paths":[1]}}', '{"other":1}', "[]"]) {
      c.holds(text);
      await expectStays(c, /^this host's never-touch list cannot be read/);
    }
    c.holds("{ half");
    await expectStays(c, /^this host's never-touch list cannot be read/);
    // As it is refused for the whole host, a path that is not absolute may be meant for this copy.
    for (const entry of [`.codecast/worktrees/${c.name}`, { path: `.codecast/worktrees/${c.name}`, reason: "mine" }]) {
      c.holds(JSON.stringify({ hold: { host: true, paths: [entry] } }));
      await expectStays(c, /is not an absolute path/);
    }
  });
  test("a hold list that is missing, or holds no machine, is not the one cast refused by", async () => {
    const c = setup();
    for (const text of ['{"hold":{"host":false}}', "{}"]) {
      c.holds(text);
      await expectStays(c, "this host is not held as a whole");
    }
    fs.rmSync(path.join(root, "home/.codecast/host-trees.json"));
    await expectStays(c, "this host is not held as a whole");
  });
  test("a hold through a link, on something that is not there yet", async () => {
    const c = setup();
    fs.symlinkSync(c.tree, path.join(root, "link"));
    c.holds(JSON.stringify({ hold: { host: true, paths: [path.join(root, "link/later/notes")] } }));
    await expectStays(c, /^on this host's never-touch list/);
  });
  test("the hold list is read where cast has its folder", async () => {
    const c = setup();
    const other = path.join(root, "cast-dir");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "host-trees.json"), JSON.stringify({ hold: { host: true, paths: [c.tree] } }));
    process.env.CODECAST_DIR = other;
    await expectStays(c, /^on this host's never-touch list/);
  });
  test("something opened while its files were read again", async () => {
    const c = setup();
    let looks = 0;
    await expectStays(c, "a process has it open", () => remove(c, "run-1", LISTED, () => { if (++looks === 2) throw new Error("a process has it open"); }));
    expect(looks).toBe(2);
  });
  test("a hold on the whole machine, or on another folder, is not on the copy", async () => {
    const c = setup();
    c.holds(JSON.stringify({ archive: { on: false, idle_days: 7 }, hold: { host: "records", paths: [`${c.tree}-other`, "~/elsewhere"] } }));
    expect(await remove(c)).toMatchObject({ removed: true });
  });

  test.skipIf(process.getuid?.() === 0)("a removal git cannot finish is told as that, and never as a copy that stays", async () => {
    const c = setup();
    const stuck = path.join(c.tree, "node_modules/p");
    const head = git(c.tree, "rev-parse", "HEAD");
    fs.chmodSync(stuck, 0o555);
    // As if the setup had left it so: a package folder changed after it keeps the copy.
    markAgain(c);
    try {
      const r = await remove(c);
      expect(r).toMatchObject({ removed: false, partly: true });
      expect((r as { why: string }).why).toStartWith(`The removal of the run's own copy ${c.tree} at ${head} began and did not finish: `);
      expect(fs.existsSync(c.record)).toBe(true);
    } finally { fs.chmodSync(stuck, 0o755); }
  });
});

describe.skipIf(process.platform !== "linux")("a process keeps the copy", () => {
  // CI's jobs see only their own user's processes. One of those still keeps the copy; without one, the unseen ones do.
  const seesAll = process.platform === "linux" && fs.existsSync("/proc/1");
  const unlessHidden = seesAll ? { removed: true } : { removed: false, why: "the processes of this machine cannot be read" };
  // Which services a machine runs differs, so all that cannot be read are passed over here, except in the last test.
  const act = (c: Copy, passOver = (_: { name: string }) => true) => removeOwnCopy(c.record, "run-1", [LISTED], { machine: () => LISTED, reservedFor: () => null, passOver });
  for (const how of ["its folder", "an open file", "a loaded file"]) {
    test(how, async () => {
      const c = setup();
      const at = path.join(c.tree, "a.txt");
      const p = how === "a loaded file"
        ? spawn(process.execPath, ["-e", `const m = Bun.mmap(${JSON.stringify(at)}); console.log(m.length); setTimeout(() => console.log(m[0]), 60_000)`], { cwd: "/", stdio: ["ignore", "pipe", "ignore"] })
        : how === "its folder" ? spawn("sleep", ["60"], { cwd: c.tree, stdio: "ignore" })
          : spawn("bash", ["-c", 'exec 5< "$1"; echo open; exec sleep 60 > /dev/null', "bash", at], { cwd: "/", stdio: ["ignore", "pipe", "ignore"] });
      const ended = new Promise((done) => p.on("exit", done));
      if (p.stdout) await new Promise((done) => p.stdout!.once("data", done));
      try { await expectStays(c, "a process has it open", () => act(c)); } finally { p.kill(); await ended; }
      expect(await act(c)).toMatchObject(unlessHidden);
    }, 30_000);
  }

  test.skipIf(!seesAll || process.getuid?.() === 0)("one started in it while another hid for a moment", async () => {
    const c = setup();
    const started: ChildProcess[] = [];
    // The first hidden process keeps the copy for one look, and by the next a new one stands in it.
    const passOver = () => {
      if (started.length) return true;
      started.push(spawn("sleep", ["60"], { cwd: c.tree, stdio: "ignore" }));
      return false;
    };
    try { await expectStays(c, "a process has it open", () => act(c, passOver)); } finally {
      const [p] = started;
      if (p) { p.kill("SIGKILL"); await new Promise((done) => (p.exitCode !== null || p.signalCode ? done(0) : p.once("exit", done))); }
    }
    expect(started).toHaveLength(1);
  });
  test("a process that ended and waits for its parent does not", async () => {
    const c = setup();
    const ended = path.join(root, "own-copy-ended");
    fs.symlinkSync(fs.realpathSync(Bun.which("sleep")!), ended);
    const p = spawn("bash", ["-c", '"$1" 60 > /dev/null & echo $!; exec sleep 60 > /dev/null', "bash", ended], { cwd: "/", stdio: ["ignore", "pipe", "ignore"] });
    const pid = await new Promise<string>((done) => p.stdout!.once("data", (d) => done(String(d).trim())));
    const named = (of: string | number) => fs.readFileSync(`/proc/${of}/comm`, "utf-8").trim();
    try {
      // Ended only once its parent is `sleep`, which never asks after a child: bash collects one that ends sooner.
      await pollUntil(() => named(p.pid!) === "sleep" && named(pid) === "own-copy-ended", "both to run");
      process.kill(Number(pid));
      await pollUntil(() => / Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf-8")), "the process to end");
      const asked: string[] = [];
      expect(await act(c, ({ name }) => { asked.push(name); return true; })).toMatchObject(unlessHidden);
      expect(asked).not.toContain("own-copy-ended");
      expect(fs.existsSync(`/proc/${pid}`)).toBe(true);
    } finally { p.kill(); }
  }, 30_000);

  test.skipIf(!seesAll)("a process that cannot be read and is not on the list", async () => {
    const c = setup();
    let hidden = false;
    try { fs.readlinkSync("/proc/1/cwd"); } catch { hidden = true; }
    const asked: string[] = [];
    const none = () => act(c, ({ name }) => { asked.push(name); return false; });
    // Everything is this user's to read in a bare container and for root; then there is nothing to keep it for.
    if (hidden) await expectStays(c, /^process \d+ \(.+\) cannot be read and is not on the list of system services$/, none);
    else expect(await none()).toMatchObject({ removed: true });
    expect(asked.length > 0).toBe(hidden);
  });

  test.skipIf(!seesAll)("only what a later look could find otherwise says so", async () => {
    const c = setup();
    const again = async (act: () => Promise<unknown>) => ((await act()) as { again?: string }).again;
    const p = spawn("sleep", ["60"], { cwd: c.tree, stdio: "ignore" });
    try { await new Promise((done) => p.once("spawn", done)); expect(await again(() => act(c))).toBe("else"); } finally { p.kill("SIGKILL"); }
    await new Promise((done) => (p.exitCode !== null || p.signalCode ? done(0) : p.once("exit", done)));
    if (process.getuid?.() !== 0) expect(await again(() => act(c, () => false))).toBe("process");
    c.write("mine.txt");
    expect(await act(c)).toEqual({ removed: false, why: "it holds files that are not committed" });
  });
});

// The look itself, where sudo needs no password and all processes show, as on the line's machines.
const maySudo = process.platform === "linux" && fs.existsSync("/proc/1") && process.getuid?.() !== 0 && spawnSync("sudo", ["-n", "true"]).status === 0;
describe.skipIf(!maySudo)("a sudo that runs beside the copy", () => {
  // Only what this test starts is judged by the rule; what else the machine hides is passed over.
  const sudos = new Set<string>();
  const own = (h: { name: string; parent: string }) => h.name === "own-copy-waits" || h.name === "unshare" && sudos.has(h.parent) || (h.name === "sudo" && h.parent === String(process.pid));
  const beside = async (c: Copy, ...words: string[]) => {
    const p = spawn("sudo", ["-n", ...words], { cwd: "/", stdio: "ignore" });
    const ended = new Promise((done) => p.once("exit", done));
    try {
      await pollUntil(() => spawnSync("pgrep", ["-P", String(p.pid)]).status === 0, "sudo to start its command");
      await Bun.sleep(300);
      sudos.add(String(p.pid));
      return await removeOwnCopy(c.record, "run-1", [LISTED], { machine: () => LISTED, reservedFor: () => null, passOver: (h) => !own(h) || mayPassOver(h, process.getuid!()) });
    } finally {
      // By the program's own path in this test's folder: an unshare that waits lets a plain end signal pass it by.
      spawnSync("sudo", ["-n", "pkill", "-KILL", "-f", `^${path.join(root, "own-copy-waits")} `]);
      await ended;
    }
  };
  test("does not keep it when its command runs as this user elsewhere, and keeps it when that is hidden or in the copy", async () => {
    const me = ["setpriv", `--reuid=${process.getuid!()}`, `--regid=${process.getgid!()}`, "--clear-groups"];
    const c = setup();
    const waits = path.join(root, "own-copy-waits");
    fs.copyFileSync("/usr/bin/sleep", waits);
    fs.chmodSync(waits, 0o755);
    expect(await beside(c, waits, "61")).toMatchObject({ removed: false, why: expect.stringContaining("(own-copy-waits) cannot be read"), again: "process" });
    expect(await beside(c, ...me, "env", "-C", c.tree, waits, "62")).toMatchObject({ removed: false, why: "a process has it open" });
    // A root unshare that waits is passed over as well, and what it waits for is looked at.
    const closed = ["unshare", "--net", "--fork"];
    expect(await beside(c, ...closed, waits, "64")).toMatchObject({ removed: false, why: expect.stringContaining("(own-copy-waits) cannot be read") });
    expect(await beside(c, ...closed, ...me, waits, "65")).toMatchObject({ removed: true });
  });
});

describe("a process whose open files are hidden", () => {
  const may = (p: { name: string; parent?: string; uid?: number | null; cgroup?: string | null }) =>
    mayPassOver({ parent: "1", uid: 0, cgroup: "0::/system.slice/x.service\n", ...p }, 1000, new Set(["cron", "systemd"]), new Set(["sshd"]));
  test("a listed service in its place is passed over, and so is a kernel thread", async () => {
    expect(may({ name: "cron" })).toBe(true);
    expect(may({ name: "systemd", cgroup: "0::/init.scope\n" })).toBe(true);
    expect(may({ name: "systemd", uid: 1000, cgroup: "0::/user.slice/user-1000.slice/user@1000.service/init.scope\n" })).toBe(true);
    expect(may({ name: "cron", cgroup: "0::/system.slice/system-postgresql.slice/postgresql@16-main.service\n" })).toBe(true);
    expect(may({ name: "kworker/0:1", parent: "2", cgroup: "0::/\n" })).toBe(true);
  });
  test("earlyoom, packagekitd, uuidd and iscsid are passed over in their own service, and nowhere else", async () => {
    const at = (name: string, uid: number, cgroup: string | null) => mayPassOver({ name, uid, parent: "1", cgroup }, 1000);
    expect(at("earlyoom", 61876, "0::/system.slice/earlyoom.service\n")).toBe(true);
    expect(at("packagekitd", 0, "0::/system.slice/packagekit.service\n")).toBe(true);
    expect(at("uuidd", 103, "0::/system.slice/uuidd.service\n")).toBe(true);
    expect(at("iscsid", 0, "0::/system.slice/iscsid.service\n")).toBe(true);
    for (const name of ["earlyoom", "packagekitd", "uuidd", "iscsid"]) {
      for (const cgroup of ["0::/system.slice/x.service\n", "0::/system.slice/codecast-daemon.service\n", "0::/system.slice/earlyoom.service/x\n", "0::/system.slice/packagekit.service.slice/a.service\n", "0::/user.slice/user-1000.slice/user@1000.service/earlyoom.service\n", "0::/user.slice/user-1000.slice/session-4.scope\n", "0::/docker/ab\n", "0::/\n", "", null]) expect(at(name, 0, cgroup)).toBe(false);
    }
    expect(at("earlyoom", 0, "0::/system.slice/packagekit.service\n")).toBe(false);
  });
  test("a foreign name keeps the copy, wherever it runs", async () => {
    for (const name of ["git", "cat", "kthreadd", "cron "]) expect(may({ name })).toBe(false);
  });
  test("a listed name in the wrong place keeps the copy", async () => {
    for (const cgroup of ["0::/user.slice/user-1000.slice/session-4.scope\n", "0::/user.slice/user-1001.slice/user@1001.service/x\n", "0::/docker/ab\n", "0::/system.slicex/a.service\n", "0::/system.slice/docker-ab.scope\n", "0::/system.slice/docker-ab.scope/a.service\n", "0::/system.slice/codecast-daemon.service\n", "0::/\n", "", null]) expect(may({ name: "cron", cgroup })).toBe(false);
  });
  test("root's sshd of an SSH login is passed over, and only as root, by that name, in a session of this user", async () => {
    const session = "0::/user.slice/user-1000.slice/session-6157.scope\n";
    for (const name of ["sshd", "sshd-session"]) expect(may({ name, uid: 0, cgroup: session })).toBe(true);
    for (const uid of [1001, null]) expect(may({ name: "sshd", uid, cgroup: session })).toBe(false);
    for (const name of ["git", "bash", "cron", "sshd-x"]) expect(may({ name, uid: 0, cgroup: session })).toBe(false);
    for (const cgroup of ["0::/user.slice/user-1001.slice/session-1.scope\n", "0::/user.slice/user-1000.slice/session-1.scope/x\n", "0::/docker/ab\n", null]) expect(may({ name: "sshd-session", uid: 0, cgroup })).toBe(false);
  });
  test("a sudo that waits for its command and a systemd-run under one are passed over, and what they run is not", async () => {
    const sudo = { name: "sudo", parent: "50", uid: 1000 as number | null, cgroup: "0::/system.slice/codecast-daemon.service\n", kin: { parent: "bash", parentUid: 1000 as number | null, children: 1 } };
    const waits = { ...sudo, name: "systemd-run", parent: "60", uid: 0 as number | null, kin: { parent: "sudo", parentUid: 1000 as number | null, children: 0 } };
    const pass = (p: Parameters<typeof mayPassOver>[0]) => mayPassOver(p, 1000);
    // As Codecast Worker 7 showed them: a sudo, the second one it starts in a terminal of its own, and systemd-run.
    expect([sudo, { ...sudo, kin: { ...sudo.kin, parent: "sudo" } }, waits].map(pass)).toEqual([true, true, true]);
    expect(pass({ ...sudo, kin: { ...sudo.kin, children: 0 } })).toBe(false);
    for (const p of [sudo, waits]) {
      for (const uid of [1001, null]) expect(pass({ ...p, uid })).toBe(false);
      expect(pass({ ...p, kin: undefined })).toBe(false);
    }
    // The command itself, when it is hidden as well.
    for (const name of ["bash", "setsid", "bun", "git"]) expect(pass({ ...waits, name })).toBe(false);
    expect(pass({ ...waits, kin: { ...waits.kin, parent: "bash" } })).toBe(false);
    for (const parentUid of [0, 1001, null]) expect(pass({ ...waits, kin: { ...waits.kin, parentUid } })).toBe(false);
    expect(pass({ ...waits, kin: { ...waits.kin, children: 1 } })).toBe(false);
    // Root's, in a service of its own, with the test it put in a closed network under it.
    for (const name of ["unshare", "nsenter"]) {
      const closes = { name, parent: "1", uid: 0 as number | null, cgroup: "0::/system.slice/fence-1.service\n", kin: { parent: "systemd", parentUid: 0, children: 1 } };
      expect(pass(closes)).toBe(true);
      expect(pass({ ...closes, kin: { ...closes.kin, children: 0 } })).toBe(false);
      for (const uid of [1000, 1001, null]) expect(pass({ ...closes, uid })).toBe(false);
    }
  });
  // The list itself, against what a line machine hid from its user on Dec 28 with two people logged in (jx77maa's reading).
  test("on a line machine nothing that runs by itself keeps the copy", async () => {
    const user = "/user.slice/user-1000.slice";
    const seen: Array<[number, string, string]> = [
      ...["chronyd", "dbus-daemon", "polkitd", "postgres", "ModemManager", "acpid", "agetty", "amazon-ssm-agen", "cron", "fwupd", "irqbalance", "multipathd", "networkd-dispat", "snapd", "sshd", "systemd-journal",
        "systemd-logind", "systemd-udevd", "udisksd", "unattended-upgr", "rsyslogd", "systemd-network", "systemd-resolve"].map((name): [number, string, string] => [0, name, "/system.slice/a.service"]),
      [0, "systemd", "/init.scope"], [1000, "systemd", `${user}/user@1000.service/init.scope`], [1000, "(sd-pam)", `${user}/user@1000.service/init.scope`],
      [1000, "gpg-agent", `${user}/user@1000.service/app.slice/gpg-agent.service`], [0, "sshd", `${user}/session-6157.scope`], [1000, "sshd", `${user}/session-6157.scope`],
    ];
    const pass = (uid: number, name: string, at: string, parent = "1") => mayPassOver({ uid, name, parent, cgroup: `0::${at}\n` }, 1000);
    expect(seen.filter((p) => !pass(...p))).toEqual([]);
    expect(pass(0, "kthreadd", "/", "0")).toBe(true);
    for (const name of ["git", "node", "bun", "claude", "cast", "sleep", "stat", "bash"]) expect(pass(1000, name, "/system.slice/codecast-daemon.service")).toBe(false);
  });
  test("this user's own sshd goes by name; another user's does not", async () => {
    const cgroup = "0::/user.slice/user-1000.slice/session-4.scope\n";
    expect(may({ name: "sshd", uid: 1000, cgroup })).toBe(true);
    expect(may({ name: "sshd", uid: 1001, cgroup })).toBe(false);
    expect(may({ name: "sshd", uid: null, cgroup })).toBe(false);
  });
});
