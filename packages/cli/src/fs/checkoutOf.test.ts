import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { checkoutRootOf, gitInfoOf } from "./checkoutOf";

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "checkoutof-")));
  fs.mkdirSync(path.join(root, "app/.git/worktrees"), { recursive: true });
  fs.writeFileSync(path.join(root, "app/.git/HEAD"), "ref: refs/heads/main\n");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function worktree(name: string, pointer: string) {
  fs.mkdirSync(path.join(root, "app/.git/worktrees", name), { recursive: true });
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, ".git"), `gitdir: ${pointer}\n`);
  return path.join(root, name);
}

test("the pickers and the sync scope name the same checkout for an absolute pointer", async () => {
  const wt = worktree("app-abs", path.join(root, "app/.git/worktrees/app-abs"));
  expect(await gitInfoOf(wt)).toEqual({ repo: true, checkout: path.join(root, "app") });
  expect(checkoutRootOf(wt)?.root).toBe(path.join(root, "app"));
});

test("a relative pointer (worktree.useRelativePaths) resolves the same way in both", async () => {
  const wt = worktree("app-rel", "../app/.git/worktrees/app-rel");
  expect(await gitInfoOf(wt)).toEqual({ repo: true, checkout: path.join(root, "app") });
  expect(checkoutRootOf(wt)?.root).toBe(path.join(root, "app"));
});

test("a pointer left by a checkout that moved names the old path in both, so its rules keep covering it", async () => {
  const wt = worktree("app-stale", path.join(root, "gone/.git/worktrees/app-stale"));
  expect(await gitInfoOf(wt)).toEqual({ repo: true, checkout: path.join(root, "gone") });
  expect(checkoutRootOf(wt)?.root).toBe(path.join(root, "gone"));
});

test("a submodule's .git file is a repository with no checkout", async () => {
  fs.mkdirSync(path.join(root, "app/.git/modules/lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "app/lib"), { recursive: true });
  fs.writeFileSync(path.join(root, "app/lib/.git"), "gitdir: ../.git/modules/lib\n");
  expect(await gitInfoOf(path.join(root, "app/lib"))).toEqual({ repo: true });
});
