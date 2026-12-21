// A session the watcher finds in a profile's own store has its profile recorded on the conversation row, so the
// server's rules and the web answer as the daemon does. Not for the machine's own sessions, nor for a profile
// seeded with a copy of the machine store. An older server that lacks the function changes nothing for the sync.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processOpencodeSession, setActiveConfigForTests } from "./daemon.js";
import * as storage from "./opencodeStorage.js";
import { opencodeDbPath, registerOpencodeStore, registeredOpencodeStores, unregisterOpencodeStore } from "./opencodeStorage.js";
import { opencodeProfileDbPath } from "./opencodeProfileStores.js";
import { noteOpencodeProfileOfMessage, resetOpencodeVersionProbeForTests } from "./opencodeProfileLaunch.js";
import { resetOpencodeStoreProfileForTests } from "./opencodeStoreProfile.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { strictStub } from "./test-helpers/strictStub.js";

const AT = Date.parse("2026-09-05T12:00:00.000Z");
const isolated = isolateCodecastDir("oc-store-profile-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "oc-store-profile-"));
const previousHome = process.env.HOME;
let seq = 0;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
beforeEach(() => {
  setActiveConfigForTests({ sync_mode: "all" });
  resetOpencodeStoreProfileForTests();
  resetOpencodeVersionProbeForTests();
});
afterEach(() => {
  setActiveConfigForTests(null);
  for (const [dbPath] of registeredOpencodeStores()) unregisterOpencodeStore(dbPath);
});
afterAll(() => {
  process.env.HOME = previousHome;
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const queue = strictStub<RetryQueue>("RetryQueue", {
  getPendingOperations: () => [],
  hasPendingConversation: () => false,
  add: () => "queued",
});

type Recorded = [conversationId: string, profile: string, model: string | undefined];

/** A server that accepts everything. `record` answers the profile call: the default accepts, a function may throw. */
function server(record: (call: Recorded) => void = () => {}): { syncService: SyncService; recorded: Recorded[] } {
  const recorded: Recorded[] = [];
  const syncService = new Proxy({} as SyncService, {
    get: (_target, method) => {
      if (typeof method === "symbol" || method === "then") return undefined;
      if (method === "recordOpencodeStoreProfile") {
        return async (conversationId: string, profile: string, model?: string) => {
          recorded.push([conversationId, profile, model]);
          record([conversationId, profile, model]);
        };
      }
      return async () => (method === "createConversation" ? `conv-${seq}` : undefined);
    },
  });
  return { syncService, recorded };
}

function seed(file: string, sessionId: string, cwd = "/repo"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run("CREATE TABLE IF NOT EXISTS session(id TEXT,directory TEXT,title TEXT,version TEXT,project_id TEXT,slug TEXT,time_created INTEGER,time_updated INTEGER,parent_id TEXT,agent TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS message(id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT)");
  db.run("INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?)", [sessionId, cwd, "t", "1", "project", "slug", AT, AT, null, null]);
  db.run("INSERT INTO message VALUES(?,?,?,?,?)", ["m1", sessionId, AT, AT, JSON.stringify({ id: "m1", sessionID: sessionId, role: "user", time: { created: AT } })]);
  db.run("INSERT INTO part VALUES(?,?,?,?,?,?)", ["p1", "m1", sessionId, AT, AT, JSON.stringify({ id: "p1", messageID: "m1", sessionID: sessionId, type: "text", text: "Add a retry." })]);
  db.close();
}

const newId = (): string => `ses_prof${++seq}`;

/** One pass. The daemon sends the profile without making the pass wait, so this waits for that send: the module it
 *  loads on demand, then the rest of its microtasks. */
async function pass(sessionId: string, syncService: SyncService, store: string, cache: Record<string, string> = {}): Promise<void> {
  await processOpencodeSession(sessionId, syncService, "user", undefined, cache, queue, {}, {}, () => {}, store);
  await import("./opencodeStoreProfile.js");
  await new Promise((resolve) => setImmediate(resolve));
}

test("a session found in a profile's store has its profile recorded on its conversation", async () => {
  const id = newId();
  const work = opencodeProfileDbPath("work");
  seed(work, id);
  registerOpencodeStore(work, "work");
  const s = server();
  await pass(id, s.syncService, work);
  expect(s.recorded).toEqual([[`conv-${seq}`, "work", undefined]]);
});

test("a session of the machine's own store records nothing", async () => {
  const id = newId();
  seed(opencodeDbPath(), id);
  registerOpencodeStore(opencodeProfileDbPath("work"), "work");
  const s = server();
  await pass(id, s.syncService, opencodeDbPath());
  expect(s.recorded).toEqual([]);
});

test("a profile seeded with a copy of the machine store: the machine's session records nothing", async () => {
  const id = newId();
  const work = opencodeProfileDbPath("work");
  seed(opencodeDbPath(), id);
  seed(work, id);
  registerOpencodeStore(work, "work");
  const s = server();
  await pass(id, s.syncService, work);
  expect(s.recorded).toEqual([]);
});

test("a machine with no profile store records nothing", async () => {
  const id = newId();
  seed(opencodeDbPath(), id);
  const s = server();
  await pass(id, s.syncService, opencodeDbPath());
  expect(s.recorded).toEqual([]);
});

test("a repeat pass of the same conversation sends it once, and a new conversation sends its own", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  const s = server();
  const first = newId();
  seed(work, first);
  const cache: Record<string, string> = {};
  await pass(first, s.syncService, work, cache);
  await pass(first, s.syncService, work, cache);
  expect(s.recorded).toHaveLength(1);
  const second = newId();
  seed(work, second);
  await pass(second, s.syncService, work, cache);
  expect(s.recorded.map((r) => r[0])).toEqual([`conv-${seq - 1}`, `conv-${seq}`]);
});

test("the model a start carried for the same profile goes along, another profile's does not", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  const s = server();
  const a = newId();
  seed(work, a);
  noteOpencodeProfileOfMessage(`conv-${seq}`, { conversation_opencode_profile: "work", conversation_opencode_profile_model: "opencode-go/kimi-k2.6" });
  await pass(a, s.syncService, work);
  const b = newId();
  seed(work, b);
  noteOpencodeProfileOfMessage(`conv-${seq}`, { conversation_opencode_profile: "go", conversation_opencode_profile_model: "opencode-go/kimi-k2.6" });
  await pass(b, s.syncService, work);
  expect(s.recorded.map((r) => [r[1], r[2]])).toEqual([["work", "opencode-go/kimi-k2.6"], ["work", undefined]]);
});

test("a server without the function: the session still syncs, the call is not repeated, and a refusal does not break the pass", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  const s = server(() => { throw new Error("Could not find public function for 'conversations:recordOpencodeStoreProfile'"); });
  const a = newId();
  seed(work, a);
  await pass(a, s.syncService, work);
  const b = newId();
  seed(work, b);
  await pass(b, s.syncService, work);
  expect(s.recorded).toHaveLength(1);
});

test("a transient failure is not remembered: the next pass tells the server again", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  let fail = true;
  const s = server(() => { if (fail) throw new Error("fetch failed"); });
  const id = newId();
  seed(work, id);
  const cache: Record<string, string> = {};
  await pass(id, s.syncService, work, cache);
  fail = false;
  await pass(id, s.syncService, work, cache);
  await pass(id, s.syncService, work, cache);
  expect(s.recorded).toHaveLength(2);
});

test("a refusal by the server's function is remembered like a success: the same conversation is not sent again", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  const s = server(() => { throw new Error("[Request ID: x] Server Error\nUncaught Error: OpenCode profiles are for OpenCode sessions"); });
  const id = newId();
  seed(work, id);
  const cache: Record<string, string> = {};
  await pass(id, s.syncService, work, cache);
  await pass(id, s.syncService, work, cache);
  expect(s.recorded).toHaveLength(1);
});

test("a rejected token and an Unauthorized answer are not remembered: the next pass sends again", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  const failures = ["[Request ID: x] Server Error\nUncaught Error: Unauthorized", "[Request ID: x] Server Error\nUncaught Error: Invalid token", "fetch failed"];
  for (const failure of failures) {
    const s = server(() => { throw new Error(failure); });
    const id = newId();
    seed(work, id);
    const cache: Record<string, string> = {};
    await pass(id, s.syncService, work, cache);
    await pass(id, s.syncService, work, cache);
    expect([failure, s.recorded.length]).toEqual([failure, 2]);
  }
});

test("a repeat pass of a told conversation does not open the machine's store", async () => {
  const work = opencodeProfileDbPath("work");
  registerOpencodeStore(work, "work");
  const s = server();
  const id = newId();
  seed(work, id);
  const cache: Record<string, string> = {};
  await pass(id, s.syncService, work, cache);
  fs.rmSync(opencodeDbPath(), { force: true });
  const opened = spyOn(storage, "sessionExistsInOpencodeDb");
  await pass(id, s.syncService, work, cache);
  expect(opened.mock.calls.filter((c) => c[1] === opencodeDbPath()).length).toBe(0);
  opened.mockRestore();
});
