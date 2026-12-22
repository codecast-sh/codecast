import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildInfoPath, mainCheckoutOf, watchDir } from "./check.js";
import { rebaseBuildInfo, seedBuildInfo } from "./checkSeed.js";
import { tscFileVersion } from "./tscFileVersion.js";

let tmp: string;
let priorDir: string | undefined;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "check-seed-")));
  priorDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(tmp, "codecast");
});

afterEach(() => {
  if (priorDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = priorDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
};

// main/ with its own node_modules, wt/ a git worktree of it that links
// node_modules back into main (the layout Claude Code's worktrees use).
function trees(): { main: string; wt: string } {
  const main = path.join(tmp, "main");
  fs.mkdirSync(path.join(main, "src"), { recursive: true });
  fs.mkdirSync(path.join(main, "node_modules", "lib"), { recursive: true });
  fs.writeFileSync(path.join(main, "node_modules", "lib", "index.d.ts"), "export type X = 1;\n");
  fs.writeFileSync(path.join(main, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
  git(main, "init", "-q");
  git(main, "add", "-A");
  git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  const wt = path.join(tmp, "wt");
  git(main, "worktree", "add", "-q", wt, "HEAD");
  fs.symlinkSync(path.join(main, "node_modules"), path.join(wt, "node_modules"));
  return { main, wt };
}

test("a worktree's own files move to the worktree; files it links back into main stay main's", () => {
  const { main, wt } = trees();
  const from = { root: main, dir: path.join(tmp, "state", "main") };
  const to = { root: wt, dir: path.join(tmp, "state", "wt") };
  const rel = (dir: string, p: string) => path.relative(dir, p);
  const donor = JSON.stringify({
    fileNames: [
      rel(from.dir, path.join(main, "node_modules", "lib", "index.d.ts")),
      rel(from.dir, path.join(main, "src", "a.ts")),
      rel(from.dir, path.join(main, "src", "only-in-main.ts")),
      rel(from.dir, "/opt/global/lib.d.ts"),
    ],
    version: "5.9.3",
  });
  const out = JSON.parse(rebaseBuildInfo(donor, from, to)!) as { fileNames: string[]; version: string };
  expect(out.fileNames.map((n) => path.resolve(to.dir, n))).toEqual([
    path.join(main, "node_modules", "lib", "index.d.ts"),
    path.join(wt, "src", "a.ts"),
    path.join(wt, "src", "only-in-main.ts"),
    "/opt/global/lib.d.ts",
  ]);
  expect(out.version).toBe("5.9.3");
});

test("unreadable build info is not seeded", () => {
  expect(rebaseBuildInfo("{", { root: "/a", dir: "/s" }, { root: "/b", dir: "/t" })).toBeNull();
  expect(rebaseBuildInfo("{}", { root: "/a", dir: "/s" }, { root: "/b", dir: "/t" })).toBeNull();
});

test("a worktree seeds from its main checkout once; main itself never seeds", () => {
  const { main, wt } = trees();
  expect(mainCheckoutOf(main)).toBeNull();
  expect(fs.realpathSync(mainCheckoutOf(wt)!)).toBe(main);
  expect(seedBuildInfo(wt, "app")).toBeNull(); // main has no pass yet
  pass(main, ["src/a.ts"], 1);
  expect(seedBuildInfo(main, "app")).toBeNull();
  expect(seedBuildInfo(wt, "app")).toBe(main);
  const seeded = JSON.parse(fs.readFileSync(buildInfoPath(watchDir(wt, "app")), "utf-8")) as { fileNames: string[] };
  expect(path.resolve(watchDir(wt, "app"), seeded.fileNames[0])).toBe(path.join(wt, "src", "a.ts"));
  // The worktree's own pass now owns its build info.
  expect(seedBuildInfo(wt, "app")).toBeNull();
});

/** A finished pass of `tree` over its src files as they are now, `ageMin` minutes ago, by TypeScript `version`. */
function pass(tree: string, files: string[], ageMin: number, version = "5.9.3"): void {
  const dir = watchDir(tree, "app");
  fs.mkdirSync(dir, { recursive: true });
  const abs = files.map((f) => path.join(tree, f));
  fs.writeFileSync(buildInfoPath(dir), JSON.stringify({ fileNames: abs.map((f) => path.relative(dir, f)), fileInfos: abs.map((f) => tscFileVersion(fs.readFileSync(f))), version }));
  const at = Date.now() / 1000 - ageMin * 60;
  fs.utimesSync(buildInfoPath(dir), at, at);
}

test("the seed is the pass closest to the new tree, not the main checkout's and not merely the newest", () => {
  const { main, wt } = trees();
  const add = (name: string) => {
    const tree = path.join(tmp, name);
    git(main, "worktree", "add", "-q", "--detach", tree, "HEAD");
    return tree;
  };
  const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
  const write = (tree: string, text: string) => files.forEach((f) => fs.writeFileSync(path.join(tree, f), text));
  const [same, old] = [add("same"), add("old")];
  write(main, "export const v = 1;\n");
  pass(main, files, 5 * 24 * 60);
  write(same, "export const v = 2;\n");
  pass(same, files, 60);
  // Checked a minute ago, on a branch from an old main.
  write(old, "export const v = 0;\n");
  pass(old, files, 1);
  write(wt, "export const v = 2;\n");
  fs.writeFileSync(path.join(wt, "src/c.ts"), "export const v = 3;\n");
  expect(seedBuildInfo(wt, "app")).toBe(same);
  const seeded = JSON.parse(fs.readFileSync(buildInfoPath(watchDir(wt, "app")), "utf-8")) as { fileNames: string[] };
  expect(seeded.fileNames.map((n) => path.resolve(watchDir(wt, "app"), n))).toEqual(files.map((f) => path.join(wt, f)));
});

test("a pass cut short on disk is passed over for the next", () => {
  const { main, wt } = trees();
  pass(main, ["src/a.ts"], 60);
  const torn = path.join(tmp, "torn");
  git(main, "worktree", "add", "-q", "--detach", torn, "HEAD");
  pass(torn, ["src/a.ts"], 1);
  fs.writeFileSync(buildInfoPath(watchDir(torn, "app")), "{");
  expect(seedBuildInfo(wt, "app")).toBe(main);
});

test("a pass that holds little of the program, or nothing, does not beat a fuller one with changes", () => {
  const { main, wt } = trees();
  const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
  for (const tree of [main, wt]) files.slice(1).forEach((f) => fs.writeFileSync(path.join(tree, f), "export const v = 1;\n"));
  fs.writeFileSync(path.join(main, "src/a.ts"), "export const a = 2;\n");
  pass(main, files, 60);
  for (const [name, held] of [["bare", ["src/a.ts"]], ["empty", []]] as const) {
    const tree = path.join(tmp, name);
    git(main, "worktree", "add", "-q", "--detach", tree, "HEAD");
    pass(tree, [...held], 1);
  }
  expect(seedBuildInfo(wt, "app")).toBe(main);
});

test("a pass by another TypeScript is no seed, since tsc discards it", () => {
  const { main, wt } = trees();
  const pkg = path.join(tmp, "typescript");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "5.9.3" }));
  fs.writeFileSync(path.join(pkg, "bin", "tsc"), "");
  const tsc = path.join(tmp, "tsc");
  fs.symlinkSync(path.join(pkg, "bin", "tsc"), tsc);
  pass(main, ["src/a.ts"], 1, "5.8.0");
  expect(seedBuildInfo(wt, "app", tsc)).toBeNull();
  pass(main, ["src/a.ts"], 1, "5.9.3");
  expect(seedBuildInfo(wt, "app", tsc)).toBe(main);
});
