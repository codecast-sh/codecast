import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { runSide, type LandResult, type SnapshotResult } from "../cloud/syncSide.js";
import { ensureSyncWorktree, fillSyncCopy } from "../cloud/liveSync.js";
import { cloudCopyFiles, reportCloudLeft } from "../cloud/transfer.js";
import { quickCheck } from "../workflow/quickTests.js";
import { landPlace } from "../workflow/landPlace.js";
import { defaultExec } from "../lineMerge.js";
import { copyEntriesOrUsual, namedCopyEntries } from "./copyFiles.js";
import { keptTree } from "../deployAtCommit.js";
import { leftBehindInFolder, leftBehindInRepo } from "../remote/leaveBehind.js";
import { hostStarters } from "../remote/hostStarters.js";
import { copyGitignoredFiles, type RemoteHost } from "../remote/session-move.js";
import { createWorktreeEitherRoute, createWorktreeLegacy, legacyRouteRefusal } from "../worktreeLegacy.js";
import { readState, writeState } from "./contract.js";
import { acquireWorkspace, healWorkspace } from "./lifecycle.js";
import { claimFromPool, setupAsWritten } from "./pool/manager.js";
import { initPool, readPoolState, writePoolState } from "./pool/state.js";
import { remoteStarterCommand, starterEntries, starterRequest, starterSourceCommit, startersAtHand } from "./starter.js";
import { PRIVATE, STARTER_TABLE, STARTER_TEXT, assertClean, commitFiles, git, installHook, mainSnapshot, makeRepo, type Repo } from "./starter.testkit.js";

// The routes beside acquire: live sync and `cast sync` (one side program), a cloud start's copies and seed, a session
// move's copies and the clone it makes, a warm pool slot, a kept deploy tree, and the daemon's legacy fallback.

const opts = { skipHooks: true, skipPool: true, noPorts: true };
const ORIGINAL_DIR = process.env.CODECAST_DIR;
let repos: Repo[] = [];
const fresh = (r: Repo) => {
  repos.push(r);
  process.env.CODECAST_DIR = r.stateDir;
  return r;
};
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
  if (ORIGINAL_DIR === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = ORIGINAL_DIR;
});
const host: RemoteHost = { address: "h", user: "u", keyPath: "k", remoteBaseDir: "/w" } as RemoteHost;
const treeHas = (root: string, sha: string, rel: string) => {
  try { git(root, "cat-file", "-e", `${sha}:${rel}`); return true; } catch { return false; }
};
const read = (tree: string, rel: string) => fs.readFileSync(path.join(tree, rel), "utf-8");

describe("live sync and cast sync leave starter paths on both sides", () => {
  test("the laptop's snapshot carries neither private file; the host's carries neither starter, a link to the main file included", async () => {
    const repo = fresh(makeRepo());
    const laptop = await runSide<SnapshotResult>({ op: "snapshot", cwd: repo.root, commit: true });
    expect(treeHas(repo.root, laptop.sha!, "app/.env")).toBe(false);
    expect(treeHas(repo.root, laptop.sha!, "app/.env.local")).toBe(false);
    expect(treeHas(repo.root, laptop.sha!, "app/.env.worktree")).toBe(true);

    const tree = (await acquireWorkspace(repo.root, "w1", opts)).workspace.path;
    fs.rmSync(path.join(tree, "app/.env.local"));
    fs.symlinkSync(path.join(repo.root, "app/.env.local"), path.join(tree, "app/.env.local"));
    const hostSide = await runSide<SnapshotResult>({ op: "snapshot", cwd: tree, commit: true });
    expect(treeHas(tree, hostSide.sha!, "app/.env")).toBe(false);
    expect(treeHas(tree, hostSide.sha!, "app/.env.local")).toBe(false);
    expect(hostSide.skipped.map((s) => s.path)).toEqual(expect.arrayContaining(["app/.env", "app/.env.local"]));

    // Landing the laptop's tree on the host's leaves the host's starter as it was.
    const landed = await runSide<LandResult>({ op: "land", cwd: tree, sha: laptop.sha!, expectTree: hostSide.tree });
    expect(landed.landed).toBe(true);
    expect(read(tree, "app/.env")).toBe(STARTER_TEXT);
  });

  test("the live sync's laptop copy is made without hooks and gets its starters", async () => {
    const repo = fresh(makeRepo());
    installHook(repo.root, `ln -s "$MAIN/app/.env" app/.env`);
    const before = mainSnapshot(repo.root);
    const dir = await ensureSyncWorktree(repo.root, "sync-conv1");
    expect(read(dir, "app/.env")).toBe(STARTER_TEXT);
    assertClean(dir);
    expect(mainSnapshot(repo.root)).toEqual(before);
  });
});

describe("a cloud start", () => {
  test("copies no starter path and pushes the laptop's sources as a commit", () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app", "./app/.env"]\n\n${STARTER_TABLE}` }));
    const files = cloudCopyFiles(repo.root);
    expect(files).toContain("app/README.md");
    expect(files.filter((f) => f.startsWith("app/.env"))).toEqual(["app/.env.worktree"]);
    expect(namedCopyEntries(repo.root)).toEqual(["app"]);
    const commit = starterSourceCommit(repo.root, startersAtHand([repo.root]))!;
    expect(git(repo.root, "show", `${commit}:app/.env.worktree`)).toBe(STARTER_TEXT.trim());
    expect(git(repo.root, "ls-tree", "-r", "--name-only", commit)).toBe("app/.env.worktree");
  });
});

describe("a cloud start's note on what stays", () => {
  test("no advice to add a copy line for a starter path; still there for another credential file", () => {
    const repo = fresh(makeRepo());
    const said: string[] = [];
    reportCloudLeft(repo.root, [path.join(repo.root, "app/.env"), path.join(repo.root, "app/.env.local")], (l) => said.push(l));
    expect(said.join("\n")).not.toContain("add one to copy");
    const other: string[] = [];
    reportCloudLeft(repo.root, [path.join(repo.root, "secrets/key.pem")], (l) => other.push(l));
    expect(other.join("\n")).toContain("add one to copy");
  });
});

describe("a session move", () => {
  test("copies no starter path, and a link to the main checkout's same file is left behind without stopping it", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env", "app"]\n\n${STARTER_TABLE}` }));
    const sent: string[] = [];
    const copied = copyGitignoredFiles(host, repo.root, "/w/r", { rsync: (args) => sent.push(args[args.length - 2]), mkdirRemote: () => {} });
    expect(copied.filter((f) => f === "app/.env" || f === "app/.env.local")).toEqual([]);
    expect(sent.some((f) => f.endsWith("app/.env") || f.endsWith("app/.env.local"))).toBe(false);
    expect(leftBehindInFolder(repo.root)).toEqual(expect.arrayContaining([path.join(repo.root, "app/.env")]));

    const tree = (await acquireWorkspace(repo.root, "w1", opts)).workspace.path;
    fs.rmSync(path.join(tree, "app/.env"));
    fs.symlinkSync(path.join(repo.root, "app/.env"), path.join(tree, "app/.env"));
    expect(leftBehindInRepo(tree, undefined, ["HEAD"])).toEqual(expect.arrayContaining([path.join(tree, "app/.env")]));
    expect(leftBehindInFolder(tree)).toEqual(expect.arrayContaining([path.join(tree, "app/.env")]));
  });

  test("a clone the move just made gets its starters through the same program; one already there gets none and says so", async () => {
    const repo = fresh(makeRepo());
    const clone = path.join(repo.stateDir, "host-clone");
    execFileSync("git", ["clone", "-q", repo.root, clone]);
    // The command the host runs, run here: the bytes come from this checkout's git objects.
    const cmd = remoteStarterCommand(starterRequest(clone, starterEntries(repo.root, startersAtHand([repo.root])), false), "true");
    execFileSync("bash", ["-c", cmd], { stdio: "pipe" });
    expect(read(clone, "app/.env")).toBe(STARTER_TEXT);
    assertClean(clone);
    const said: string[] = [];
    await hostStarters(() => { throw new Error("nothing runs on the host"); }, repo.root, "/w/r", false, (l) => said.push(l));
    expect(said.join("\n")).toContain("no starter file came along");
  });
});

describe("a warm pool slot", () => {
  test("a slot warmed before slots recorded [setup] (or under another) is never handed out", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env"]\n` }));
    const slot = await acquireWorkspace(repo.root, "pool-0", opts);
    expect(read(slot.workspace.path, "app/.env")).toContain(PRIVATE);
    const pool = initPool(1);
    pool.slots = [{ slotId: "pool-0", workspaceName: "pool-0", state: "ready", updatedAt: new Date().toISOString() }];
    writePoolState(repo.root, pool);
    commitFiles(repo.root, { ".codecast/workspace.toml": `[setup]\ncopy = ["app/.env"]\n\n${STARTER_TABLE}` });
    expect(await claimFromPool(repo.root, "mine")).toBeNull();
    expect(readPoolState(repo.root)!.slots[0].state).toBe("stale");
    // A fresh acquire in its place is clean.
    expectClean(await acquireWorkspace(repo.root, "mine", opts));
  });

  test("a slot warmed under the same [setup] is handed out with its starters written", async () => {
    const repo = fresh(makeRepo());
    const slot = await acquireWorkspace(repo.root, "pool-0", opts);
    const pool = initPool(1);
    pool.slots = [{ slotId: "pool-0", workspaceName: "pool-0", state: "ready", setupHash: await setupAsWritten(repo.root), updatedAt: new Date().toISOString() }];
    writePoolState(repo.root, pool);
    fs.rmSync(path.join(slot.workspace.path, "app/.env"));
    fs.symlinkSync(path.join(repo.root, "app/.env"), path.join(slot.workspace.path, "app/.env"));
    const claimed = await claimFromPool(repo.root, "mine");
    expect(claimed?.workspace.name).toBe("mine");
    expect(read(claimed!.workspace.path, "app/.env")).toBe(STARTER_TEXT);
    assertClean(claimed!.workspace.path);
  });
});

const expectClean = (r: { workspace: { path: string } }) => {
  expect(read(r.workspace.path, "app/.env")).toBe(STARTER_TEXT);
  assertClean(r.workspace.path);
};

describe("a kept deploy tree", () => {
  test("one kept from before the setting is made again, clean", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env", "app/.env.local"]\n` }));
    const first = await keptTree("web")(repo.root, git(repo.root, "rev-parse", "HEAD"));
    expect(read(first.path, "app/.env")).toContain(PRIVATE);
    await first.release();
    const sha = commitFiles(repo.root, { ".codecast/workspace.toml": `[setup]\ncopy = ["app/.env", "app/.env.local"]\n\n${STARTER_TABLE}` });
    const again = await keptTree("web")(repo.root, sha);
    expect(read(again.path, "app/.env")).toBe(STARTER_TEXT);
    assertClean(again.path);
    // Kept and deployed again: still clean, and a hook's link in it refuses before the record changes.
    await again.release();
    const third = await keptTree("web")(repo.root, sha);
    assertClean(third.path);
    await third.release();
    fs.rmSync(path.join(third.path, "app/.env"));
    fs.symlinkSync(path.join(repo.root, "app/.env"), path.join(third.path, "app/.env"));
    const record = fs.readFileSync(path.join(repo.root, ".codecast/workspaces/deploy-web/state.json"), "utf-8");
    await expect(keptTree("web")(repo.root, sha)).rejects.toThrow(/cast ws starter deploy-web/);
    expect(fs.readFileSync(path.join(repo.root, ".codecast/workspaces/deploy-web/state.json"), "utf-8")).toBe(record);
  });
});

describe("a kept deploy tree whose tracked source changes", () => {
  test("the next deploy writes the new text; a file changed there by hand stays", async () => {
    const repo = fresh(makeRepo());
    const deploy = async (sha: string) => {
      const kept = await keptTree("web")(repo.root, sha);
      await kept.release();
      return kept.path;
    };
    const tree = await deploy(git(repo.root, "rev-parse", "HEAD"));
    expect(read(tree, "app/.env")).toBe(STARTER_TEXT);
    const second = "DATABASE_URL=postgresql://localhost/second\n";
    expect(await deploy(commitFiles(repo.root, { "app/.env.worktree": second }))).toBe(tree);
    expect(read(tree, "app/.env")).toBe(second);
    const third = "DATABASE_URL=postgresql://localhost/third\n";
    await deploy(commitFiles(repo.root, { "app/.env.worktree": third }));
    expect(read(tree, "app/.env")).toBe(third);

    fs.writeFileSync(path.join(tree, "app/.env"), "MINE=1\n");
    await deploy(commitFiles(repo.root, { "app/.env.worktree": second }));
    expect(read(tree, "app/.env")).toBe("MINE=1\n");
  });
});

describe("attaching to a worktree whose own manifest is in the middle of an edit", () => {
  test("goes on, names it and writes nothing", async () => {
    const repo = fresh(makeRepo());
    const tree = (await acquireWorkspace(repo.root, "w1", opts)).workspace.path;
    fs.rmSync(path.join(tree, "app/.env"));
    fs.appendFileSync(path.join(tree, ".codecast/workspace.toml"), "\n[setup\n");
    const again = await acquireWorkspace(repo.root, "w1", opts);
    expect(again.created).toBe(false);
    expect(again.notices!.join("\n")).toContain("not written: any starter");
    expect(fs.existsSync(path.join(tree, "app/.env"))).toBe(false);
  });
});

describe("the daemon's create", () => {
  test("a repository with starters never takes the legacy route, whatever failed (no free port included)", async () => {
    const repo = fresh(makeRepo());
    expect(legacyRouteRefusal(repo.root)).toContain("[setup.starter]");
    const direct = await createWorktreeLegacy(repo.root, "legacy", () => {});
    expect("error" in direct).toBe(true);
    // Every port taken: the workspace route throws, and the daemon reports it rather than falling back.
    fs.appendFileSync(path.join(repo.root, ".codecast/workspace.toml"), `\n[ports.web]\nbase = 1\nrange = 1\n`);
    const r = await createWorktreeEitherRoute(repo.root, "w1", { log: () => {} });
    expect("error" in r && r.error).toMatch(/no free port/);
    expect(fs.existsSync(path.join(repo.root, ".codecast/worktrees/w1/app/.env")) && read(path.join(repo.root, ".codecast/worktrees/w1"), "app/.env").includes(PRIVATE)).toBe(false);
  });

  test("an unreadable manifest that speaks of starters makes no tree on either route; any other falls back as before, copying nothing", async () => {
    for (const manifest of [`${STARTER_TABLE}\n[setup\n`, `[setup]\nstarters = 1\n`]) {
      const repo = fresh(makeRepo({ manifest }));
      const r = await createWorktreeEitherRoute(repo.root, "w1", { log: () => {} });
      expect("error" in r && r.error).toMatch(/starters|invalid TOML/);
      expect(fs.existsSync(path.join(repo.root, ".codecast/worktrees/w1"))).toBe(false);
    }
    for (const manifest of [`[setup]\nstartr = 1\n`, `[setup\n`]) {
      const repo = fresh(makeRepo({ manifest }));
      const r = await createWorktreeEitherRoute(repo.root, "w1", { log: () => {} });
      expect("error" in r).toBe(false);
      assertClean(path.join(repo.root, ".codecast/worktrees/w1"));
    }
  });

  test("a repository without the table still takes the legacy route as before", async () => {
    const repo = fresh(makeRepo({ manifest: null }));
    expect(legacyRouteRefusal(repo.root)).toBeNull();
    const r = await createWorktreeLegacy(repo.root, "legacy", () => {});
    expect("error" in r).toBe(false);
  });
});

describe("a resume of an existing record", () => {
  test("a broken record in a starter repository is rebuilt through acquire, leaving a link it finds", async () => {
    const repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    writeState(repo.root, { ...readState(repo.root, "w1")!, state: "broken" });
    const again = await createWorktreeEitherRoute(repo.root, "w1", { log: () => {} });
    expect("error" in again).toBe(false);
    assertClean(r.workspace.path);
  });
});

describe("the live sync's laptop copy, filled from the checkout beside it", () => {
  test("gets no starter path, named or inside a copied folder", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app", "app/.env"]\n\n${STARTER_TABLE}` }));
    fs.writeFileSync(path.join(repo.root, "app/other.env"), "PLAIN=1\n");
    const dir = await ensureSyncWorktree(repo.root, "sync-conv1");
    const filled = await fillSyncCopy(repo.root, dir);
    expect(filled.filter((f) => f === "app/.env" || f === "app/.env.local")).toEqual([]);
    expect(filled).toContain("app/other.env");
    assertClean(dir);
  });
});

describe("a trimmed folder copy (.codecast/leave-out)", () => {
  test("leaves the starter path and a link leading to it out", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app"]\n\n${STARTER_TABLE}`, files: { ".codecast/leave-out": "SOME_SETTING\n" } }));
    fs.symlinkSync(".env", path.join(repo.root, "app/same.env"));
    fs.writeFileSync(path.join(repo.root, "app/other.env"), "PLAIN=1\nSOME_SETTING=2\n");
    // Into a tree without the folder, so the whole folder is copied.
    const { copyFiles } = await import("./copy.js");
    const { resolveManifest } = await import("./resolver.js");
    const to = fs.mkdtempSync(path.join(repo.stateDir, "to-"));
    const r = copyFiles(resolveManifest(repo.root), repo.root, to, { log: () => {} });
    expect(r.skippedStarter.sort()).toEqual(["app/.env", "app/.env.local", "app/same.env"]);
    expect(read(to, "app/other.env")).toEndWith("\nPLAIN=1\n");
    assertClean(to);
  });
});

describe("a written copy = [] beside starters", () => {
  test("copies nothing on any route, a repair included, and the starters are still written", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = []\n\n${STARTER_TABLE}` }));
    fs.writeFileSync(path.join(repo.root, ".env"), `X=${PRIVATE}\n`);
    expect(namedCopyEntries(repo.root)).toEqual([]);
    expect(copyEntriesOrUsual(repo.root)).toEqual([]);
    const tree = (await acquireWorkspace(repo.root, "w1", opts)).workspace.path;
    fs.rmSync(path.join(tree, "app/.env"));
    await healWorkspace(repo.root, "w1");
    expect(read(tree, "app/.env")).toBe(STARTER_TEXT);
    expect(fs.existsSync(path.join(tree, ".env"))).toBe(false);
    assertClean(tree);
  });
});

describe("a repair whose manifest cannot be read any more", () => {
  test("goes on, writes and copies nothing and says so", async () => {
    const repo = fresh(makeRepo());
    const tree = (await acquireWorkspace(repo.root, "w1", opts)).workspace.path;
    fs.rmSync(path.join(tree, "app/.env"));
    fs.appendFileSync(path.join(repo.root, ".codecast/workspace.toml"), "\n[setup\n");
    const said: string[] = [];
    await healWorkspace(repo.root, "w1", { onNotice: (l) => said.push(l) });
    expect(said.join("\n")).toContain("wrote none and copied no setup files");
    expect(fs.existsSync(path.join(tree, "app/.env"))).toBe(false);
  });
});

describe("a folder Land works in", () => {
  const origin = (repo: Repo) => {
    const bare = path.join(repo.stateDir, "origin.git");
    execFileSync("git", ["clone", "-q", "--bare", repo.root, bare]);
    git(repo.root, "remote", "add", "origin", bare);
    git(repo.root, "fetch", "-q", "origin");
  };
  const land = async (repo: Repo) => {
    git(repo.root, "push", "-q", "origin", "main");
    const place = await landPlace({ worksIn: () => false })(repo.root, git(repo.root, "rev-parse", "HEAD"));
    await place.setup();
    return place;
  };
  test("gets each commit's starters over a hook's link and never the private file; a file changed there by hand is left", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app", "app/.env"]\n\n${STARTER_TABLE}` }));
    installHook(repo.root, `ln -s "$MAIN/app/.env" app/.env`);
    origin(repo);
    const before = mainSnapshot(repo.root);
    const first = await land(repo);
    expect(read(first.path, "app/.env")).toBe(STARTER_TEXT);
    assertClean(first.path);
    await first.release();
    expect(mainSnapshot(repo.root)).toEqual(before);

    commitFiles(repo.root, { "app/.env.worktree": "DATABASE_URL=postgresql://localhost/second\n" });
    const second = await land(repo);
    expect(second.path).toBe(first.path);
    expect(read(second.path, "app/.env")).toBe("DATABASE_URL=postgresql://localhost/second\n");
    await second.release();

    fs.writeFileSync(path.join(second.path, "app/.env"), "MINE=1\n");
    const third = await land(repo);
    expect(third.path).not.toBe(first.path);
    expect(read(second.path, "app/.env")).toBe("MINE=1\n");
    assertClean(third.path);
    await third.release();
  });

  test("the setting added later replaces the copy the landing itself put there", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env"]\n` }));
    origin(repo);
    const first = await land(repo);
    expect(read(first.path, "app/.env")).toContain(PRIVATE);
    await first.release();
    commitFiles(repo.root, { ".codecast/workspace.toml": `[setup]\ncopy = ["app/.env"]\n\n${STARTER_TABLE}` });
    const second = await land(repo);
    expect(second.path).toBe(first.path);
    expect(read(second.path, "app/.env")).toBe(STARTER_TEXT);
    assertClean(second.path);
    await second.release();
  });
});

describe("a plain scratch tree and the repository's checkout hook", () => {
  const seen = async (repo: Repo) => {
    commitFiles(repo.root, { ".codecast/quick-tests.toml": `[[test]]\nname = "look"\nrun = "ls -A app > ${repo.stateDir}/seen"\n` });
    const sha = git(repo.root, "rev-parse", "HEAD");
    await quickCheck({ exec: defaultExec, at: repo.root, onto: sha, sha, log: () => {} });
    return fs.readFileSync(path.join(repo.stateDir, "seen"), "utf-8").split("\n");
  };
  test("the hook runs as before without starters, and not at all with them", async () => {
    const plain = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env"]\n` }));
    installHook(plain.root, "touch app/from-hook");
    expect(await seen(plain)).toContain("from-hook");
    const starters = fresh(makeRepo());
    installHook(starters.root, `ln -s "$MAIN/app/.env" app/.env`);
    expect(await seen(starters)).not.toContain(".env");
  });
});

describe("a repository without starters keeps its warm slots", () => {
  test("a slot from before slots recorded [setup] is handed out", async () => {
    const repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env"]\n` }));
    await acquireWorkspace(repo.root, "pool-0", opts);
    const pool = initPool(1);
    pool.slots = [{ slotId: "pool-0", workspaceName: "pool-0", state: "ready", updatedAt: new Date().toISOString() }];
    writePoolState(repo.root, pool);
    expect((await claimFromPool(repo.root, "mine"))?.workspace.name).toBe("mine");
  });
});
