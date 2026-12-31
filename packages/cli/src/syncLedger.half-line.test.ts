import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs.js";
import { findStaleCodexSessionFiles, findStaleSessionFiles } from "./daemon.js";
import { setPosition } from "./positionTracker.js";
import { endsMidLine, findUnsyncedFiles, findUnsyncedFilesAsync, markSynced } from "./syncLedger.js";

// Sessions 0c1f7b9d and effe61f0 (2026-12-25): Claude was killed while writing,
// so each transcript ended in half a line that no pass can consume. The daemon
// reported both as "Sync stuck" every hour and synced them again every 5 minutes.

const WHOLE = '{"type":"user"}\n';
const HALF = '{"type":"cost-state","totalDuration":87953659,"startTime"';
let home: string;
const prior = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "half-line-"));
  process.env.HOME = home;
  process.env.CODECAST_DIR = path.join(home, ".codecast");
  resetClaudeConfigDirsCache();
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetClaudeConfigDirsCache();
  fs.rmSync(home, { recursive: true, force: true });
});

function write(rel: string, content: string): string {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test("a Claude transcript cut mid-line owes nothing until its line is finished", async () => {
  const root = path.join(home, ".claude", "projects");
  const file = write(".claude/projects/-proj/0c1f7b9d-5527-4d21-a97d-3b659e3e7cf2.jsonl", WHOLE + HALF);
  markSynced(file, WHOLE.length, 1);

  expect(findUnsyncedFiles(root)).toEqual([]);
  expect(await findUnsyncedFilesAsync(root)).toEqual([]);
  expect(await findStaleSessionFiles()).toEqual([]);

  // A resumed agent appends after the half line, and the rest is owed again.
  fs.appendFileSync(file, "\n" + WHOLE);
  expect(findUnsyncedFiles(root)).toEqual([file]);
  expect(await findUnsyncedFilesAsync(root)).toEqual([file]);
  expect(await findStaleSessionFiles()).toEqual([file]);
});

test("a Codex transcript cut mid-line is not stale either", async () => {
  const file = write(".codex/sessions/2026/12/25/rollout-0c1f7b9d-5527-4d21-a97d-3b659e3e7cf2.jsonl", WHOLE + HALF);
  setPosition(file, WHOLE.length);
  expect(await findStaleCodexSessionFiles()).toEqual([]);
  fs.appendFileSync(file, "\n");
  expect(await findStaleCodexSessionFiles()).toEqual([file]);
});

test("a newline past the first read window still counts", () => {
  const file = write("long.jsonl", "x".repeat(200_000));
  expect(endsMidLine(file, 0, 200_000)).toBe(true);
  fs.appendFileSync(file, "\n");
  expect(endsMidLine(file, 0, 200_001)).toBe(false);
  expect(endsMidLine(file, 200_001, 200_001)).toBe(false);
  expect(endsMidLine(path.join(home, "gone.jsonl"), 0, 10)).toBe(false);
});
