// The one exception to a machine's hold on worktrees (ct-120026): a run removes the copy it made itself, and a test for
// each condition that keeps it. Every case that stays also checks that nothing of the copy, its branch or its marker moved.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeGithub } from "../test-helpers/fakeGithub";
import { pollUntil } from "../test-helpers/pollUntil";
import { listKept } from "../worktreeArchive";
import { KEPT_COPY_REF_PREFIX, markOwnCopy, mayLetGo, mayPassOver, noteOwnCommits, removeOwnCopy } from "./ownCopy";

// Each case runs many git commands, which take longer on a loaded machine.
setDefaultTimeout(60_000);

const LINUX_B = "39fb0c61ff273cac";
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

/** A repository on its run's branch, and a copy of main in it marked as run-1's, as Local CI leaves one. */
function setup(kind: "main" | "change" = "main") {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const { env, bare } = fakeGithub(root, repo);
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
  for (const [k, v] of Object.entries({ ...env, HOME: home, CODECAST_DIR: "" })) { saved[k] = process.env[k]; process.env[k] = v; }
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\ndist/\n.env*\n*.log\nnotes/\n.codecast/*\n*.tsbuildinfo\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "checkout", "-q", "-b", "run-branch");
  git(repo, "commit", "-q", "--allow-empty", "-m", "the change");
  const name = "local-main-x";
  const tree = path.join(repo, ".codecast/worktrees", name);
  git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, tree, kind === "main" ? "main" : "run-branch");
  const record = path.join(repo, ".git/codecast/local-ci-scratch", `${name}.run`);
  markOwnCopy(record, { run: "run-1", tree, branch: `codecast/${name}`, ...(kind === "change" ? { runBranch: "run-branch" } : {}) });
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
  const holds = (text: string) => fs.writeFileSync(path.join(home, ".codecast/host-trees.json"), text);
  holds(HELD);
  return { repo, bare, holds, tree, record, name, write, cast, branch: `codecast/${name}` };
}
type Copy = ReturnType<typeof setup>;
const remove = (c: Copy, run = "run-1", machine: string | null = LINUX_B, nothingOpen: (tree: string) => void = () => {}) =>
  removeOwnCopy(c.record, run, { machine: () => machine, reservedFor: () => null, nothingOpen });
const refs = (c: Copy) => git(c.repo, "for-each-ref", "--format=%(refname) %(objectname)");
const kept = (c: Copy) => git(c.repo, "for-each-ref", "--format=%(objectname)", KEPT_COPY_REF_PREFIX).split("\n").filter(Boolean);
const files = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();

function expectStays(c: Copy, why: string | RegExp, act = () => remove(c)) {
  const before = [files(c.tree), git(c.repo, "worktree", "list"), git(c.repo, "rev-parse", c.branch), fs.readFileSync(c.record, "utf-8")];
  const r = act();
  expect(r.removed).toBe(false);
  if (typeof why === "string") expect(r).toEqual({ removed: false, why });
  else expect((r as { why: string }).why).toMatch(why);
  expect([files(c.tree), git(c.repo, "worktree", "list"), git(c.repo, "rev-parse", c.branch), fs.readFileSync(c.record, "utf-8")]).toEqual(before);
}

describe("a run's own copy goes", () => {
  test("a copy of main: folder and branch go, its commit is named, its log and cast's record are kept", async () => {
    const c = setup();
    const head = git(c.tree, "rev-parse", "HEAD");
    const r = remove(c);
    expect(r.removed && r.line).toMatch(new RegExp(`^Removed the run's own copy ${c.tree} at ${head}, \\d+ MB, 20\\S+Z; its commit is kept as refs/codecast/kept/run-1-local-main-x-${head.slice(0, 12)}\\.$`));
    expect(fs.existsSync(c.tree)).toBe(false);
    expect(git(c.repo, "worktree", "list")).not.toContain(c.name);
    expect(git(c.repo, "branch", "--list", c.branch)).toBe("");
    expect(kept(c)).toEqual([head]);
    const beside = path.join(path.dirname(c.record), fs.readdirSync(path.dirname(c.record))[0]);
    expect(files(beside)).toEqual(["marker.json", "setup-1.log", "workspace", "workspace/state.json"]);
    expect(fs.readFileSync(path.join(beside, "setup-1.log"), "utf-8")).toBe("installed");
    expect(fs.existsSync(c.cast)).toBe(false);
    expect(git(c.repo, "symbolic-ref", "--short", "HEAD")).toBe("run-branch");
    // `cast ws archived` lists archived trees, which this is not.
    expect(await listKept(c.repo)).toEqual([]);
  });

  test("a copy of the change, moved onto a newer main: the rewritten commit is named, the change stays on the run's branch", () => {
    const c = setup("change");
    git(c.repo, "push", "-q", "origin", `${git(c.repo, "commit-tree", "main^{tree}", "-p", "main", "-m", "two")}:refs/heads/main`);
    git(c.repo, "fetch", "-q", "origin");
    git(c.tree, "checkout", "-q", "--detach");
    git(c.tree, "rebase", "-q", "--keep-empty", "origin/main");
    const head = git(c.tree, "rev-parse", "HEAD");
    noteOwnCommits(c.record, "run-1", [head]);
    expect(remove(c).removed).toBe(true);
    expect(kept(c)).toEqual([head]);
    expect(git(c.repo, "log", "-1", "--format=%s", "run-branch")).toBe("the change");
  });

  test("commits of a rebase that was given up are named as well", () => {
    const c = setup("change");
    git(c.tree, "checkout", "-q", "--detach");
    const change = git(c.tree, "rev-parse", "HEAD");
    git(c.tree, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
    const given = git(c.tree, "rev-parse", "HEAD");
    noteOwnCommits(c.record, "run-1", [given]);
    git(c.tree, "reset", "-q", "--hard", change);
    expect(remove(c)).toMatchObject({ removed: true });
    expect(kept(c).sort()).toEqual([change, given].sort());
  });

  test("a branch that moved stays, and the line says so", () => {
    const c = setup();
    git(c.tree, "checkout", "-q", "--detach");
    git(c.repo, "branch", "-q", "-f", c.branch, "run-branch");
    const r = remove(c);
    expect(r.removed && r.line).toContain(`its branch ${c.branch} stays: it moved.`);
    expect(git(c.repo, "rev-parse", c.branch)).toBe(git(c.repo, "rev-parse", "run-branch"));
  });
});

describe("before cast ws destroy takes a copy", () => {
  const ask = (c: Copy, run = "run-1", reserved: string | null = null) => mayLetGo(c.record, run, { reservedFor: () => reserved });
  test("the run's own, with packages and build output in it, may go, and asking changes nothing", () => {
    const c = setup();
    const before = [files(c.tree), refs(c), fs.readFileSync(c.record, "utf-8")];
    expect(ask(c)).toBeNull();
    // A machine used for something else is no reason to keep it.
    expect(ask(c, "run-1", "Union CI (own CI runner)")).toBeNull();
    expect([files(c.tree), refs(c), fs.readFileSync(c.record, "utf-8")]).toEqual(before);
  });
  test("whatever is not the run's, cannot be built again or cannot be read keeps it", () => {
    const c = setup();
    expect(ask(c, "run-2")).toBe("another run made it");
    expect(ask(c, "")).toBe("another run made it");
    for (const why of ["records, until lifted", "Records"]) expect(ask(c, "run-1", why)).toBe(`this machine is reserved: ${why}`);
    expect(mayLetGo(c.record, "run-1", { reservedFor: () => { throw new Error("no answer"); } })).toBe("no answer");
    expect(mayLetGo(`${c.record}.none`, "run-1", { reservedFor: () => null })).toBe("no run left a marker for it");
    fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":["s"]}');
    expect(ask(c)).toBe("a session worked in it");
    fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":"s"}');
    expect(ask(c)).toBe("cast's record of it cannot be read");
    fs.rmSync(path.join(c.cast, "state.json"));
    expect(ask(c)).toBe("cast has no record of it");
    fs.writeFileSync(path.join(c.cast, "state.json"), "{}");
    c.write("dist/calls/a.webm");
    expect(ask(c)).toBe("it holds 1 ignored file not known to be rebuildable, the first is dist/calls/a.webm");
  });
});

describe("a commit only the copy's own record has, before cast ws destroy takes it", () => {
  const ask = (c: Copy) => mayLetGo(c.record, "run-1", { reservedFor: () => null });
  /** A commit made in the copy, which then went back to where it was. */
  const madeAndLeft = (c: Copy) => {
    const was = git(c.tree, "rev-parse", "HEAD");
    git(c.tree, "checkout", "-q", "--detach");
    git(c.tree, "commit", "-q", "--allow-empty", "-m", "own");
    const own = git(c.tree, "rev-parse", "HEAD");
    git(c.tree, "checkout", "-q", "--detach", was);
    return own;
  };
  test("keeps the copy, also when only the branch that goes with it has the commit", () => {
    const c = setup();
    const own = madeAndLeft(c);
    expect(ask(c)).toBe(`its commit ${own.slice(0, 12)} is nowhere else`);
    git(c.repo, "branch", "-q", "-f", c.branch, own);
    expect(ask(c)).toBe(`its commit ${own.slice(0, 12)} is nowhere else`);
  });
  test("does not when the run made it, or another branch has it", () => {
    const c = setup();
    const own = madeAndLeft(c);
    noteOwnCommits(c.record, "run-1", [own]);
    expect(ask(c)).toBeNull();
    git(c.repo, "branch", "-q", "elsewhere", madeAndLeft(c));
    expect(ask(c)).toBeNull();
  });
});

describe("a run's own copy stays", () => {
  for (const [what, machine] of [["a machine that is not listed", "f68a7744aaaaaaaa"], ["a machine that cannot say which it is", null]] as const) {
    test(what, () => { const c = setup(); expectStays(c, "a run removes no copy on this machine", () => remove(c, "run-1", machine)); });
  }
  test("a machine whose record cannot be read", () => {
    const c = setup();
    expectStays(c, /ENOENT/, () => removeOwnCopy(c.record, "run-1", { machine: () => fs.readFileSync(path.join(root, "none"), "utf-8"), nothingOpen: () => {} }));
  });
  test("a machine somebody has reserved since", () => {
    const c = setup();
    const as = (reservedFor: () => string | null) => () => removeOwnCopy(c.record, "run-1", { machine: () => LINUX_B, reservedFor, nothingOpen: () => {} });
    expectStays(c, "this machine is reserved: records, until lifted", as(() => "records, until lifted"));
    let asked = 0;
    expectStays(c, "this machine is reserved: records", as(() => (++asked === 2 ? "records" : null)));
    expect(asked).toBe(2);
    expectStays(c, "no answer", as(() => { throw new Error("no answer"); }));
  });
  test.skipIf(process.getuid?.() === 0)("a folder that cannot be listed", () => {
    const c = setup();
    c.write("dist/shut/a.js");
    fs.chmodSync(path.join(c.tree, "dist/shut"), 0o000);
    try { expect(remove(c).removed).toBe(false); } finally { fs.chmodSync(path.join(c.tree, "dist/shut"), 0o755); }
    expect(fs.existsSync(path.join(c.tree, "a.txt"))).toBe(true);
  });
  test("another run's marker", () => { const c = setup(); expectStays(c, "another run made it", () => remove(c, "run-2")); });
  test("no marker, as a copy from before has none", () => {
    const c = setup();
    expect(removeOwnCopy(`${c.record}.none`, "run-1", { machine: () => LINUX_B, reservedFor: () => null, nothingOpen: () => {} })).toEqual({ removed: false, why: "no run left a marker for it" });
    expect(fs.existsSync(c.tree)).toBe(true);
  });
  test("a marker that cannot be read", () => { const c = setup(); fs.writeFileSync(c.record, "{ half"); expectStays(c, /JSON|parse/i); });
  test("another checkout at the same path", () => {
    const c = setup();
    fs.renameSync(c.tree, `${c.tree}-was`);
    fs.cpSync(`${c.tree}-was`, c.tree, { recursive: true });
    expectStays(c, "it is not the copy the marker names");
  });

  for (const [what, change, why] of [
    ["an edited file", (c: Copy) => c.write("a.txt", "edited"), "it holds files that are not committed"],
    ["an untracked file", (c: Copy) => c.write("note.txt"), "it holds files that are not committed"],
    ["an edit git is told to ignore", (c: Copy) => { git(c.tree, "update-index", "--assume-unchanged", "a.txt"); c.write("a.txt", "edited"); }, "git is told to ignore changes to some of its files"],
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
    ["an env file in a build folder", (c: Copy) => c.write("dist/server/.env", "KEY=1"), "it holds 1 ignored file not known to be rebuildable, the first is dist/server/.env"],
  ] as Array<[string, (c: Copy) => void, string]>) {
    test(what, () => { const c = setup(); change(c); expectStays(c, why); });
  }

  test("a commit that is nowhere else, now or before", () => {
    const c = setup();
    git(c.tree, "commit", "-q", "--allow-empty", "-m", "own");
    const own = git(c.tree, "rev-parse", "HEAD");
    expectStays(c, `its commit ${own.slice(0, 12)} is nowhere else`);
    // Moved off it again, only git's own record of the copy still names it.
    git(c.tree, "reset", "-q", "--hard", "main");
    expectStays(c, `its commit ${own.slice(0, 12)} is nowhere else`);
  });
  test("a commit only this machine's bookmark of GitHub has", () => {
    const c = setup();
    git(c.repo, "push", "-q", "-f", "origin", `${git(c.repo, "commit-tree", "main^{tree}", "-m", "other")}:refs/heads/main`);
    git(c.repo, "update-ref", "refs/remotes/origin/main", "main");
    expectStays(c, /is nowhere else$/);
  });
  test("GitHub does not answer", () => { const c = setup(); process.env.GIT_SSH_COMMAND = "false"; expectStays(c, /^git failed/); });
  test("an origin that is not GitHub", () => { const c = setup(); git(c.repo, "remote", "set-url", "origin", c.bare); expectStays(c, "its origin is not GitHub"); });
  test("a rewritten commit the run did not write down", () => {
    const c = setup("change");
    git(c.tree, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
    expectStays(c, /is nowhere else$/);
  });
  test("a commit another run wrote down", () => {
    const c = setup("change");
    git(c.tree, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
    noteOwnCommits(c.record, "run-2", [git(c.tree, "rev-parse", "HEAD")]);
    expectStays(c, /is nowhere else$/);
  });
  test("the run's branch moves while it is judged", () => {
    const c = setup("change");
    expect(remove(c, "run-1", LINUX_B, () => { git(c.repo, "reset", "-q", "--hard", "main"); })).toEqual({ removed: false, why: "its commit changed meanwhile" });
  });
  test("the change is no longer on the run's branch", () => {
    const c = setup("change");
    git(c.repo, "reset", "-q", "--hard", "main");
    expectStays(c, /is nowhere else$/);
  });

  test("the name for its last commit points elsewhere", () => {
    const c = setup();
    const ref = `${KEPT_COPY_REF_PREFIX}run-1-local-main-x-${git(c.tree, "rev-parse", "HEAD").slice(0, 12)}`;
    git(c.repo, "update-ref", ref, "run-branch");
    expectStays(c, `the name that would keep its commit points elsewhere (${ref})`);
    expect(refs(c)).toContain(`${ref} ${git(c.repo, "rev-parse", "run-branch")}`);
  });
  test("the name for its last commit cannot be set", () => {
    const c = setup();
    git(c.repo, "update-ref", KEPT_COPY_REF_PREFIX.replace(/\/$/, ""), "main");
    expectStays(c, /^its commit could not be given a name/);
  });

  test("a rebase under way, a lock, a session", () => {
    const c = setup();
    git(c.repo, "worktree", "lock", c.tree);
    expectStays(c, "git has work open there (locked)");
    git(c.repo, "worktree", "unlock", c.tree);
    fs.mkdirSync(path.join(c.repo, ".git/worktrees", c.name, "rebase-merge"));
    expectStays(c, "git has work open there (rebase-merge)");
    fs.rmdirSync(path.join(c.repo, ".git/worktrees", c.name, "rebase-merge"));
    fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":["s"]}');
    expectStays(c, "a session worked in it");
  });
  // git itself would refuse for the first, and say nothing about the others.
  for (const [what, change, why] of [
    ["an untracked file", (c: Copy) => c.write("late.txt"), "it holds files that are not committed"],
    ["an ignored file", (c: Copy) => c.write(".env.local", "KEY=1"), "it holds 1 ignored file not known to be rebuildable, the first is .env.local"],
    ["a commit, made and left again", (c: Copy) => { git(c.tree, "commit", "-q", "--allow-empty", "-m", "own"); git(c.tree, "reset", "-q", "--hard", "HEAD~1"); }, "its commit changed meanwhile"],
    ["more in its setup log", (c: Copy) => fs.appendFileSync(path.join(c.tree, ".codecast/logs/setup-1.log"), " more"), "its setup log changed meanwhile"],
    ["another commit in its marker", (c: Copy) => noteOwnCommits(c.record, "run-1", ["a".repeat(40)]), "its marker changed meanwhile"],
    ["a session's start", (c: Copy) => fs.writeFileSync(path.join(c.cast, "state.json"), '{"sessions":["s"]}'), "a session worked in it"],
  ] as Array<[string, (c: Copy) => void, string]>) {
    test(`${what} while it is judged`, () => {
      const c = setup();
      expect(remove(c, "run-1", LINUX_B, () => change(c))).toEqual({ removed: false, why });
      expect(fs.existsSync(path.join(c.tree, "a.txt"))).toBe(true);
    });
  }

  test("a hold on this very copy, on what it lies in or on something in it", () => {
    const c = setup();
    for (const held of [c.tree, path.dirname(c.tree), path.join(c.tree, "dist")]) {
      for (const entry of [held, { path: held, reason: "mine" }]) {
        c.holds(JSON.stringify({ hold: { host: "records", paths: [entry] } }));
        expectStays(c, "the machine's hold list names it");
      }
    }
  });
  test("a hold list that cannot be read, or says something unknown", () => {
    const c = setup();
    for (const text of ['{"hold":{"host":true,"until":"x"}}', '{"hold":{"host":true,"paths":"/a"}}', '{"hold":{"host":true,"paths":[{"path":"/a","by":"x"}]}}', '{"hold":{"host":true,"paths":[1]}}', '{"other":1}', "[]"]) {
      c.holds(text);
      expectStays(c, "the machine's hold list cannot be read");
    }
    c.holds("{ half");
    expectStays(c, /JSON|parse/i);
  });
  test("a hold list that is missing, or holds no machine, is not the one cast refused by", () => {
    const c = setup();
    for (const text of ['{"hold":{"host":false}}', '{"hold":{"host":" "}}', "{}"]) {
      c.holds(text);
      expectStays(c, "the machine's hold list does not hold the machine");
    }
    fs.rmSync(path.join(root, "home/.codecast/host-trees.json"));
    expectStays(c, /ENOENT/);
  });
  test("a hold through a link, on something that is not there yet", () => {
    const c = setup();
    fs.symlinkSync(c.tree, path.join(root, "link"));
    c.holds(JSON.stringify({ hold: { host: true, paths: [path.join(root, "link/later/notes")] } }));
    expectStays(c, "the machine's hold list names it");
  });
  test("the hold list is read where cast has its folder", () => {
    const c = setup();
    const other = path.join(root, "cast-dir");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "host-trees.json"), JSON.stringify({ hold: { host: true, paths: [c.tree] } }));
    process.env.CODECAST_DIR = other;
    expectStays(c, "the machine's hold list names it");
  });
  test("something opened while its files were read again", () => {
    const c = setup();
    let looks = 0;
    expectStays(c, "a process has it open", () => remove(c, "run-1", LINUX_B, () => { if (++looks === 2) throw new Error("a process has it open"); }));
    expect(looks).toBe(2);
  });
  test("a hold on the whole machine, or on another folder, is not on the copy", () => {
    const c = setup();
    c.holds(JSON.stringify({ archive: { on: false, idle_days: 7 }, hold: { host: "records", paths: [`${c.tree}-other`, "~/elsewhere"] } }));
    expect(remove(c)).toMatchObject({ removed: true });
  });

  test.skipIf(process.getuid?.() === 0)("a removal git cannot finish is told as that, and never as a copy that stays", () => {
    const c = setup();
    const stuck = path.join(c.tree, "node_modules/p");
    const head = git(c.tree, "rev-parse", "HEAD");
    fs.chmodSync(stuck, 0o555);
    try {
      const r = remove(c);
      expect(r).toMatchObject({ removed: false, partly: true });
      expect((r as { why: string }).why).toStartWith(`The removal of the run's own copy ${c.tree} at ${head} began and did not finish: `);
      expect(kept(c)).toEqual([head]);
      expect(fs.existsSync(c.record)).toBe(true);
    } finally { fs.chmodSync(stuck, 0o755); }
  });
});

describe.skipIf(process.platform !== "linux")("a process keeps the copy", () => {
  // Which services a machine runs differs, so all that cannot be read are passed over here, except in the last test.
  const act = (c: Copy, passOver = (_: { name: string }) => true) => removeOwnCopy(c.record, "run-1", { machine: () => LINUX_B, reservedFor: () => null, passOver });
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
      try { expectStays(c, "a process has it open", () => act(c)); } finally { p.kill(); await ended; }
      expect(act(c)).toMatchObject({ removed: true });
    }, 30_000);
  }

  test("a process that ended and waits for its parent does not", async () => {
    const c = setup();
    const ended = path.join(root, "own-copy-ended");
    fs.symlinkSync(fs.realpathSync(Bun.which("sleep")!), ended);
    const p = spawn("bash", ["-c", '"$1" 0 & echo $!; exec sleep 60 > /dev/null', "bash", ended], { cwd: "/", stdio: ["ignore", "pipe", "ignore"] });
    const pid = await new Promise<string>((done) => p.stdout!.once("data", (d) => done(String(d).trim())));
    try {
      await pollUntil(() => / Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf-8")), "the process to end");
      const asked: string[] = [];
      expect(act(c, ({ name }) => { asked.push(name); return true; })).toMatchObject({ removed: true });
      expect(asked).not.toContain("own-copy-ended");
      expect(fs.existsSync(`/proc/${pid}`)).toBe(true);
    } finally { p.kill(); }
  }, 30_000);

  test("a process that cannot be read and is not on the list", () => {
    const c = setup();
    let hidden = false;
    try { fs.readlinkSync("/proc/1/cwd"); } catch { hidden = true; }
    const asked: string[] = [];
    const none = () => act(c, ({ name }) => { asked.push(name); return false; });
    // Everything is this user's to read in a bare container and for root; then there is nothing to keep it for.
    if (hidden) expectStays(c, /^process \d+ \(.+\) cannot be read and is not on the list of system services$/, none);
    else expect(none()).toMatchObject({ removed: true });
    expect(asked.length > 0).toBe(hidden);
  });
});

describe("a process whose open files are hidden", () => {
  const may = (p: { name: string; parent?: string; uid?: number | null; cgroup?: string | null }) =>
    mayPassOver({ parent: "1", uid: 0, cgroup: "0::/system.slice/x.service\n", ...p }, 1000, new Set(["cron", "systemd"]), new Set(["sshd"]));
  test("a listed service in its place is passed over, and so is a kernel thread", () => {
    expect(may({ name: "cron" })).toBe(true);
    expect(may({ name: "systemd", cgroup: "0::/init.scope\n" })).toBe(true);
    expect(may({ name: "systemd", uid: 1000, cgroup: "0::/user.slice/user-1000.slice/user@1000.service/init.scope\n" })).toBe(true);
    expect(may({ name: "cron", cgroup: "0::/system.slice/system-postgresql.slice/postgresql@16-main.service\n" })).toBe(true);
    expect(may({ name: "kworker/0:1", parent: "2", cgroup: "0::/\n" })).toBe(true);
  });
  test("a foreign name keeps the copy, wherever it runs", () => {
    for (const name of ["git", "cat", "kthreadd", "cron "]) expect(may({ name })).toBe(false);
  });
  test("a listed name in the wrong place keeps the copy", () => {
    for (const cgroup of ["0::/user.slice/user-1000.slice/session-4.scope\n", "0::/user.slice/user-1001.slice/user@1001.service/x\n", "0::/docker/ab\n", "0::/system.slicex/a.service\n", "0::/system.slice/docker-ab.scope\n", "0::/system.slice/docker-ab.scope/a.service\n", "0::/system.slice/codecast-daemon.service\n", "0::/\n", "", null]) expect(may({ name: "cron", cgroup })).toBe(false);
  });
  test("root's sshd of an SSH login is passed over, and only as root, by that name, in a session of this user", () => {
    const session = "0::/user.slice/user-1000.slice/session-6157.scope\n";
    for (const name of ["sshd", "sshd-session"]) expect(may({ name, uid: 0, cgroup: session })).toBe(true);
    for (const uid of [1001, null]) expect(may({ name: "sshd", uid, cgroup: session })).toBe(false);
    for (const name of ["git", "bash", "cron", "sshd-x"]) expect(may({ name, uid: 0, cgroup: session })).toBe(false);
    for (const cgroup of ["0::/user.slice/user-1001.slice/session-1.scope\n", "0::/user.slice/user-1000.slice/session-1.scope/x\n", "0::/docker/ab\n", null]) expect(may({ name: "sshd-session", uid: 0, cgroup })).toBe(false);
  });
  // The list itself, against what Linux B hid from its user on Dec 28 with two people logged in (jx77maa's reading).
  test("on Linux B nothing that runs by itself keeps the copy", () => {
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
  test("this user's own sshd goes by name; another user's does not", () => {
    const cgroup = "0::/user.slice/user-1000.slice/session-4.scope\n";
    expect(may({ name: "sshd", uid: 1000, cgroup })).toBe(true);
    expect(may({ name: "sshd", uid: 1001, cgroup })).toBe(false);
    expect(may({ name: "sshd", uid: null, cgroup })).toBe(false);
  });
});
