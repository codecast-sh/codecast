import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { launchPathKeepReason } from "./launchPaths.js";
import { releaseTree } from "./worktreeGc.js";
import { pruneTree } from "./land/prune.js";
import type { TreeReport } from "./land/scan.js";
import { destroyWorkspace } from "./workspace/lifecycle.js";

let root: string;
let tree: string;
let saved: Record<string, string | undefined>;
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "launch-cleanup-"));
  saved = { CODECAST_DIR: process.env.CODECAST_DIR, CODECAST_CLAUDE_SDK_DIR: process.env.CODECAST_CLAUDE_SDK_DIR };
  process.env.CODECAST_DIR = path.join(root, "state");
  process.env.CODECAST_CLAUDE_SDK_DIR = path.join(root, "state", "claude-sdk");
  fs.mkdirSync(process.env.CODECAST_CLAUDE_SDK_DIR, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("commit", "-qm", "init", "--allow-empty");
  tree = path.join(root, ".codecast", "worktrees", "saved-start");
  git("worktree", "add", "-qb", "codecast/saved-start", tree);
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(root, { recursive: true, force: true });
});
function save(spec: object) {
  fs.writeFileSync(path.join(process.env.CODECAST_CLAUDE_SDK_DIR!, "conversations.json"), JSON.stringify({ conversation: { sessionId: "test-session", spec } }));
}

test("GC keeps a saved executable's folder even with no live process", async () => {
  save({ cwd: root, executable: path.join(tree, "claude") });
  await expect(releaseTree(root, tree)).rejects.toThrow("saved session executable");
  expect(fs.existsSync(tree)).toBe(true);
});
test("destroy keeps a saved executable's folder even with force, and says why", async () => {
  save({ cwd: root, executable: path.join(tree, "claude") });
  const lines: string[] = [];
  await expect(destroyWorkspace(root, "saved-start", { force: true, despiteRuns: true, say: s => lines.push(s), processes: async () => [] })).rejects.toThrow("saved session executable");
  expect(fs.existsSync(tree)).toBe(true);
  expect(lines.join("\n")).toContain("saved session executable");
}, 30_000);
test("a prune keeps a worktree without a workspace record that a saved session starts from", async () => {
  save({ cwd: root, executable: path.join(tree, "claude") });
  const report = { path: tree, repo: "repo", primary: false, files: [], branch: "codecast/saved-start", head: null } as unknown as TreeReport;
  expect((await pruneTree(report, root)).error).toContain("saved session executable");
  expect(fs.existsSync(tree)).toBe(true);
});
test("a session's own worktree is still released while its record is saved", async () => {
  save({ cwd: tree, executable: "/usr/bin/claude" });
  await releaseTree(root, tree);
  expect(fs.existsSync(tree)).toBe(false);
});
test("GC still releases an unused folder", async () => {
  save({ cwd: root, executable: "/usr/bin/claude" });
  await releaseTree(root, tree);
  expect(fs.existsSync(tree)).toBe(false);
});
test("a checkout reached through a symlink keeps the folder of a saved executable that is not there now, whichever name was saved", async () => {
  const link = `${root}-link`;
  fs.symlinkSync(root, link);
  const linked = path.join(link, path.relative(root, tree));
  try {
    for (const [asked, savedAt] of [[linked, tree], [tree, linked]]) {
      save({ cwd: root, executable: path.join(savedAt!, "claude") });
      expect(await launchPathKeepReason(asked!)).toBe("a saved session executable is in it");
    }
  } finally {
    fs.unlinkSync(link);
  }
});
