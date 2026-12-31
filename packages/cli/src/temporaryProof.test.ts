import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CLOCK_SKEW_MS, RECENT_WRITE_MS, TRAILING_ROWS_MS, createRemover, type FileDeps, type SessionInfo } from "./temporaryLocalFiles.js";
import { HELD_UUID, heldText } from "./test-helpers/heldTranscript.js";

// A file goes only with proof it is the deleted session's own (the machine's record of which conversation each session id synced into must
// name the conversation the server purged), and the running check is asked again after lsof. Every agent directory is a temp dir. No agent runs.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-proof-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
/** The conversation the server purged, and the one this machine's own record links every id to unless a test says otherwise. */
const CONV = "conv-purged";
const OLD = new Date(Date.now() - 2 * RECENT_WRITE_MS);

let n = 0;
let world: { claude: string; codex: string };
beforeEach(() => {
  const root = path.join(scratch, `w${n++}`);
  world = { claude: path.join(root, ".claude"), codex: path.join(root, ".codex") };
  for (const dir of [path.join(world.claude, "projects", "proj"), path.join(world.codex, "sessions", "2026", "12", "21")]) fs.mkdirSync(dir, { recursive: true });
});

function put(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, heldText(file, OLD));
  fs.utimesSync(file, OLD, OLD);
  return file;
}
const transcript = (id = ID) => put(path.join(world.claude, "projects", "proj", `${id}.jsonl`));
const rollout = (id = ID) => put(path.join(world.codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`));
const deps = (extra: Partial<FileDeps> = {}): FileDeps => ({ deletes: () => true, localConversation: () => ({ conversation: CONV }), provenLink: () => "proven", claudeConfigDirs: () => [world.claude], codexHome: () => world.codex, isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false, ...extra });
/** A session that expired after its files were last written (they are 20 minutes old), the way a recorded tombstone says so. */
/** What the tests mean by a tombstone with an expiry: the server holds a last message exactly where the old expiry-less-skew bound sat, unless the test names `last_message_at` itself (undefined included). */
const withLast = (info: SessionInfo): SessionInfo => (info.expired_at !== undefined && !("last_message_at" in info) ? { last_message_uuid: HELD_UUID, ...info, last_message_at: info.expired_at - CLOCK_SKEW_MS - TRAILING_ROWS_MS } : { last_message_uuid: HELD_UUID, ...info });
const remove = (id: string, extra: Partial<FileDeps> = {}, info: SessionInfo = {}) => createRemover(deps(extra)).remove(id, withLast({ expired_at: Date.now() - RECENT_WRITE_MS, conversation_id: CONV, ...info }));

describe("a file goes only with proof it is the deleted session's own, and a missing answer leaves it", () => {
  const proof = (conversation: string | null | "unreadable") => ({ localConversation: () => (conversation === "unreadable" ? ("unreadable" as const) : { conversation }) });

  test("the machine's record names the same conversation the server purged: the files go", async () => {
    transcript();
    rollout();
    expect((await remove(ID, proof(CONV))).map((o) => o.action).sort()).toEqual(["deleted", "deleted"]);
  });

  test("the record links the id to another conversation (a kept or ordinary one took it): the files stay, for good", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove(ID, proof("conv-kept"));
    expect(out.map((o) => `${o.agent}:${o.action}`)).toEqual(["unknown:left"]);
    expect(out[0].reason).toContain("another conversation");
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("the record has no entry for the id: the files stay, for good", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove(ID, proof(null));
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("no entry") })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("the record cannot be read: the session waits and is tried again", async () => {
    const t = transcript();
    expect(await remove(ID, proof("unreadable"))).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("conversations.json") })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("the server named no conversation (a tombstone from before it did): the files stay", async () => {
    const t = transcript();
    const out = await remove(ID, proof(CONV), { conversation_id: undefined });
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("names no conversation") })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a machine with no way to read the record proves nothing", async () => {
    const t = transcript();
    expect(await remove(ID, { localConversation: undefined })).toEqual([expect.objectContaining({ action: "left" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("an id with no file here is nothing to prove, whatever the record says", async () => {
    expect(await remove(ID, proof("conv-kept"))).toEqual([]);
    expect(await remove(ID, proof("unreadable"))).toEqual([]);
  });

  test("an unreadable folder still waits before the proof is asked", async () => {
    expect(await remove(ID, { ...proof("conv-kept"), claudeDirsUnreadable: () => true })).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("config dir") })]);
  });
});

describe("a Claude that starts while lsof runs", () => {
  test("is seen by the running check asked again after lsof, and the transcript stays", async () => {
    const t = transcript();
    let asks = 0;
    // Not running when the session is first looked at and before lsof, running once lsof has answered (`claude --resume <id>` started in the meantime).
    const out = await remove(ID, { isRunning: () => ++asks >= 3, isHeld: async () => false });
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "busy", reason: expect.stringContaining("started while the file was checked") })]);
    expect(asks).toBe(3);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a running check that fails after lsof counts as running", async () => {
    const t = transcript();
    let asks = 0;
    const out = await remove(ID, { isRunning: () => { if (++asks === 3) throw new Error("ps failed"); return false; } });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });
});
