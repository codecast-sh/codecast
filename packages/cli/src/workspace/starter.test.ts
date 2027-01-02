import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readState, writeState } from "./contract.js";
import { ROOT_WORKSPACE_NAME, acquireRootCheckout, acquireWorkspace, healWorkspace } from "./lifecycle.js";
import { replaceStarterLinks } from "./starterLinks.js";
import { ManifestError, parseManifestText } from "./manifest.js";
import { resolveManifest } from "./resolver.js";
import { STARTER_SOURCE_REF_PREFIX, emptyStarterText, isStarterPath, starterCompareKey, withoutStarters } from "./starter.js";
import { PRIVATE, STARTER_TABLE, STARTER_TEXT, assertClean, commitFiles, git, installHook, mainSnapshot, makeRepo, markOf, type Repo } from "./starter.testkit.js";

// [setup.starter]: a private file is never copied into a new worktree, and the tree starts from a tracked file
// instead, written by one program that never writes through a link (starter.ts).

const opts = { skipHooks: true, skipPool: true, noPorts: true };
let repo: Repo;
const ORIGINAL_DIR = process.env.CODECAST_DIR;
const fresh = (r: Repo) => {
  process.env.CODECAST_DIR = r.stateDir;
  return r;
};
afterEach(() => {
  repo?.cleanup();
  if (ORIGINAL_DIR === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = ORIGINAL_DIR;
});

const read = (tree: string, rel: string) => fs.readFileSync(path.join(tree, rel), "utf-8");
const isLink = (abs: string) => !!fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink();
const expectStarters = (tree: string) => {
  expect(isLink(path.join(tree, "app/.env"))).toBe(false);
  expect(read(tree, "app/.env")).toBe(STARTER_TEXT);
  expect(read(tree, "app/.env.local")).toBe(emptyStarterText("app/.env.local"));
  expect(fs.statSync(path.join(tree, "app/.env")).mode & 0o777).toBe(0o600);
  assertClean(tree);
};
// A failed acquire moves what it made to a trash folder that is removed in the background.
const worktrees = (root: string) => fs.existsSync(path.join(root, ".codecast/worktrees")) ? fs.readdirSync(path.join(root, ".codecast/worktrees")).filter((n) => !n.startsWith("_trash")) : [];

describe("manifest", () => {
  test("parses the table with normalised paths", () => {
    const m = parseManifestText(`[setup.starter]\n"./app//.env/" = "app/.env.worktree"\n"x" = ""\n`);
    expect(m.setup.starter).toEqual({ "app/.env": "app/.env.worktree", x: "" });
  });
  test("refuses a path outside the repository, a non-string, a starter inside share, and an unknown [setup] key", () => {
    expect(() => parseManifestText(`[setup.starter]\n"../x" = ""\n`)).toThrow(ManifestError);
    expect(() => parseManifestText(`[setup.starter]\n"x" = 1\n`)).toThrow(ManifestError);
    expect(() => parseManifestText(`[setup]\nshare = ["app"]\n[setup.starter]\n"app/.env" = ""\n`)).toThrow(/share entry/);
    expect(() => parseManifestText(`[setup]\nstarters = 1\n`)).toThrow(/unknown key in \[setup\]/);
  });
  test("compares odd spellings as one path, and without case on macOS only", () => {
    const s = { "app/.env": "" };
    expect(withoutStarters(["./app/.env", "app//.env", "app/.env/", "app/.envx"], s)).toEqual(["app/.envx"]);
    expect(starterCompareKey("App/.ENV", "darwin")).toBe(starterCompareKey("app/.env", "darwin"));
    expect(starterCompareKey("App/.ENV", "linux")).not.toBe(starterCompareKey("app/.env", "linux"));
    expect(isStarterPath("app/./.env", s)).toBe(true);
  });
});

describe("acquire", () => {
  for (const skipSetup of [false, true]) {
    test(`writes the starters and copies no private file${skipSetup ? " with --skip-setup" : ""}`, async () => {
      repo = fresh(makeRepo());
      const before = mainSnapshot(repo.root);
      const r = await acquireWorkspace(repo.root, "w1", { ...opts, skipSetup });
      expect(r.workspace.state).toBe("ready");
      expectStarters(r.workspace.path);
      const line = (r.notices ?? []).find((n) => n.includes("starter files"));
      expect(line).toBe("starter files written: app/.env, app/.env.local");
      expect(r.notices!.join("\n")).not.toContain("postgresql");
      expect(mainSnapshot(repo.root)).toEqual(before);
    });
  }

  test("each list source leaves the private file out: odd spellings, .wt-setup-files, a copied folder, a folder holding a link", async () => {
    repo = fresh(makeRepo({
      manifest: `[setup]\ncopy = ["./app/.env", "app//.env.local", "app", "cfg"]\n\n${STARTER_TABLE}`,
      files: { ".wt-setup-files": "app/.env\napp/.env.local\n" },
    }));
    fs.mkdirSync(path.join(repo.root, "cfg"));
    fs.symlinkSync(path.join(repo.root, "app/.env"), path.join(repo.root, "cfg/env-link"));
    fs.symlinkSync("../app/.env.local", path.join(repo.root, "cfg/rel-link"));
    fs.writeFileSync(path.join(repo.root, "cfg/plain"), "plain\n");
    const before = mainSnapshot(repo.root);
    const resolved = resolveManifest(repo.root);
    expect(resolved.setup.copy.some((c) => isStarterPath(c, resolved.setup.starter!))).toBe(false);
    const r = await acquireWorkspace(repo.root, "w1", opts);
    expectStarters(r.workspace.path);
    expect(read(r.workspace.path, "cfg/plain")).toBe("plain\n");
    expect(fs.existsSync(path.join(r.workspace.path, "cfg/env-link"))).toBe(false);
    expect(fs.lstatSync(path.join(r.workspace.path, "cfg/rel-link"), { throwIfNoEntry: false })).toBeUndefined();
    expect(mainSnapshot(repo.root)).toEqual(before);
  });

  for (const [shape, target] of [["relative", "../app"], ["absolute", "ABS/app"]] as const) {
    test(`a link to a folder holding a starter path is not copied, inside a copied folder or as the entry itself (${shape})`, async () => {
      repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["cfg", "app-link"]\n\n${STARTER_TABLE}`, ignore: ["app-link"] }));
      const to = target.replace("ABS", repo.root);
      fs.mkdirSync(path.join(repo.root, "cfg"));
      fs.symlinkSync(to, path.join(repo.root, "cfg/app-link"));
      fs.symlinkSync(shape === "relative" ? "app" : path.join(repo.root, "app"), path.join(repo.root, "app-link"));
      fs.writeFileSync(path.join(repo.root, "cfg/plain"), "plain\n");
      const r = await acquireWorkspace(repo.root, "w1", opts);
      expect(read(r.workspace.path, "cfg/plain")).toBe("plain\n");
      expectStarters(r.workspace.path);
    });
  }

  test("a copied real folder not yet in the tree is walked: its other files arrive, its starter paths do not", async () => {
    repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["cfg"]\n\n[setup.starter]\n"cfg/.env" = ""\n"cfg/sub/.env" = ""\n` }));
    fs.mkdirSync(path.join(repo.root, "cfg/sub"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "cfg/.env"), `A=${PRIVATE}\n`);
    fs.writeFileSync(path.join(repo.root, "cfg/plain"), "plain\n");
    fs.writeFileSync(path.join(repo.root, "cfg/sub/.env"), `B=${PRIVATE}\n`);
    fs.writeFileSync(path.join(repo.root, "cfg/sub/other"), "other\n");
    const r = await acquireWorkspace(repo.root, "w1", opts);
    expect(read(r.workspace.path, "cfg/plain")).toBe("plain\n");
    expect(read(r.workspace.path, "cfg/sub/other")).toBe("other\n");
    expect(read(r.workspace.path, "cfg/.env")).toBe(emptyStarterText("cfg/.env"));
    expect(read(r.workspace.path, "cfg/sub/.env")).toBe(emptyStarterText("cfg/sub/.env"));
    assertClean(r.workspace.path);
  });

  test(".wt-setup-files alone (no copy list) leaves the private files out", async () => {
    repo = fresh(makeRepo({ manifest: STARTER_TABLE, files: { ".wt-setup-files": "./app/.env\napp/.env.local\n" } }));
    const r = await acquireWorkspace(repo.root, "w1", opts);
    expectStarters(r.workspace.path);
  });

  test("an input root staged before the setting (its manifest has no table) still leaves the main checkout's starters out", async () => {
    repo = fresh(makeRepo());
    const input = path.join(repo.stateDir, "inputs");
    fs.mkdirSync(path.join(input, "app"), { recursive: true });
    fs.mkdirSync(path.join(input, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(input, ".codecast/workspace.toml"), `[setup]\ncopy = ["app/.env"]\n`);
    fs.writeFileSync(path.join(input, "app/.env"), `X=${PRIVATE}\n`);
    const r = await acquireWorkspace(repo.root, "w1", { ...opts, inputRoot: input });
    expectStarters(r.workspace.path);
  });

  test("a repository without the table copies its files as before", async () => {
    repo = fresh(makeRepo({ manifest: `[setup]\ncopy = ["app/.env"]\n` }));
    const r = await acquireWorkspace(repo.root, "w1", opts);
    expect(read(r.workspace.path, "app/.env")).toContain(PRIVATE);
    expect(r.notices ?? []).not.toContainEqual(expect.stringContaining("starter"));
  });

  test("an unknown [setup] key, a broken manifest and a starter inside share make no tree", async () => {
    for (const manifest of [`[setup]\nstartr = {}\n`, `[setup\n`, `[setup]\nshare = ["app"]\n${STARTER_TABLE}`]) {
      repo = fresh(makeRepo({ manifest }));
      await expect(acquireWorkspace(repo.root, "w1", opts)).rejects.toThrow(ManifestError);
      expect(worktrees(repo.root)).toEqual([]);
      expect(readState(repo.root, "w1")).toBeNull();
      repo.cleanup();
    }
  });
});

describe("a checkout hook that links the main checkout's file", () => {
  const cases: Array<[string, string]> = [
    ["at the path", `ln -s "$MAIN/app/.env" app/.env; ln -s "$MAIN/app/.env.local" app/.env.local`],
    ["relative", `ln -s ../../../../app/.env app/.env; ln -s ../../../../app/.env.local app/.env.local`],
    ["dangling", `ln -s "$MAIN/app/.env.gone" app/.env; ln -s "$MAIN/app/.env.local.gone" app/.env.local`],
  ];
  for (const [name, body] of cases) {
    test(`${name}: the link is replaced, the main file stays byte for byte, nothing new appears there`, async () => {
      repo = fresh(makeRepo());
      installHook(repo.root, body);
      const before = mainSnapshot(repo.root);
      const r = await acquireWorkspace(repo.root, "w1", opts);
      expectStarters(r.workspace.path);
      expect(r.notices!.join("\n")).toContain("a link replaced at app/.env, app/.env.local");
      expect(mainSnapshot(repo.root)).toEqual(before);
    });
  }

  test("through a parent folder: refused, no tree left, the main checkout untouched", async () => {
    repo = fresh(makeRepo());
    installHook(repo.root, `rm -rf app; ln -s "$MAIN/app" app`);
    const before = mainSnapshot(repo.root);
    await expect(acquireWorkspace(repo.root, "w1", opts)).rejects.toThrow(/under the link app/);
    expect(worktrees(repo.root)).toEqual([]);
    expect(mainSnapshot(repo.root)).toEqual(before);
  });

  test("a second checkout after acquire links nothing: both paths, the \"\" one included, are already files", async () => {
    repo = fresh(makeRepo());
    installHook(repo.root, `[ -e app/.env ] || [ -L app/.env ] || ln -s "$MAIN/app/.env" app/.env\n[ -e app/.env.local ] || [ -L app/.env.local ] || ln -s "$MAIN/app/.env.local" app/.env.local`);
    const before = mainSnapshot(repo.root);
    const r = await acquireWorkspace(repo.root, "w1", opts);
    git(r.workspace.path, "checkout", "-q", "--detach", "HEAD");
    expectStarters(r.workspace.path);
    expect(mainSnapshot(repo.root)).toEqual(before);
  });
});

describe("the source is a git object", () => {
  test("an old commit (before the table and the source) and a commit that deleted the source take it from HEAD of the main checkout", async () => {
    repo = fresh(makeRepo());
    const app = execFileSync("git", ["-C", repo.root, "mktree"], { input: `100644 blob ${git(repo.root, "rev-parse", "HEAD:app/README.md")}\tREADME.md\n`, encoding: "utf-8" }).trim();
    const oldTree = execFileSync("git", ["-C", repo.root, "mktree"], { input: `100644 blob ${git(repo.root, "rev-parse", "HEAD:README.md")}\tREADME.md\n040000 tree ${app}\tapp\n`, encoding: "utf-8" }).trim();
    const old = git(repo.root, "commit-tree", oldTree, "-m", "old");
    const deleted = commitFiles(repo.root, { "app/.env.worktree": null }, "delete the source");
    commitFiles(repo.root, { "app/.env.worktree": "NEWER=1\n" }, "restore it");
    const r = await acquireWorkspace(repo.root, "w1", { ...opts, branch: "feat/old", startPoint: old });
    expect(read(r.workspace.path, "app/.env")).toBe("NEWER=1\n");
    assertClean(r.workspace.path);
    const r2 = await acquireWorkspace(repo.root, "w2", { ...opts, branch: "feat/gone", startPoint: deleted });
    expect(read(r2.workspace.path, "app/.env")).toBe("NEWER=1\n");
    assertClean(r2.workspace.path);
  });

  test("a cloud seed: read after the reset, from the base, never the snapshot's edit; the laptop's source ref comes next", async () => {
    repo = fresh(makeRepo());
    const base = git(repo.root, "rev-parse", "HEAD");
    const idx = path.join(repo.stateDir, "seed-index");
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    execFileSync("git", ["-C", repo.root, "read-tree", "HEAD"], { env });
    const blob = execFileSync("git", ["-C", repo.root, "hash-object", "-w", "--stdin"], { input: "EDITED=1\n", encoding: "utf-8" }).trim();
    execFileSync("git", ["-C", repo.root, "update-index", "--cacheinfo", `100644,${blob},app/.env.worktree`], { env });
    const tree = execFileSync("git", ["-C", repo.root, "write-tree"], { env, encoding: "utf-8" }).trim();
    const snapshot = git(repo.root, "commit-tree", tree, "-p", base, "-m", "codecast wip snapshot");
    git(repo.root, "update-ref", "refs/codecast/cloud/w1", snapshot);
    const r = await acquireWorkspace(repo.root, "w1", { ...opts, branch: "feat/seed", startPoint: "refs/codecast/cloud/w1" });
    expect(git(r.workspace.path, "rev-parse", "HEAD")).toBe(base);
    expect(read(r.workspace.path, "app/.env")).toBe(STARTER_TEXT);

    // A host whose checkout lacks the source: the laptop's, pushed beside the seed, is used.
    commitFiles(repo.root, { "app/.env.worktree": null }, "host is older");
    const laptopBlob = execFileSync("git", ["-C", repo.root, "hash-object", "-w", "--stdin"], { input: "FROM_LAPTOP=1\n", encoding: "utf-8" }).trim();
    const sub = execFileSync("git", ["-C", repo.root, "mktree"], { input: `100644 blob ${laptopBlob}\t.env.worktree\n`, encoding: "utf-8" }).trim();
    const top = execFileSync("git", ["-C", repo.root, "mktree"], { input: `040000 tree ${sub}\tapp\n`, encoding: "utf-8" }).trim();
    git(repo.root, "update-ref", `${STARTER_SOURCE_REF_PREFIX}/w3`, git(repo.root, "commit-tree", top, "-m", "starter sources"));
    const head = git(repo.root, "rev-parse", "HEAD");
    const r3 = await acquireWorkspace(repo.root, "w3", { ...opts, branch: "feat/w3", startPoint: head });
    expect(read(r3.workspace.path, "app/.env")).toBe("FROM_LAPTOP=1\n");
  });

  test("a run restored on its kept branch reads the branch's commit", async () => {
    repo = fresh(makeRepo());
    git(repo.root, "branch", "codecast/w1");
    git(repo.root, "checkout", "-q", "codecast/w1");
    commitFiles(repo.root, { "app/.env.worktree": "ON_THE_BRANCH=1\n" });
    git(repo.root, "checkout", "-q", "main");
    const r = await acquireWorkspace(repo.root, "w1", opts);
    expect(read(r.workspace.path, "app/.env")).toBe("ON_THE_BRANCH=1\n");
  });

  test("called from inside a worktree, the fallback is HEAD of the main checkout, not of that worktree", async () => {
    repo = fresh(makeRepo());
    const noSource = commitFiles(repo.root, { "app/.env.worktree": null }, "drop");
    commitFiles(repo.root, { "app/.env.worktree": "MAIN_HEAD=1\n" }, "back");
    const outer = await acquireWorkspace(repo.root, "outer", { ...opts, branch: "feat/outer", startPoint: noSource });
    // The outer worktree's HEAD and the new tree's commit both lack the source: the main checkout's HEAD has it.
    expect(git(outer.workspace.path, "rev-parse", "HEAD")).toBe(noSource);
    const r = await acquireWorkspace(outer.workspace.path, "inner", { ...opts, branch: "feat/inner", startPoint: noSource });
    expect(read(r.workspace.path, "app/.env")).toBe("MAIN_HEAD=1\n");
  });

  test("a source only on disk (untracked) or tracked as a link is refused, and no tree is left", async () => {
    repo = fresh(makeRepo({ manifest: `[setup.starter]\n"app/.env" = "app/untracked.env"\n` }));
    fs.writeFileSync(path.join(repo.root, "app/untracked.env"), "ON_DISK=1\n");
    await expect(acquireWorkspace(repo.root, "w1", opts)).rejects.toThrow(/is in neither/);
    expect(worktrees(repo.root)).toEqual([]);
    repo.cleanup();

    repo = fresh(makeRepo({ manifest: `[setup.starter]\n"app/.env" = "app/link.env"\n` }));
    fs.symlinkSync(".env", path.join(repo.root, "app/link.env"));
    commitFiles(repo.root, {}, "add link");
    await expect(acquireWorkspace(repo.root, "w1", opts)).rejects.toThrow(/not a regular file/);
    expect(worktrees(repo.root)).toEqual([]);
  });
});

describe("existing trees", () => {
  test("attach keeps a regular file's bytes and mtime", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    const file = path.join(r.workspace.path, "app/.env");
    fs.writeFileSync(file, "LOCAL_EDIT=1\n");
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(file, old, old);
    const before = markOf(file);
    const again = await acquireWorkspace(repo.root, "w1", opts);
    expect(again.created).toBe(false);
    expect(markOf(file)).toEqual(before);
  });

  test("a link in a ready tree: attach goes on and names it, heal refuses with the record unchanged, cast ws starter replaces it", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    const file = path.join(r.workspace.path, "app/.env");
    fs.rmSync(file);
    fs.symlinkSync(path.join(repo.root, "app/.env"), file);
    const before = mainSnapshot(repo.root);
    const attached = await acquireWorkspace(repo.root, "w1", opts);
    expect(attached.notices!.join("\n")).toContain("left the link at app/.env");
    expect(isLink(file)).toBe(true);
    const recordFile = path.join(repo.root, ".codecast/workspaces/w1/state.json");
    const record = fs.readFileSync(recordFile, "utf-8");
    await expect(healWorkspace(repo.root, "w1")).rejects.toThrow(/cast ws starter w1/);
    expect(fs.readFileSync(recordFile, "utf-8")).toBe(record);
    const replaced = await replaceStarterLinks(repo.root, "w1");
    expect(replaced.replaced).toEqual(["app/.env"]);
    expectStarters(r.workspace.path);
    expect(mainSnapshot(repo.root)).toEqual(before);
  });

  test("the setting and its source taken back after acquire: attach, heal and a resume of a broken record keep regular files and go on", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    fs.writeFileSync(path.join(r.workspace.path, "app/.env"), "OWN=1\n");
    commitFiles(repo.root, { ".codecast/workspace.toml": `[setup]\ncopy = ["app/.env"]\n`, "app/.env.worktree": null }, "take the setting back");
    // The tree moves on to that commit too, so no commit at hand holds the source any more.
    git(r.workspace.path, "reset", "-q", "--hard", "main");
    const attached = await acquireWorkspace(repo.root, "w1", opts);
    expect(attached.created).toBe(false);
    const healed = await healWorkspace(repo.root, "w1");
    expect(healed.state).toBe("ready");
    writeState(repo.root, { ...readState(repo.root, "w1")!, state: "broken" });
    const resumed = await acquireWorkspace(repo.root, "w1", opts);
    expect(resumed.workspace.state).toBe("ready");
    expect(read(r.workspace.path, "app/.env")).toBe("OWN=1\n");
    assertClean(r.workspace.path);
  });

  test("attach with the file missing and its source gone names it and goes on, writing nothing there; heal refuses that write", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    fs.rmSync(path.join(r.workspace.path, "app/.env"));
    commitFiles(repo.root, { "app/.env.worktree": null }, "drop the source");
    git(r.workspace.path, "reset", "-q", "--hard", "main");
    const attached = await acquireWorkspace(repo.root, "w1", opts);
    expect(attached.notices!.join("\n")).toContain("not written: app/.env");
    expect(fs.existsSync(path.join(r.workspace.path, "app/.env"))).toBe(false);
    await expect(healWorkspace(repo.root, "w1")).rejects.toThrow(/is in neither/);
  });

  test("attach with a linked parent folder names it and goes on, writing nothing; heal refuses", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    const before = mainSnapshot(repo.root);
    fs.rmSync(path.join(r.workspace.path, "app"), { recursive: true });
    fs.symlinkSync(path.join(repo.root, "app"), path.join(r.workspace.path, "app"));
    const attached = await acquireWorkspace(repo.root, "w1", opts);
    expect(attached.notices!.join("\n")).toContain("under the link app");
    await expect(healWorkspace(repo.root, "w1")).rejects.toThrow(/under the link app/);
    expect(mainSnapshot(repo.root)).toEqual(before);
  });

  test("a start killed halfway (record still creating) succeeds when tried again, replacing the link", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    const file = path.join(r.workspace.path, "app/.env");
    fs.rmSync(file);
    fs.symlinkSync(path.join(repo.root, "app/.env"), file);
    writeState(repo.root, { ...readState(repo.root, "w1")!, state: "creating" });
    const again = await acquireWorkspace(repo.root, "w1", opts);
    expect(again.workspace.state).toBe("ready");
    expectStarters(again.workspace.path);
  });

  test("heal with a record saved before the table: the private file is not copied back", async () => {
    repo = fresh(makeRepo());
    const r = await acquireWorkspace(repo.root, "w1", opts);
    const state = readState(repo.root, "w1")!;
    const { starter: _gone, ...setup } = state.manifest.setup;
    writeState(repo.root, { ...state, state: "broken", manifest: { ...state.manifest, setup: { ...setup, copy: ["app/.env", "app/.env.local"] } } });
    fs.rmSync(path.join(r.workspace.path, "app/.env"));
    fs.rmSync(path.join(r.workspace.path, "app/.env.local"));
    const healed = await healWorkspace(repo.root, "w1");
    expect(healed.state).toBe("ready");
    expectStarters(r.workspace.path);
  });

  test("the main checkout's record (root heal included) never gets a starter, and an input's private file never overwrites the root's", async () => {
    repo = fresh(makeRepo());
    const input = path.join(repo.stateDir, "inputs");
    fs.mkdirSync(path.join(input, "app"), { recursive: true });
    fs.mkdirSync(path.join(input, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(input, ".codecast/workspace.toml"), `[setup]\ncopy = ["app/.env"]\n`);
    fs.writeFileSync(path.join(input, "app/.env"), "FROM_INPUT=1\n");
    const before = mainSnapshot(repo.root);
    await acquireRootCheckout(repo.root, { inputRoot: input, skipSetup: true });
    await healWorkspace(repo.root, ROOT_WORKSPACE_NAME);
    expect(mainSnapshot(repo.root).marks).toEqual(before.marks);
  });
});
