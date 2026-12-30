// The host disk sweep on trees that hold leftover work: what it records, what it checks before a tree goes, what always
// stays, and that the never-touch list wins over every release. Real git and real files throughout.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { sweepHostDisk } from "./hostDiskSweep.js";
import { ownReservationIs } from "./test-helpers/ownReservation.js";

setDefaultTimeout(60_000);

const DAY = 86_400_000;
let home: string;
let work: string;
let repo: string;
let saved: Record<string, string | undefined>;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (root: string, rel: string, body: string | Buffer, mode?: number) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
  if (mode !== undefined) fs.chmodSync(path.join(root, rel), mode);
};
const policy = (p: unknown) => write(process.env.CODECAST_DIR!, "host-trees.json", typeof p === "string" ? p : JSON.stringify(p));
const ON = { archive: { on: true, idle_days: 3 } };
const kept = () => git(repo, "for-each-ref", "--format=%(refname)", "refs/codecast/kept/").split("\n").filter(Boolean);
const storeRoot = () => path.join(process.env.CODECAST_DIR!, "kept-trees");

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sweep-archive-")));
  saved = { CODECAST_DIR: process.env.CODECAST_DIR, HOME: process.env.HOME, LOCK: process.env.CODECAST_TRASH_SWEEP_LOCK_DIR };
  process.env.CODECAST_DIR = path.join(home, "state");
  process.env.HOME = home;
  process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = home;
  fs.mkdirSync(process.env.CODECAST_DIR);
  ownReservationIs(null);
  work = path.join(home, "work");
  repo = path.join(work, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  write(repo, "a.txt", "a\n");
  write(repo, "gone.txt", "to be deleted\n");
  write(repo, "both.txt", "base\n");
  write(repo, "src/run.sh", "#!/bin/sh\n", 0o755);
  write(repo, ".gitignore", "node_modules/\n.env*\n*.db\nnotes/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const origin = path.join(home, "origin.git");
  execFileSync("git", ["clone", "-q", "--bare", repo, origin]);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin");
});
afterEach(() => {
  for (const [k, v] of [["CODECAST_DIR", saved.CODECAST_DIR], ["HOME", saved.HOME], ["CODECAST_TRASH_SWEEP_LOCK_DIR", saved.LOCK]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  // A released tree's trash is deleted in the background, and an entry that goes meanwhile ends rmSync early without a word.
  for (let n = 0; n < 20 && fs.existsSync(home); n++) fs.rmSync(home, { recursive: true, force: true });
});

/** Make everything in a tree, and git's record of it, `days` old; its reflog file keeps today's date, as after a gc. */
function age(tree: string, days = 10) {
  const at = new Date(Date.now() - days * DAY);
  const gitDir = git(tree, "rev-parse", "--absolute-git-dir");
  for (const root of [tree, gitDir]) execFileSync("find", [root, "-exec", "touch", "-h", "-d", at.toISOString(), "{}", "+"]);
  const log = path.join(gitDir, "logs", "HEAD");
  fs.writeFileSync(log, fs.readFileSync(log, "utf-8").replace(/> \d+ /g, `> ${Math.floor(at.getTime() / 1000)} `));
}
function makeTree(name: string) {
  const tree = path.join(repo, ".codecast", "worktrees", name);
  git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, tree);
  return tree;
}
/** A tree with every kind of leftover the brief names. */
function fullTree(name = "old") {
  const tree = makeTree(name);
  write(tree, "lost.txt", "a commit only the reflog has\n");
  git(tree, "add", "-A");
  git(tree, "commit", "-qm", "amended away");
  const lost = git(tree, "rev-parse", "HEAD");
  git(tree, "reset", "-q", "--hard", "HEAD~1");
  write(tree, "b.txt", "committed here\n");
  git(tree, "add", "-A");
  git(tree, "commit", "-qm", "local work");
  write(tree, "both.txt", "staged version\n");
  git(tree, "add", "both.txt");
  write(tree, "both.txt", "working version\n");
  write(tree, "a.txt", "edited\r\n");
  fs.rmSync(path.join(tree, "gone.txt"));
  write(tree, "new file ü.bin", Buffer.from([0, 1, 2, 255, 10, 13]));
  write(tree, "tool.sh", "#!/bin/sh\necho hi\n", 0o755);
  fs.symlinkSync("a.txt", path.join(tree, "link"));
  write(tree, ".env", "API_KEY=super-private-value\n", 0o640);
  write(tree, "notes/plan.md", "ignored, and mine\n");
  write(tree, "creds.pem", "not ignored, but named like a key\n");
  write(tree, "config.ts", `export const t = "${"ghp_" + "aB3dE5gH7jK9mN1pQ3sT5vW7xY9zA2cD4fG6"}";\n`);
  write(tree, "node_modules/dep/index.js", "rebuildable\n");
  age(tree);
  return { tree, lost };
}
/** Every file under `root` but its .git and node_modules, with its bytes and executable bit. */
function contents(root: string) {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (r === ".git" || e.name === "node_modules") continue;
      const abs = path.join(root, r);
      if (e.isDirectory()) walk(r);
      else out[r] = e.isSymbolicLink() ? `-> ${fs.readlinkSync(abs)}` : `${fs.statSync(abs).mode & 0o100 ? "x" : "-"} ${fs.readFileSync(abs).toString("base64")}`;
    }
  };
  walk("");
  return out;
}
const sweep = (o: Partial<Parameters<typeof sweepHostDisk>[0]> = {}) =>
  sweepHostDisk({ workDir: work, inUsePaths: [], processCwds: async () => [], processArgs: async () => [], log: () => {}, ...o });
const reasonOf = (r: Awaited<ReturnType<typeof sweep>>, tree: string) => r.kept.find((k) => k.path === tree)?.reason;

describe("a tree nobody used for days", () => {
  test("goes once all it holds is recorded, and one command brings all of it back", async () => {
    const { tree, lost } = fullTree();
    const before = contents(tree);
    const status = git(tree, "status", "--porcelain");
    const staged = git(tree, "show", ":both.txt");
    const head = git(tree, "rev-parse", "HEAD");
    age(tree); // git status above wrote the index
    policy(ON);

    const r = await sweep();
    expect(reasonOf(r, tree)).toBeUndefined();
    expect(r.released).toContain(tree);
    expect(fs.existsSync(tree)).toBe(false);
    expect(kept()).toHaveLength(1);
    // The commit only the reflog had survives the tree's own reflog.
    git(repo, "merge-base", "--is-ancestor", lost, kept()[0]);

    // Even with the branch gone, and everything unreachable collected.
    git(repo, "worktree", "prune");
    git(repo, "branch", "-D", "codecast/old");
    git(repo, "gc", "-q", "--prune=now");
    const { restoreArchived } = await import("./worktreeArchive.js");
    const back = await restoreArchived(repo, "old");
    expect(back.path).toBe(tree);
    expect(contents(tree)).toEqual(before);
    expect(git(tree, "status", "--porcelain")).toBe(status);
    expect(git(tree, "show", ":both.txt")).toBe(staged);
    expect([git(tree, "rev-parse", "HEAD"), git(tree, "symbolic-ref", "--short", "HEAD")]).toEqual([head, "codecast/old"]);
    expect(fs.statSync(path.join(tree, ".env")).mode & 0o777).toBe(0o640);
  });

  test("no ignored file and nothing that looks like a secret reaches git; those are kept outside it, readable by the owner alone", async () => {
    const { tree } = fullTree();
    policy(ON);
    expect((await sweep()).released).toContain(tree);
    const ref = kept()[0];
    const names = git(repo, "log", "-m", "--format=", "--name-only", ref, "--not", "--remotes").split("\n");
    for (const secret of [".env", "creds.pem", "config.ts", "notes/plan.md"]) expect(names).not.toContain(secret);
    // Not under any object at all, reachable or not.
    const objects = execFileSync("git", ["-C", repo, "cat-file", "--batch-all-objects", "--batch"], { maxBuffer: 1 << 28 }).toString("latin1");
    for (const s of ["super-private-value", "ghp_", "ignored, and mine", "named like a key"]) expect(objects).not.toContain(s);
    let files = 0;
    const walk = (p: string) => {
      expect(fs.statSync(p).mode & 0o077).toBe(0);
      if (fs.statSync(p).isDirectory()) for (const n of fs.readdirSync(p)) walk(path.join(p, n)); else files++;
    };
    walk(storeRoot());
    expect(files).toBeGreaterThanOrEqual(5);
  });

  test("a record's name an earlier one has is left to it, and the tree stays", async () => {
    policy(ON);
    const { tree } = fullTree();
    const held = git(repo, "rev-parse", "HEAD");
    const refs = Array.from({ length: 120 }, (_, s) => `refs/codecast/kept/old/${new Date(Date.now() + s * 1000).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`);
    for (const ref of refs) git(repo, "update-ref", ref, held);
    await sweep();
    expect(kept().sort()).toEqual(refs.sort());
    expect(fs.existsSync(tree)).toBe(true);
    expect(fs.readdirSync(storeRoot())).toEqual([]);
  });

  test("a plain push of the repository, tags and all branches, carries no record", async () => {
    fullTree();
    policy(ON);
    await sweep();
    git(repo, "push", "-q", "--all", "origin");
    git(repo, "push", "-q", "--tags", "origin");
    expect(kept()).toHaveLength(1);
    expect(git(repo, "ls-remote", "origin")).not.toContain("refs/codecast");
  });
});

describe("the other kinds of tree the sweep kept", () => {
  test("a finished run's tree on the change frozen for it goes, its branch untouched", async () => {
    const tree = makeTree("change-ct-1");
    write(tree, "c.txt", "the frozen change\n");
    git(tree, "add", "-A");
    git(tree, "commit", "-qm", "frozen");
    const tip = git(tree, "rev-parse", "HEAD");
    age(tree);
    const { lineRunsRoot } = await import("./workflow/runDirs.js");
    const dir = path.join(lineRunsRoot(repo), "change-ct-1");
    write(dir, "change.json", JSON.stringify({ source: "session", tip, base: git(repo, "rev-parse", "main"), branch: "codecast/change-ct-1", paths: ["c.txt"] }));
    policy(ON);
    expect(reasonOf(await sweep({ runTreesInUse: async () => new Set(["change-ct-1"]) }), tree)).toMatch(/live run/);
    expect((await sweep({ runTreesInUse: async () => null })).released).toEqual([]);
    expect((await sweep({ runTreesInUse: async () => new Set() })).released).toEqual([tree]);
    expect(git(repo, "rev-parse", "codecast/change-ct-1")).toBe(tip);
  });

  test("a seeded tree goes without the laptop's snapshot, whose .env must not live on under the record", async () => {
    const { runSide } = await import("./cloud/syncSide.js");
    const laptop = path.join(home, "laptop");
    execFileSync("git", ["clone", "-q", path.join(home, "origin.git"), laptop]);
    write(laptop, ".env", "LAPTOP_KEY=from-the-laptop\n");
    write(laptop, "draft.txt", "laptop draft\n");
    const snap = await runSide<{ sha: string }>({ op: "snapshot", cwd: laptop, commit: true });
    git(repo, "fetch", "-q", laptop, `${snap.sha}:refs/codecast/cloud/seeded`);
    const base = git(repo, "rev-parse", "main");
    const tree = path.join(repo, ".codecast", "worktrees", "seeded");
    git(repo, "worktree", "add", "-q", "-b", "codecast/seeded", tree, "refs/codecast/cloud/seeded");
    git(tree, "reset", "-q", "--mixed", base);
    write(tree, "host.txt", "made on the host\n");
    const old = new Date(Date.now() - 10 * DAY).toISOString();
    write(repo, ".codecast/workspaces/seeded/state.json", JSON.stringify({ name: "seeded", path: tree, branch: "codecast/seeded", resourceIndex: 1, state: "ready", ports: {}, env: {}, updatedAt: old, startPoint: "refs/codecast/cloud/seeded", seedBase: base, manifest: { ports: {}, env: {}, setup: { install: [], generate: [], migrate: [], copy: [] }, teardown: { run: [] } } }));
    const before = contents(tree);
    age(tree);
    policy(ON);
    const r = await sweep();
    expect(reasonOf(r, tree)).toBeUndefined();
    expect(r.released).toContain(tree);
    const under = git(repo, "log", "-m", "--format=%H", "--name-only", kept()[0]);
    expect(under).not.toContain(".env");
    expect(under).not.toContain(snap.sha);
    const { restoreArchived } = await import("./worktreeArchive.js");
    await restoreArchived(repo, "seeded");
    expect(contents(tree)).toEqual(before);
  });
});

describe("a tree whose repository has teardown commands", () => {
  const withTeardown = (...run: string[]) => {
    const { tree } = fullTree();
    write(tree, "data/local.txt", "tracked by nobody\n");
    fs.mkdirSync(path.join(tree, "data", "empty"));
    write(repo, ".codecast/workspaces/old/state.json", JSON.stringify({ name: "old", path: tree, branch: "codecast/old", resourceIndex: 1, state: "ready", ports: {}, env: {}, updatedAt: new Date(Date.now() - 10 * DAY).toISOString(), manifest: { ports: {}, env: {}, setup: { install: [], generate: [], migrate: [], copy: [] }, teardown: { run } } }));
    age(tree);
    policy(ON);
    return tree;
  };
  /** The tree's own files, without the log codecast writes of the teardown it ran. */
  const own = (tree: string) => Object.fromEntries(Object.entries(contents(tree)).filter(([p]) => !p.startsWith(".codecast/logs/")));
  const TEARDOWN = ["rm -rf data .env both.txt src link"];
  /** Sweep with the release's last step failing, after the teardown ran. */
  const failing = async (tree: string, meanwhile = () => {}) => {
    const real = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (!String(to).includes("_released-")) return real(from, to);
      meanwhile();
      throw new Error("the last step failed");
    });
    try { return reasonOf(await sweep(), tree); } finally { rename.mockRestore(); }
  };
  const trashOf = (tree: string) => path.join(path.dirname(tree), fs.readdirSync(path.dirname(tree)).find((n) => n.startsWith("_trash-"))!);

  for (const run of [["true"], TEARDOWN]) test(`goes, with what the teardown took out in its record: ${run[0]}`, async () => {
    const tree = withTeardown(...run);
    const before = contents(tree);
    const r = await sweep();
    expect(reasonOf(r, tree)).toBeUndefined();
    expect(r.released).toContain(tree);
    const { restoreArchived } = await import("./worktreeArchive.js");
    await restoreArchived(repo, "old");
    expect(contents(tree)).toEqual(before);
  });
  test("gets back what the teardown took out when the release fails after it", async () => {
    const tree = withTeardown(...TEARDOWN);
    const before = contents(tree);
    const mode = fs.statSync(path.join(tree, ".env")).mode;
    expect(await failing(tree)).toMatch(/the last step failed/);
    expect(own(tree)).toEqual(before);
    expect(fs.statSync(path.join(tree, ".env")).mode).toBe(mode);
    expect(fs.statSync(path.join(tree, "data", "empty")).isDirectory()).toBe(true);
    expect(git(tree, "show", ":both.txt")).toBe("staged version");
    expect(kept()).toEqual([]);
    expect(fs.readdirSync(storeRoot())).toEqual([]);
  });
  test("gets it back though git moved in the tree too, and then its record stays", async () => {
    const tree = withTeardown("rm -rf data .env; git checkout -q -- a.txt");
    const before = contents(tree);
    expect(reasonOf(await sweep(), tree)).toMatch(/could not be put back whole.*record stays/);
    expect(own(tree)).toEqual({ ...before, "a.txt": own(tree)["a.txt"] });
    expect(fs.readFileSync(path.join(tree, "a.txt"), "utf-8")).toBe("a\n");
    expect(kept()).toHaveLength(1);
  });
  test("a file written anew where a recorded one stood is left alone, a link never followed out, and the record stays", async () => {
    const tree = withTeardown(...TEARDOWN);
    const outside = path.join(home, "outside");
    fs.mkdirSync(outside);
    expect(await failing(tree, () => {
      write(trashOf(tree), "both.txt", "somebody's newer words\n");
      fs.symlinkSync(outside, path.join(trashOf(tree), "data"));
    })).toMatch(/the last step failed.*record stays/);
    expect(fs.readFileSync(path.join(tree, "both.txt"), "utf-8")).toBe("somebody's newer words\n");
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readFileSync(path.join(tree, ".env"), "utf-8")).toContain("super-private-value");
    expect(kept()).toHaveLength(1);
  });
  test("another file the teardown's log stands beside is still a late change", async () => {
    const tree = withTeardown("mkdir -p .codecast/logs && echo mine > .codecast/logs/notes.txt");
    expect(reasonOf(await sweep(), tree)).toMatch(/changed while.*notes\.txt/);
    expect(fs.existsSync(path.join(tree, ".codecast/logs/notes.txt"))).toBe(true);
    expect(kept()).toEqual([]);
  });
});

describe("a worktree inside another", () => {
  const nest = () => {
    const outer = fullTree("outer").tree;
    const inner = path.join(outer, ".codecast", "worktrees", "change-ct-9");
    git(outer, "worktree", "add", "-q", "-b", "codecast/change-ct-9", inner);
    write(inner, "inner.txt", "the run's\n");
    age(inner);
    age(outer);
    return { outer, inner };
  };
  /** The background delete of the inner tree's trash, done. */
  const emptied = async (outer: string) => {
    const { pollUntil } = await import("./test-helpers/pollUntil.js");
    await pollUntil(() => fs.readdirSync(path.join(outer, ".codecast", "worktrees")).length === 0, "the inner tree's trash to go");
    age(outer);
  };

  test("goes first, the one around it after it, and both come back", async () => {
    const { outer, inner } = nest();
    const before = contents(inner);
    policy(ON);
    expect((await sweep()).released[0]).toBe(inner);
    // The outer one waits while the inner one's trash is still being deleted.
    if (fs.existsSync(outer)) {
      await emptied(outer);
      expect((await sweep()).released).toContain(outer);
    }
    const { restoreArchived } = await import("./worktreeArchive.js");
    const back = await restoreArchived(repo, "change-ct-9");
    expect(back.path).toBe(path.join(repo, ".codecast", "worktrees", "change-ct-9"));
    expect(contents(back.path)).toEqual(before);
    expect((await restoreArchived(repo, "outer")).path).toBe(outer);
  });

  test("keeps the one around it while it is used, held, or a run may work in it; with the step off neither is looked at", async () => {
    const { outer, inner } = nest();
    expect(reasonOf(await sweep(), inner)).toBeUndefined();
    policy(ON);
    for (const o of [{ processCwds: async () => [path.join(inner, "x")] }, { runTreesInUse: async () => new Set(["change-ct-9"]) }, { runTreesInUse: async () => null }]) {
      expect((await sweep(o)).released).toEqual([]);
    }
    policy({ ...ON, hold: { paths: [inner] } });
    expect((await sweep()).released).toEqual([]);
    expect([outer, inner].every((t) => fs.existsSync(t))).toBe(true);
    expect(kept()).toEqual([]);
  });
});

describe("bringing one back", () => {
  test("refuses a place that is taken, goes elsewhere on request, and leaves a branch that moved alone", async () => {
    const { tree } = fullTree();
    const before = contents(tree);
    policy(ON);
    await sweep();
    const { restoreArchived, listKept } = await import("./worktreeArchive.js");
    git(repo, "worktree", "prune");
    git(repo, "branch", "-f", "codecast/old", "main");
    fs.mkdirSync(tree);
    await expect(restoreArchived(repo, "old")).rejects.toThrow(/exists already/);
    const to = path.join(home, "elsewhere");
    const back = await restoreArchived(repo, (await listKept(repo))[0].manifest.id, to);
    expect(back.notes.join(" ")).toMatch(/has moved since/);
    expect(contents(to)).toEqual(before);
    expect(git(repo, "rev-parse", "codecast/old")).toBe(git(repo, "rev-parse", "main"));
  });

  test("a kept file altered since is said, never handed back as the original", async () => {
    fullTree();
    policy(ON);
    await sweep();
    const { restoreArchived, listKept } = await import("./worktreeArchive.js");
    const env = path.join(storeRoot(), (await listKept(repo))[0].manifest.id, "files", ".env");
    fs.writeFileSync(env, "tampered\n");
    await expect(restoreArchived(repo, "old")).rejects.toThrow(/reads back differently/);
  });
});

test("a tree goes though its git directory holds a socket or pipe, as git's file watcher leaves there", async () => {
  const { tree } = fullTree();
  execFileSync("mkfifo", [path.join(git(tree, "rev-parse", "--absolute-git-dir"), "fsmonitor--daemon.ipc")]);
  age(tree);
  policy(ON);
  const r = await sweep();
  expect(reasonOf(r, tree)).toBeUndefined();
  expect(r.released).toContain(tree);
});

describe("a record whose old place git still lists, its folder gone (the daemon died in the middle)", () => {
  const cutShort = async () => {
    const { tree } = fullTree();
    const before = contents(tree);
    const gitDir = git(tree, "rev-parse", "--absolute-git-dir");
    age(tree);
    const copy = path.join(home, "git-dir");
    fs.cpSync(gitDir, copy, { recursive: true });
    policy(ON);
    expect((await sweep()).released).toContain(tree);
    fs.cpSync(copy, gitDir, { recursive: true });
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${tree}\n`);
    return { tree, before };
  };
  for (const elsewhere of [false, true]) test(`comes back on its branch${elsewhere ? ", in another place too" : ""}`, async () => {
    const { tree, before } = await cutShort();
    const { restoreArchived } = await import("./worktreeArchive.js");
    const at = elsewhere ? path.join(home, "again") : tree;
    const { notes } = await restoreArchived(repo, "old", elsewhere ? at : undefined);
    expect(contents(at)).toEqual(before);
    expect(git(at, "symbolic-ref", "--short", "HEAD")).toBe("codecast/old");
    expect(notes.join("\n")).not.toContain("no branch");
  });
  test("a branch a standing worktree has checked out is left to it", async () => {
    const { tree } = await cutShort();
    git(repo, "worktree", "prune");
    git(repo, "worktree", "add", "-q", path.join(home, "holder"), "codecast/old");
    const { restoreArchived } = await import("./worktreeArchive.js");
    expect((await restoreArchived(repo, "old")).notes.join("\n")).toMatch(/checked out elsewhere/);
    expect(git(tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  });
});

describe("a tree stays, whole and with no record left behind", () => {
  const stays = async (tree: string, reason: RegExp, o: Parameters<typeof sweep>[0] = {}) => {
    const before = contents(tree);
    const r = await sweep(o);
    expect(reasonOf(r, tree)).toMatch(reason);
    expect(contents(tree)).toEqual(before);
    expect(kept()).toEqual([]);
    expect(fs.existsSync(storeRoot()) ? fs.readdirSync(storeRoot()) : []).toEqual([]);
  };

  test("while the step is off, which it is until a host turns it on", async () => {
    await stays(fullTree().tree, /uncommitted changes/);
  });
  test("used within the days asked for", async () => {
    const { tree } = fullTree();
    age(tree, 2);
    policy(ON);
    await stays(tree, /used .* ago/);
  });
  test("moved to another commit lately, though every file is old", async () => {
    const { tree } = fullTree();
    const log = path.join(git(tree, "rev-parse", "--absolute-git-dir"), "logs", "HEAD");
    const entry = git(tree, "rev-parse", "HEAD");
    fs.appendFileSync(log, `${entry} ${entry} t <t@t> ${Math.floor(Date.now() / 1000)} +0000\tcheckout: moving\n`);
    policy(ON);
    await stays(tree, /used 0 h ago/);
  });
  test("a file edited lately in a tree otherwise old", async () => {
    const { tree } = fullTree();
    write(tree, "notes/plan.md", "edited today\n");
    policy(ON);
    await stays(tree, /used .* ago/);
  });
  test("a rebase or merge half done", async () => {
    const { tree } = fullTree();
    fs.writeFileSync(path.join(git(tree, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"), `${git(tree, "rev-parse", "HEAD")}\n`);
    age(tree);
    policy(ON);
    await stays(tree, /half done/);
  });
  test("a repository nested inside it", async () => {
    const { tree } = fullTree();
    fs.mkdirSync(path.join(tree, "inner"));
    git(path.join(tree, "inner"), "init", "-q");
    age(tree);
    policy(ON);
    await stays(tree, /repository of its own/);
  });
  test("a file that cannot be read", async () => {
    if (process.getuid?.() === 0) return;
    const { tree } = fullTree();
    age(tree);
    fs.chmodSync(path.join(tree, "notes"), 0o000);
    policy(ON);
    try {
      const r = await sweep();
      expect(reasonOf(r, tree)).toMatch(/could not/);
      expect(kept()).toEqual([]);
    } finally { fs.chmodSync(path.join(tree, "notes"), 0o755); }
  });
  test("a commit of its own that holds a secret, staged or committed", async () => {
    const { tree } = fullTree();
    write(tree, "deploy/id.key", "x\n");
    git(tree, "add", "-f", "deploy/id.key");
    age(tree);
    policy(ON);
    await stays(tree, /staged.*secret/);
    git(tree, "commit", "-qm", "oops");
    age(tree);
    await stays(tree, /commit.*secret/);
  });
  test("a staged file named like a secret, whatever it reads like", async () => {
    const { tree } = fullTree();
    write(tree, "config/secrets.yml", "db_password: hunter2-real\n");
    git(tree, "add", "config/secrets.yml");
    age(tree);
    policy(ON);
    await stays(tree, /secrets\.yml is staged/);
  });
  test("locked with no process named", async () => {
    const { tree } = fullTree();
    git(repo, "worktree", "lock", "--reason", "added with --lock", tree);
    age(tree);
    policy(ON);
    await stays(tree, /locked/);
  });
  test("a remote set to push every ref", async () => {
    const { tree } = fullTree();
    git(repo, "config", "remote.origin.mirror", "true");
    policy(ON);
    await stays(tree, /pushes every ref/);
  });
  test("a reason that no longer holds is never repeated: fewer days asked for, a lock lifted", async () => {
    const { tree } = fullTree();
    age(tree, 2.5);
    policy(ON);
    await stays(tree, /used .* ago/);
    git(repo, "worktree", "lock", "--reason", "mine", tree);
    policy({ archive: { on: true, idle_days: 1 } });
    await stays(tree, /locked: mine/);
    git(repo, "worktree", "unlock", tree);
    expect((await sweep()).released).toContain(tree);
  });
  for (const detached of [false, true]) test(`a release that fails after git forgot the tree puts all of it back${detached ? ", its detached commits too" : ""}`, async () => {
    if (process.getuid?.() === 0) return;
    const { tree, lost } = fullTree();
    if (detached) {
      git(tree, "checkout", "-q", "--detach");
      write(tree, "only-here.txt", "on no branch\n");
      git(tree, "add", "only-here.txt");
      git(tree, "commit", "-qm", "on no branch");
    }
    const seed = git(repo, "rev-parse", "main");
    git(repo, "update-ref", "refs/codecast/cloud/seeded", seed);
    const states = path.join(repo, ".codecast", "workspaces");
    write(repo, ".codecast/workspaces/old/state.json", JSON.stringify({ name: "old", path: tree, branch: "codecast/old", resourceIndex: 1, state: "ready", ports: {}, env: {}, updatedAt: new Date(Date.now() - 10 * DAY).toISOString(), startPoint: "refs/codecast/cloud/seeded", seedBase: git(tree, "rev-parse", "codecast/old"), manifest: { ports: {}, env: {}, setup: { install: [], generate: [], migrate: [], copy: [] }, teardown: { run: [] } } }));
    const gitDir = git(tree, "rev-parse", "--absolute-git-dir");
    const said = () => ["HEAD", "index", "logs/HEAD", "gitdir", "commondir"].map((f) => fs.readFileSync(path.join(gitDir, f)).toString("base64"));
    const status = git(tree, "status", "--porcelain");
    const head = git(tree, "rev-parse", "HEAD");
    age(tree);
    const before = said();
    policy(ON);
    // The workspace's record is dropped last, after git's own, the seed ref and the branch still at its seed; here that cannot happen.
    fs.chmodSync(states, 0o555);
    try { await stays(tree, /not archived: .*EACCES/); } finally { fs.chmodSync(states, 0o755); }
    expect(said()).toEqual(before);
    git(repo, "worktree", "prune");
    git(repo, "gc", "-q", "--prune=now");
    expect(git(tree, "status", "--porcelain")).toBe(status);
    expect(git(tree, "rev-parse", "HEAD")).toBe(head);
    expect(git(tree, "show", ":both.txt")).toBe("staged version");
    expect(git(tree, "cat-file", "-t", lost)).toBe("commit");
    expect(git(repo, "rev-parse", "refs/codecast/cloud/seeded")).toBe(seed);
    expect(JSON.parse(fs.readFileSync(path.join(states, "old", "state.json"), "utf-8")).state).toBe("ready");
  });
  test("one that cannot be put back keeps its record, which brings all of it back", async () => {
    const { tree, lost } = fullTree();
    const gitDir = git(tree, "rev-parse", "--absolute-git-dir");
    const before = contents(tree);
    write(repo, ".codecast/workspaces/old/state.json", JSON.stringify({ name: "old", path: tree, branch: "codecast/old", resourceIndex: 1, state: "ready", ports: {}, env: {}, updatedAt: new Date(Date.now() - 10 * DAY).toISOString(), manifest: { ports: {}, env: {}, setup: { install: [], generate: [], migrate: [], copy: [] }, teardown: { run: [] } } }));
    age(tree);
    policy(ON);
    const real = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === gitDir) throw new Error("no way back");
      if (String(to).includes("_released-")) throw new Error("the last step failed");
      return real(from, to);
    });
    try {
      expect(reasonOf(await sweep(), tree)).toMatch(/the last step failed.*record stays.*refs\/codecast\/kept\/old\//);
    } finally { rename.mockRestore(); }
    expect(fs.existsSync(tree)).toBe(false);
    expect(kept()).toHaveLength(1);
    const { restoreArchived } = await import("./worktreeArchive.js");
    const again = path.join(home, "again");
    await restoreArchived(repo, "old", again);
    expect(contents(again)).toEqual(before);
    expect(git(again, "show", ":both.txt")).toBe("staged version");
    expect(git(again, "cat-file", "-t", lost)).toBe("commit");
  });
  /** Sweep, with `act` run once while the moved tree is compared again. */
  const sweepWhile = async (act: (trash: string) => void) => {
    let ran = 0;
    const real = fsp.readdir;
    const readdir = spyOn(fsp, "readdir").mockImplementation(((at: string, o: any) => {
      if (String(at).includes("_trash-") && !ran++) act(String(at));
      return real(at, o);
    }) as any);
    try { return await sweep(); } finally { readdir.mockRestore(); expect(ran).toBeGreaterThan(0); }
  };
  const lateFile = (trash: string) => write(trash, "late.txt", "written late\n");
  const statusOf = (tree: string) => git(tree, "status", "--porcelain").split("\n").filter((l) => !l.includes("late.txt")).join("\n");
  for (const late of [false, true]) test(`git forgetting missing worktrees while the moved tree is compared again harms nothing${late ? ": a late change still brings all of it back" : ""}`, async () => {
    const { tree } = fullTree();
    const status = git(tree, "status", "--porcelain");
    const before = contents(tree);
    age(tree);
    policy(ON);
    const r = await sweepWhile((trash) => { git(repo, "worktree", "prune"); if (late) lateFile(trash); });
    if (!late) return expect(r.released).toContain(tree);
    expect(reasonOf(r, tree)).toMatch(/changed while.*late\.txt/);
    expect(statusOf(tree)).toBe(status);
    expect(contents(tree)).toMatchObject(before);
    expect(kept()).toEqual([]);
  });
  for (const sameBranch of [false, true]) test(`a worktree of the same name added meanwhile stays its own${sameBranch ? ", the branch it took too" : ""}`, async () => {
    const { tree } = fullTree();
    const status = git(tree, "status", "--porcelain");
    const before = contents(tree);
    const head = git(tree, "rev-parse", "HEAD");
    age(tree);
    policy(ON);
    const other = path.join(home, "elsewhere", "old");
    const r = await sweepWhile((trash) => {
      git(repo, "worktree", "add", "-q", ...(sameBranch ? [other, "codecast/old"] : ["-b", "other", other, "main"]));
      lateFile(trash);
    });
    expect(reasonOf(r, tree)).toMatch(/changed while.*late\.txt/);
    expect(statusOf(tree)).toBe(status);
    expect(contents(tree)).toEqual({ ...before, "late.txt": expect.any(String) });
    expect(git(tree, "rev-parse", "HEAD")).toBe(head);
    expect(git(tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(sameBranch ? "HEAD" : "codecast/old");
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${tree}\n`);
    git(tree, "commit", "-q", "--allow-empty", "-m", "made in the tree that came back");
    expect(git(other, "rev-parse", "--abbrev-ref", "HEAD")).toBe(sameBranch ? "codecast/old" : "other");
    expect(git(other, "rev-parse", "HEAD")).toBe(sameBranch ? head : git(repo, "rev-parse", "main"));
    expect(git(other, "status", "--porcelain")).toBe("");
    expect(kept()).toHaveLength(sameBranch ? 1 : 0);
  });
  test("a new worktree at its old place is not taken for it, and its record stays", async () => {
    const { tree } = fullTree();
    const before = contents(tree);
    age(tree);
    policy(ON);
    const r = await sweepWhile((trash) => { git(repo, "worktree", "add", "-q", "-b", "newer", tree, "main"); lateFile(trash); });
    expect(reasonOf(r, tree)).toMatch(/record stays/);
    expect(git(tree, "status", "--porcelain")).toBe("");
    expect(git(tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("newer");
    expect(fs.existsSync(path.join(tree, ".env"))).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l === `worktree ${tree}`)).toHaveLength(1);
    const { restoreArchived } = await import("./worktreeArchive.js");
    await restoreArchived(repo, "old", path.join(home, "again"));
    expect(contents(path.join(home, "again"))).toEqual(before);
  });
  test("a file written between the check and the rename goes back with the tree", async () => {
    const { tree } = fullTree();
    policy(ON);
    let asked = 0;
    // The last question before a tree goes; a writer slips in as it is answered.
    const r = await sweep({ readLive: async () => { asked++; write(tree, "late.txt", "written late\n"); return { inUsePaths: [], liveSessionIds: new Set() }; } });
    expect(asked).toBeGreaterThan(0);
    expect(reasonOf(r, tree)).toMatch(/changed while/);
    expect(fs.readFileSync(path.join(tree, "late.txt"), "utf-8")).toBe("written late\n");
    expect(fs.readFileSync(path.join(tree, ".env"), "utf-8")).toContain("super-private-value");
    expect(git(tree, "status", "--porcelain")).toContain("late.txt");
    expect(kept()).toEqual([]);
  });
});

describe("the never-touch list", () => {
  test("a tree, a folder of trees or the whole host stays, clean ones too, and what is not listed still goes", async () => {
    const [one, two, three] = [makeTree("one"), makeTree("two"), makeTree("three")];
    const old = fullTree().tree;
    policy({ ...ON, hold: { paths: [one, { path: old, reason: "kept as it is" }] } });
    const r = await sweep();
    expect(r.released.sort()).toEqual([three, two].sort());
    expect(reasonOf(r, one)).toMatch(/never-touch/);
    expect(reasonOf(r, old)).toMatch(/never-touch.*kept as it is/);

    const four = makeTree("four");
    policy({ ...ON, hold: { paths: [path.join(repo, ".codecast")] } });
    expect((await sweep()).released).toEqual([]);
    policy({ ...ON, hold: { host: "whole host" } });
    expect((await sweep()).released).toEqual([]);
    expect([one, old, four].every((t) => fs.existsSync(t))).toBe(true);
  });

  test("a list that cannot be read, or says something it should not, holds everything", async () => {
    const clean = makeTree("clean");
    const old = fullTree().tree;
    for (const bad of ["{ not json", "[]", { ...ON, hold: { paths: "x" } }, { ...ON, hold: { paths: ["relative/dir"] } }, { ...ON, holds: { paths: [clean] } }]) {
      policy(bad);
      const r = await sweep();
      expect(r.released).toEqual([]);
      expect(reasonOf(r, clean)).toMatch(/cannot be read/);
    }
    fs.rmSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"));
    fs.mkdirSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"));
    expect((await sweep()).released).toEqual([]);
    expect([clean, old].every((t) => fs.existsSync(t))).toBe(true);
  });

  test("it holds against a forced destroy, and against the delete of trash in a listed folder", async () => {
    const tree = makeTree("held");
    policy({ hold: { paths: [path.join(repo, ".codecast", "worktrees")] } });
    const { destroyWorkspace } = await import("./workspace/lifecycle.js");
    await expect(destroyWorkspace(repo, "held", { force: true })).rejects.toThrow(/never-touch/);
    expect(fs.existsSync(tree)).toBe(true);
    const trash = path.join(repo, ".codecast", "worktrees", "_trash-x");
    write(trash, "f", "bytes\n");
    execFileSync("touch", ["-d", new Date(Date.now() - DAY).toISOString(), trash]);
    await sweep();
    expect(fs.existsSync(path.join(trash, "f"))).toBe(true);
  });
});
