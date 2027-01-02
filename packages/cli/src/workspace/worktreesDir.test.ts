// The ignore file beside a repository's worktrees: made with the first of them, left alone when the repository has one,
// and never seen by git, in the checkout or in a worktree.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import { acquireWorkspace } from "./lifecycle.js";

isolateCodecastDirEachTest("cast-worktrees-dir-");

let repo: string;
const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t.t", ...args], { encoding: "utf-8" }).trim();
const file = () => path.join(repo, ".codecast", ".gitignore");
const acquire = (name: string) => acquireWorkspace(repo, name, { skipHooks: true, skipPool: true, skipSetup: true, noPorts: true });

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktrees-dir-")));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

test("the first worktree brings a rule without a slash, which git does not show and does not carry into the worktree", async () => {
  const { workspace } = await acquire("one");
  const rules = fs.readFileSync(file(), "utf-8").split("\n").filter((l) => l && !l.startsWith("#"));
  expect(rules).toEqual(["worktrees/", ".gitignore"]);
  expect(git(repo, "status", "--short", "-uall")).not.toContain(".codecast/.gitignore");
  expect(git(repo, "check-ignore", path.join(".codecast", "worktrees", "one"))).toBe(".codecast/worktrees/one");
  fs.writeFileSync(path.join(workspace.path, "new.txt"), "x");
  expect(git(workspace.path, "status", "--short", "-uall")).toContain("?? new.txt");
});

test("a repository's own file stays as it is", async () => {
  fs.mkdirSync(path.join(repo, ".codecast"));
  fs.writeFileSync(file(), "mine\n");
  await acquire("one");
  expect(fs.readFileSync(file(), "utf-8")).toBe("mine\n");
});

test("the daemon's own way of making one, for a repository without a manifest, brings the rule too", async () => {
  const made = await createWorktreeLegacy(repo, "one", () => {});
  expect(made).toMatchObject({ worktreePath: path.join(repo, ".codecast", "worktrees", "one") });
  expect(fs.readFileSync(file(), "utf-8")).toContain("\nworktrees/\n");
});
