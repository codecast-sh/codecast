import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildClaudeResumeCommand, learnSessionFile, resetSessionFileIndexForTests } from "./daemon.js";
import { claudeProjectDirName } from "./projectPathResolver.js";

// A session that moved folders has two transcripts under one id, and the index holds either. A resume copied that one over
// the other without asking which was newer: jx7ez1e went back three days, seven times in one day (2026-12-26).

const SESSION = "5b0c7f0e-1d1b-4d0a-9d55-0f6f0b6d7a11";
const HOME = process.env.HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "resume-newer-copy-"));
const cwd = path.join(home, "app");
const own = path.join(home, ".claude", "projects", claudeProjectDirName(cwd), `${SESSION}.jsonl`);
const elsewhere = path.join(home, ".claude", "projects", "-old-worktree", `${SESSION}.jsonl`);

function write(file: string, permissionMode: string, text: string, at: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "user", cwd, permissionMode, message: { role: "user", content: text } }) + "\n");
  fs.utimesSync(file, new Date(at), new Date(at));
}
/** Resumes in `cwd` with the index holding the copy in the other folder. */
async function resume(): Promise<string> {
  learnSessionFile(SESSION, { path: elsewhere, agentType: "claude" });
  return (await buildClaudeResumeCommand({ sessionId: SESSION, cwd, jsonlPath: elsewhere, jsonlContent: "", config: null })).resumeCmd;
}

beforeEach(() => {
  process.env.HOME = home;
  fs.rmSync(path.join(home, ".claude"), { recursive: true, force: true });
  resetSessionFileIndexForTests();
});
afterAll(() => {
  process.env.HOME = HOME;
  resetSessionFileIndexForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

const DAY = 86_400_000, now = Date.now();

test("an old copy in another folder never replaces the session's own transcript, and its mode is not the one resumed", async () => {
  write(own, "auto", "three days on", now);
  write(elsewhere, "bypassPermissions", "old copy", now - 3 * DAY);
  const cmd = await resume();
  expect(fs.readFileSync(own, "utf8")).toContain("three days on");
  expect(cmd).toContain("--permission-mode auto");
});

test("a session that worked in the other folder last brings that transcript along", async () => {
  write(own, "auto", "before the move", now - 3 * DAY);
  write(elsewhere, "auto", "after the move", now);
  await resume();
  expect(fs.readFileSync(own, "utf8")).toContain("after the move");
});

test("a session with no transcript in the resume folder gets the one it has", async () => {
  write(elsewhere, "auto", "the only copy", now);
  await resume();
  expect(fs.readFileSync(own, "utf8")).toContain("the only copy");
});
