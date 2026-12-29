import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CLOCK_SKEW_MS, RECENT_WRITE_MS, TRAILING_ROWS_MS, createRemover, type FileDeps, type SessionInfo } from "./temporaryLocalFiles.js";
import { HELD_UUID, heldText } from "./test-helpers/heldTranscript.js";

// A link this machine only holds proves nothing: the file goes only for a link it knows (provenLink), and the proof is read again as the very last step before a file goes. Every agent directory is a temp dir.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-proven-"));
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
  fs.writeFileSync(file, heldText(file, OLD));
  fs.utimesSync(file, OLD, OLD);
  return file;
}
const transcript = (id = ID) => put(path.join(claude, "projects", "proj", `${id}.jsonl`));
const rollout = (id = ID) => put(path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`));
const deps = (extra: Partial<FileDeps> = {}): FileDeps => ({ deletes: () => true, localConversation: () => ({ conversation: CONV }), provenLink: () => "proven", claudeConfigDirs: () => [claude], codexHome: () => codex, isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false, ...extra });
/** What the tests mean by a tombstone with an expiry: the server holds a last message exactly where the old expiry-less-skew bound sat, unless the test names `last_message_at` itself (undefined included). */
const withLast = (info: SessionInfo): SessionInfo => (info.expired_at !== undefined && !("last_message_at" in info) ? { last_message_uuid: HELD_UUID, ...info, last_message_at: info.expired_at - CLOCK_SKEW_MS - TRAILING_ROWS_MS } : { last_message_uuid: HELD_UUID, ...info });
const remove = (extra: Partial<FileDeps> = {}, id = ID, info: SessionInfo = {}) => createRemover(deps(extra)).remove(id, withLast({ expired_at: Date.now() - RECENT_WRITE_MS, conversation_id: CONV, ...info }));

describe("a link the machine does not know", () => {
  test("leaves the files for good, whichever agent wrote them", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove({ provenLink: () => "none" });
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("never saw the id assigned") })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("a record of proven links that cannot be read waits and is tried again, and with no way to read it nothing is proven", async () => {
    const t = transcript();
    expect(await remove({ provenLink: () => "unreadable" })).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("proven-links.json") })]);
    expect(await remove({ provenLink: undefined })).toEqual([expect.objectContaining({ action: "left" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("is asked for the id and the conversation the machine's record names", async () => {
    transcript();
    const asked: string[][] = [];
    await remove({ provenLink: (id, conversation) => { asked.push([id, conversation]); return "proven"; } });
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

  test("a proof that is dropped during the slow checks leaves the Codex rollout, and a record that turns unreadable waits", async () => {
    const r = rollout();
    let proof: "proven" | "none" | "unreadable" = "proven";
    expect(await remove({ provenLink: () => proof, isHeld: async () => { proof = "none"; return false; } })).toEqual([expect.objectContaining({ agent: "codex", action: "left" })]);
    proof = "proven";
    expect(await remove({ provenLink: () => proof, isHeld: async () => { proof = "unreadable"; return false; } })).toEqual([expect.objectContaining({ agent: "codex", action: "busy" })]);
    expect(fs.existsSync(r)).toBe(true);
    proof = "proven";
    expect((await remove({ provenLink: () => proof })).map((o) => o.action)).toEqual(["deleted"]);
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
