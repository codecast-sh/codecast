import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFileHeld, createIsRunning, createOpencodeRunning, type LivenessDeps, type LsofResult } from "./temporaryLiveness.js";
import { RECENT_WRITE_MS, createRemover } from "./temporaryLocalFiles.js";
import { HELD_UUID, heldText } from "./test-helpers/heldTranscript.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-liveness-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
const registry = path.join(scratch, "app-server-threads.json");

function check(deps: Partial<LivenessDeps> = {}) {
  return createIsRunning({ claudeAlive: () => false, psLines: async () => "", codexRegistryFile: () => registry, ...deps });
}
const register = (threadId: string) => fs.writeFileSync(registry, JSON.stringify({ "conversation-1": { threadId, updatedAt: Date.now() } }));

describe("the real running check", () => {
  test("a Claude process, or the id on a command line, counts", async () => {
    expect(await check({ claudeAlive: (id) => id === ID })(ID)).toBe(true);
    expect(await check({ psLines: async () => `codex resume ${ID}\nvim notes.md` })(ID)).toBe(true);
    expect(await check({ psLines: async () => "codex\nvim notes.md" })(ID)).toBe(false);
  });

  test("a Claude that registers while the last ps runs is seen: the registry is read again after ps answers", async () => {
    // Started from the picker or with --continue, so its arguments carry no id and only its registration says whose it is.
    let registered = false;
    fs.rmSync(registry, { force: true });
    expect(await check({ claudeAlive: () => registered, psLines: async () => { registered = true; return "1 0 0 /sbin/init\n99 1 1000 claude --continue\n"; } })(ID)).toBe(true);
    // A Codex thread the daemon records during ps is seen the same way.
    expect(await check({ psLines: async () => { register(ID); return ""; } })(ID)).toBe(true);
    fs.rmSync(registry, { force: true });
  });

  test("a Codex app-server thread the daemon holds counts though no process carries its id", async () => {
    fs.rmSync(registry, { force: true });
    expect(await check()(ID)).toBe(false);
    register(ID.toUpperCase());
    expect(await check()(ID)).toBe(true);
    register("99999999-8888-4777-8666-555555555555");
    expect(await check()(ID)).toBe(false);
  });

  test("a record that cannot be told is a thread the daemon may hold: anything but a missing file counts as running", async () => {
    register("99999999-8888-4777-8666-555555555555");
    expect(await check()(ID)).toBe(false);
    for (const broken of ["{ not json", "", "[]", "null", "\"text\"", "12", "{\"half\": {\"threadId\": "]) {
      fs.writeFileSync(registry, broken);
      expect(await check()(ID)).toBe(true);
    }
    // A record that is a directory cannot be read: EISDIR, not "missing".
    fs.rmSync(registry, { force: true });
    fs.mkdirSync(registry);
    try { expect(await check()(ID)).toBe(true); } finally { fs.rmSync(registry, { recursive: true }); }
    // Only a file that is not there holds no thread.
    expect(await check()(ID)).toBe(false);
    // A readable record whose entries all name a thread, none of them ours, holds none of ours.
    fs.writeFileSync(registry, JSON.stringify({ c: { threadId: "99999999-8888-4777-8666-555555555555" }, d: { threadId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", updatedAt: 1 } }));
    expect(await check()(ID)).toBe(false);
    // An entry that names no thread (missing, null, a number or an empty one) may be any session's: unknown, so running.
    for (const entry of [null, { updatedAt: 1 }, { threadId: 5 }, "text", 7]) {
      fs.writeFileSync(registry, JSON.stringify({ c: { threadId: "99999999-8888-4777-8666-555555555555" }, a: entry }));
      expect(await check()(ID)).toBe(true);
    }
  });

  test("a Codex rollout of a registered thread is waited on by the cleanup, and goes once the thread is dropped", async () => {
    const codex = path.join(scratch, "codex-home");
    const file = path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, heldText(file, Date.now() - 2 * RECENT_WRITE_MS));
    const old = new Date(Date.now() - 2 * RECENT_WRITE_MS);
    fs.utimesSync(file, old, old);
    const remover = () => createRemover({ deletes: () => true, localConversation: () => ({ conversation: "conv-purged" }), provenLink: () => "proven", claudeConfigDirs: () => [], codexHome: () => codex, isRunning: check(), isHeld: async () => false, opencodeRunning: async () => false, now: () => Date.now() });
    register(ID);
    const info = { expired_at: Date.now() - RECENT_WRITE_MS, last_message_at: Date.now() - 1.5 * RECENT_WRITE_MS, last_message_uuid: HELD_UUID, conversation_id: "conv-purged" };
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(registry);
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ agent: "codex", action: "deleted" })]);
  });
});

describe("a `ps` that failed knows nothing", () => {
  test("no answer from ps counts as running, so the session is tried again later", async () => {
    expect(await check({ psLines: async () => null })(ID)).toBe(true);
    expect(await createOpencodeRunning({ psLines: async () => null })()).toBe(true);
  });

  test("the cleanup waits on a session while ps fails, and deletes once ps answers", async () => {
    const codex = path.join(scratch, "codex-ps");
    const file = path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, heldText(file, Date.now() - 2 * RECENT_WRITE_MS));
    const old = new Date(Date.now() - 2 * RECENT_WRITE_MS);
    fs.utimesSync(file, old, old);
    fs.rmSync(registry, { force: true });
    let ps: string | null = null;
    const remover = () => createRemover({ deletes: () => true, localConversation: () => ({ conversation: "conv-purged" }), provenLink: () => "proven", claudeConfigDirs: () => [], codexHome: () => codex, isRunning: check({ psLines: async () => ps }), isHeld: async () => false, opencodeRunning: async () => false });
    const info = { expired_at: Date.now() - RECENT_WRITE_MS, last_message_at: Date.now() - 1.5 * RECENT_WRITE_MS, last_message_uuid: HELD_UUID, conversation_id: "conv-purged" };
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(file)).toBe(true);
    ps = "vim notes.md";
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ action: "deleted" })]);
  });
});

describe("an OpenCode process", () => {
  const running = async (lines: string) => createOpencodeRunning({ psLines: async () => lines })();
  test("opencode anywhere in a process line counts, in any case: its args never carry a session id", async () => {
    expect(await running("/usr/local/bin/opencode\nvim notes.md")).toBe(true);
    expect(await running("opencode --port 4096")).toBe(true);
    expect(await running("/home/u/.opencode/bin/opencode run x")).toBe(true);
    // The desktop app, a wrapper and a hidden folder carry the name in other shapes. Not telling them apart is the safe side.
    for (const line of ["/Applications/OpenCode.app/Contents/MacOS/OpenCode", "node /usr/lib/opencode-cli/bin.js serve", "/opt/.opencode/bin/oc", "OPENCODE_SERVER=1 bun run", "node /srv/opencoder.js"]) expect(await running(`vim notes.md\n${line}`)).toBe(true);
  });

  test("a machine with no such process is free, and a failed ps is not", async () => {
    expect(await running("vim notes.md\nnode /srv/server.js\n/usr/bin/zsh")).toBe(false);
    expect(await createOpencodeRunning({ psLines: async () => null })()).toBe(true);
  });
});

describe("a process that holds the file open", () => {
  const held = (r: Partial<LsofResult> | Error) => createFileHeld(async () => { if (r instanceof Error) throw r; return { code: 1, stdout: "", stderr: "", ...r }; })("/x");

  test("a pid on stdout holds it, exit 1 with nothing printed frees it", async () => {
    expect(await held({ code: 0, stdout: "4242\n" })).toBe(true);
    expect(await held({ code: 1 })).toBe(false);
  });

  test("anything else is unknown and counts as held: a missing lsof, a timeout, a kill, an error message, another exit code", async () => {
    expect(await held({ code: null })).toBe(true);
    expect(await held({ code: 1, stderr: "lsof: status error on /x: No such file or directory" })).toBe(true);
    expect(await held({ code: 1, stdout: "4242\n" })).toBe(true);
    expect(await held({ code: 2 })).toBe(true);
    expect(await held(Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" }))).toBe(true);
  });

  test("a Codex TUI resumed from the picker has no id in its args and is not in the app-server record, yet its open rollout holds the file back", async () => {
    const codex = path.join(scratch, "codex-picker");
    const file = path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, heldText(file, Date.now() - 2 * RECENT_WRITE_MS));
    const old = new Date(Date.now() - 2 * RECENT_WRITE_MS);
    fs.utimesSync(file, old, old);
    fs.rmSync(registry, { force: true });
    let lsof: LsofResult = { code: 0, stdout: "31337\n", stderr: "" };
    const asked: string[] = [];
    const remover = () => createRemover({ deletes: () => true, localConversation: () => ({ conversation: "conv-purged" }), provenLink: () => "proven", claudeConfigDirs: () => [], codexHome: () => codex, isRunning: check({ psLines: async () => "codex\nvim notes.md" }), isHeld: createFileHeld(async (f) => (asked.push(f), lsof)), opencodeRunning: async () => false });
    const info = { expired_at: Date.now() - RECENT_WRITE_MS, last_message_at: Date.now() - 1.5 * RECENT_WRITE_MS, last_message_uuid: HELD_UUID, conversation_id: "conv-purged" };
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ action: "busy" })]);
    lsof = { code: null, stdout: "", stderr: "" }; // lsof is not installed
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(file)).toBe(true);
    lsof = { code: 1, stdout: "", stderr: "" };
    expect(await remover().remove(ID, info)).toEqual([expect.objectContaining({ action: "deleted" })]);
    expect(asked.every((f) => f === file)).toBe(true);
  });
});
