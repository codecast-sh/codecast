import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { awaitRecentSessionFile, buildClaudeResumeCommand, findSessionFile, learnSessionFile, newestSessionFile, placeTranscriptForResume, primeSessionFileIndexAtBoot, resetSessionFileIndexForTests } from "./daemon.js";
import { claudeProjectDirName } from "./projectPathResolver.js";

// A session that moved folders has a transcript in each under one id, and the index holds whichever its walk met first.
// Each case runs with every copy in turn as the one the index holds, so none depends on the order of a directory read.

const SESSION = "5b0c7f0e-1d1b-4d0a-9d55-0f6f0b6d7a11";
const HOME = process.env.HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "resume-newer-copy-"));
const DAY = 86_400_000, now = Date.now();
const A = path.join(home, "app"), B = path.join(home, "old-worktree"), C = path.join(home, "new-worktree");
const transcript = (cwd: string) => path.join(home, ".claude", "projects", claudeProjectDirName(cwd), `${SESSION}.jsonl`);
const text = (cwd: string) => fs.readFileSync(transcript(cwd), "utf8");

function write(cwd: string, permissionMode: string, content: string, at: number) {
  fs.mkdirSync(path.dirname(transcript(cwd)), { recursive: true });
  fs.writeFileSync(transcript(cwd), JSON.stringify({ type: "user", cwd, permissionMode, message: { role: "user", content } }) + "\n");
  fs.utimesSync(transcript(cwd), new Date(at), new Date(at));
}
/** The index is built, then holds `cwd`'s copy, as when its walk met that one first. */
function indexHolds(cwd: string) {
  expect(findSessionFile(SESSION)).not.toBeNull();
  learnSessionFile(SESSION, { path: transcript(cwd), agentType: "claude" });
}
/** A resume in `cwd`, from the transcript a resume path looks up. */
const resume = async (cwd: string) =>
  (await buildClaudeResumeCommand({ sessionId: SESSION, cwd, jsonlPath: findSessionFile(SESSION)!.path, jsonlContent: "", config: null })).resumeCmd;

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

describe.each([["its own copy", A], ["the old copy", B]])("two copies, the index holding %s", (_, held) => {
  test("the lookup every resume path reads the folder from answers with the newer one", () => {
    write(A, "auto", "three days on", now);
    write(B, "bypassPermissions", "old copy", now - 3 * DAY);
    indexHolds(held);
    expect(findSessionFile(SESSION)?.path).toBe(transcript(A));
    expect(findSessionFile(SESSION, { staleOk: true })?.path).toBe(transcript(A));
  });

  test("an old copy never replaces the session's own, and its mode is not the one resumed", async () => {
    write(A, "auto", "three days on", now);
    write(B, "bypassPermissions", "old copy", now - 3 * DAY);
    indexHolds(held);
    expect(await resume(A)).toContain("--permission-mode auto");
    expect(text(A)).toContain("three days on");
  });

  test("a session that worked in the other folder last brings that transcript along", async () => {
    write(A, "auto", "before the move", now - 3 * DAY);
    write(B, "auto", "after the move", now);
    indexHolds(held);
    await resume(A);
    expect(text(A)).toContain("after the move");
  });
});

test.each([["the newest", A], ["the old", B]])("a resume in a third folder takes the newest copy, and going back loses nothing (index holding %s)", async (_, held) => {
  write(A, "auto", "three days on", now - DAY);
  write(B, "auto", "old copy", now - 4 * DAY);
  indexHolds(held);
  await resume(C);
  expect(text(C)).toContain("three days on");
  // The copy is as old as what it holds, so the folder the session writes in next is the newest again.
  expect(fs.statSync(transcript(C)).mtimeMs).toBeLessThan(now - DAY + 1000);
  fs.appendFileSync(transcript(A), JSON.stringify({ type: "user", cwd: A, permissionMode: "auto", message: { role: "user", content: "back home" } }) + "\n");
  indexHolds(C);
  await resume(A);
  expect(text(A)).toContain("back home");
});

test("a copy that is gone is no candidate", () => {
  write(A, "auto", "old", now - DAY);
  write(B, "auto", "new", now);
  indexHolds(A);
  expect(findSessionFile(SESSION)?.path).toBe(transcript(B));
  fs.rmSync(transcript(B));
  expect(findSessionFile(SESSION)?.path).toBe(transcript(A));
});

test("a session with one transcript, in another folder, gets it", async () => {
  write(B, "auto", "the only copy", now);
  await resume(A);
  expect(text(A)).toContain("the only copy");
});

/** A copy that writes the first bytes, then fails, as on a full disk. */
async function withFailingCopy(run: () => Promise<void>) {
  const copy = spyOn(fs, "copyFileSync").mockImplementation((from, to) => {
    fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 20));
    throw new Error("ENOSPC: no space left on device");
  });
  try { await run(); } finally { copy.mockRestore(); }
}

test("a copy that fails partway leaves nothing behind, and the full transcript stays the one resumed", async () => {
  write(A, "auto", "three days on", now - DAY);
  await withFailingCopy(async () => { await resume(C); });
  expect(fs.readdirSync(path.dirname(transcript(C)))).toEqual([]);
  expect(findSessionFile(SESSION)?.path).toBe(transcript(A));
  await resume(C);
  expect(text(C)).toContain("three days on");
  await resume(A);
  expect(text(A)).toContain("three days on");
});

test("a failed copy over an older transcript stops the resume, which would run on that one", async () => {
  write(A, "auto", "three days on", now);
  write(B, "auto", "old copy", now - 3 * DAY);
  await withFailingCopy(async () => { await expect(resume(B)).rejects.toThrow("ENOSPC"); });
  expect(text(B)).toContain("old copy");
  expect(fs.readdirSync(path.dirname(transcript(B)))).toEqual([path.basename(transcript(B))]);
});

test("while the first walk still runs, a resume knows every copy, and only the old one was met", async () => {
  write(A, "auto", "three days on", now);
  write(B, "auto", "old copy", now - 3 * DAY);
  const warm = primeSessionFileIndexAtBoot();
  let finished = false;
  void warm.then(() => { finished = true; });
  try {
    learnSessionFile(SESSION, { path: transcript(B), agentType: "claude" });
    expect((await awaitRecentSessionFile(SESSION))?.path).toBe(transcript(B));
    expect(finished).toBe(false);
    // What autoResumeSessionInner asks before it reads the folder from the transcript.
    expect(newestSessionFile(SESSION)?.path).toBe(transcript(A));
    expect((await awaitRecentSessionFile(SESSION))?.path).toBe(transcript(A));
  } finally { await warm; }
});

test("every resume path, and an account switch's queue, asks the disk before the index", () => {
  const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  for (const at of ["async function autoResumeSessionInner(", "async function switchConversationBackend(", "    prepareLaunch: async (sessionId) =>", "    buildLine: async (sessionId, cwd) =>", "    transcriptExists: (sessionId, cwd, agent) =>", "function switchParkOf("]) {
    const body = src.slice(src.indexOf(at));
    expect(body.indexOf("newestSessionFile(")).toBeGreaterThan(0);
    expect(body.indexOf("newestSessionFile(")).toBeLessThan(body.search(/awaitRecentSessionFile\(|[^t]findSessionFile\(sessionId\)|claudeTranscriptFor\(/));
  }
});

test("a session another agent runs is not answered with a Claude transcript of the same id", () => {
  write(A, "auto", "from before the switch", now);
  expect(findSessionFile(SESSION)).not.toBeNull();
  learnSessionFile(SESSION, { path: path.join(home, "grok.jsonl"), agentType: "grok" });
  expect(newestSessionFile(SESSION)).toBeNull();
});

test("a profile's session gets the newest copy in the profile's own project dir", () => {
  write(A, "auto", "three days on", now);
  const into = path.join(home, "profile", "projects");
  const placed = path.join(into, claudeProjectDirName(A), `${SESSION}.jsonl`);
  expect(placeTranscriptForResume(SESSION, A, into)).toBe(placed);
  expect(fs.readFileSync(placed, "utf8")).toContain("three days on");
});
