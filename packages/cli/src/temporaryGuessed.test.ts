import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RECENT_WRITE_MS, createRemover, type FileDeps, type SessionInfo } from "./temporaryLocalFiles.js";

// A link this machine only guessed proves nothing, and the proof is read again as the very last step before a file goes. Every agent directory is a temp dir.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-guessed-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
const CONV = "conv-purged";
const OLD = new Date(Date.now() - 2 * RECENT_WRITE_MS);

let n = 0;
let claude = "";
let codex = "";
beforeEach(() => {
  const root = path.join(scratch, `w${n++}`);
  claude = path.join(root, ".claude");
  codex = path.join(root, ".codex");
  fs.mkdirSync(path.join(claude, "projects", "proj"), { recursive: true });
  fs.mkdirSync(path.join(codex, "sessions", "2026", "12", "21"), { recursive: true });
});
function put(file: string): string {
  fs.writeFileSync(file, "{}\n");
  fs.utimesSync(file, OLD, OLD);
  return file;
}
const transcript = (id = ID) => put(path.join(claude, "projects", "proj", `${id}.jsonl`));
const rollout = (id = ID) => put(path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`));
const deps = (extra: Partial<FileDeps> = {}): FileDeps => ({ localConversation: () => ({ conversation: CONV }), guessedLink: () => "none", claudeConfigDirs: () => [claude], codexHome: () => codex, isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false, ...extra });
const remove = (extra: Partial<FileDeps> = {}, id = ID, info: SessionInfo = {}) => createRemover(deps(extra)).remove(id, { expired_at: Date.now() - RECENT_WRITE_MS, conversation_id: CONV, ...info });

describe("a link the machine only guessed", () => {
  test("leaves the files for good, whichever agent wrote them", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove({ guessedLink: () => "guessed" });
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("on a guess") })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("a record of guesses that cannot be read waits and is tried again, and with no way to read it nothing is proven", async () => {
    const t = transcript();
    expect(await remove({ guessedLink: () => "unreadable" })).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("guessed") })]);
    expect(await remove({ guessedLink: undefined })).toEqual([expect.objectContaining({ action: "left" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("is asked for the id and the conversation the machine's record names", async () => {
    transcript();
    const asked: string[][] = [];
    await remove({ guessedLink: (id, conversation) => { asked.push([id, conversation]); return "none"; } });
    expect(asked[0]).toEqual([ID, CONV]);
  });
});

describe("the proof is read again right before the file goes", () => {
  test("a link that changes to a kept conversation while lsof runs leaves the file", async () => {
    const t = transcript();
    let owner = CONV;
    const out = await remove({ localConversation: () => ({ conversation: owner }), isHeld: async () => { owner = "conv-kept"; return false; } });
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "left", reason: expect.stringContaining("another conversation") })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a guess recorded during the slow checks leaves the Codex rollout, and a record that turns unreadable waits", async () => {
    const r = rollout();
    let guess: "none" | "guessed" | "unreadable" = "none";
    expect(await remove({ guessedLink: () => guess, isHeld: async () => { guess = "guessed"; return false; } })).toEqual([expect.objectContaining({ agent: "codex", action: "left" })]);
    guess = "none";
    expect(await remove({ guessedLink: () => guess, isHeld: async () => { guess = "unreadable"; return false; } })).toEqual([expect.objectContaining({ agent: "codex", action: "busy" })]);
    expect(fs.existsSync(r)).toBe(true);
    guess = "none";
    expect((await remove({ guessedLink: () => guess })).map((o) => o.action)).toEqual(["deleted"]);
  });
});

describe("an id that is not in lower case", () => {
  test("is refused, and the lower-case rollout of the same uuid stays", async () => {
    const lower = "abcdef11-2222-4333-8444-555555555555";
    const r = rollout(lower);
    const t = transcript(lower.toUpperCase());
    const out = await remove({}, lower.toUpperCase());
    expect(out).toEqual([expect.objectContaining({ action: "refused", reason: expect.stringContaining("lower case") })]);
    expect(fs.existsSync(r) && fs.existsSync(t)).toBe(true);
    // The id in lower case, with the same record, goes.
    expect((await remove({}, lower)).map((o) => o.action)).toContain("deleted");
  });
});
