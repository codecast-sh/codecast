import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pruneWorktrees } from "./acquireLeftovers.js";

// A git that fails its first `fails` calls with `message`, so the moment another prune removes .git/worktrees is
// hit every time. land/prune.test.ts prunes for real, several at once.
let dir: string;
const realPath = process.env.PATH;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-race-")); });
afterEach(() => { process.env.PATH = realPath; fs.rmSync(dir, { recursive: true, force: true }); });

function fakeGit(fails: number, message: string): () => number {
  const calls = path.join(dir, "calls");
  fs.writeFileSync(calls, "");
  fs.writeFileSync(path.join(dir, "message"), message);
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\necho x >> "${calls}"\nif [ "$(wc -l < "${calls}")" -le ${fails} ]; then cat "${dir}/message" >&2; exit 128; fi\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${realPath}`;
  return () => fs.readFileSync(calls, "utf-8").split("\n").filter(Boolean).length;
}

test("a prune whose worktrees folder another prune just removed runs again", async () => {
  const calls = fakeGit(1, "fatal: Invalid path '/r/app/.git/worktrees': No such file or directory\n");
  await pruneWorktrees(dir);
  expect(calls()).toBe(2);
});

test("any other failure is reported at once, and one that never clears is reported in the end", async () => {
  const other = fakeGit(9, "fatal: not a git repository\n");
  await expect(pruneWorktrees(dir)).rejects.toThrow("not a git repository");
  expect(other()).toBe(1);
  const stuck = fakeGit(9, "fatal: Invalid path '/r/app/.git/worktrees/one': No such file or directory\n");
  await expect(pruneWorktrees(dir)).rejects.toThrow("Invalid path");
  expect(stuck()).toBe(5);
});
