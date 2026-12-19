// The sync pass reads the store its watcher event came from. The memo of where a session
// was last seen answers only a read that has no event, so two stores holding one id and
// an evicted memo entry each still sync the store that fired.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { processOpencodeSession, registerTranscriptDirWatcher, setActiveConfigForTests } from "./daemon.js";
import type { DirEventWatcher } from "./transcriptDirWatcher.js";
import {
  opencodeDbPath,
  registerOpencodeStore,
  registeredOpencodeStores,
  rememberOpencodeStore,
  unregisterOpencodeStore,
} from "./opencodeStorage.js";
import { opencodeProfileDbPath } from "./opencodeProfileStores.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { strictStub } from "./test-helpers/strictStub.js";

const AT = Date.parse("2026-09-05T12:00:00.000Z");
const isolated = isolateCodecastDir("oc-pass-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "oc-pass-"));
const previousHome = process.env.HOME;
let seq = 0;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
beforeEach(() => setActiveConfigForTests({ sync_mode: "all" }));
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

/** A server that accepts everything and keeps the project path of each conversation it is asked to create. */
function recordingServer(): { syncService: SyncService; projects: Array<string | undefined> } {
  const projects: Array<string | undefined> = [];
  const syncService = new Proxy({} as SyncService, {
    get: (_target, method) => typeof method === "symbol" || method === "then" ? undefined : async (args: { projectPath?: string }) => {
      if (method === "createConversation") {
        projects.push(args.projectPath);
        return "conversation-created";
      }
      return undefined;
    },
  });
  return { syncService, projects };
}

/** One session with one user message, in a store of its own, running in `cwd`. */
function seed(file: string, sessionId: string, cwd: string): void {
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

const newId = (): string => `ses_pass${++seq}`;

function pass(sessionId: string, server: SyncService, store?: string): Promise<void> {
  return processOpencodeSession(sessionId, server, "user", undefined, {}, queue, {}, {}, () => {}, store);
}

test("one id in two stores: each store's event syncs its own copy, whatever the memo says", async () => {
  const id = newId();
  const work = opencodeProfileDbPath("work");
  seed(opencodeDbPath(), id, "/machine-cwd");
  seed(work, id, "/work-cwd");
  registerOpencodeStore(work, "work");
  rememberOpencodeStore(id, work); // the profile watcher's first poll mapped the id to its store

  const machine = recordingServer();
  await pass(id, machine.syncService, opencodeDbPath());
  expect(machine.projects).toEqual(["/machine-cwd"]);

  const profile = recordingServer();
  await pass(id, profile.syncService, work);
  expect(profile.projects).toEqual(["/work-cwd"]);
});

test("a pass after its memo entry was evicted still reads the store that fired", async () => {
  const id = newId();
  const work = opencodeProfileDbPath("work");
  seed(opencodeDbPath(), newId(), "/machine-cwd");
  seed(work, id, "/work-cwd");
  registerOpencodeStore(work, "work"); // the memo holds nothing for this id: it was evicted before its pass ran

  const withEvent = recordingServer();
  await pass(id, withEvent.syncService, work);
  expect(withEvent.projects).toEqual(["/work-cwd"]);

  // A read with no event can only ask the memo, which reads the machine store and finds nothing.
  const withoutEvent = recordingServer();
  await pass(newId(), withoutEvent.syncService);
  expect(withoutEvent.projects).toEqual([]);
});

/** More messages for a session `seed` made: m2.. each with one text part. */
function addMessages(file: string, sessionId: string, count: number): void {
  const db = new Database(file);
  for (let n = 2; n < 2 + count; n++) {
    db.run("INSERT INTO message VALUES(?,?,?,?,?)", [`m${n}`, sessionId, AT + n, AT + n, JSON.stringify({ id: `m${n}`, sessionID: sessionId, role: "user", time: { created: AT + n } })]);
    db.run("INSERT INTO part VALUES(?,?,?,?,?,?)", [`p${n}`, `m${n}`, sessionId, AT + n, AT + n, JSON.stringify({ id: `p${n}`, messageID: `m${n}`, sessionID: sessionId, type: "text", text: `Step ${n}.` })]);
  }
  db.close();
}

test("one id in two stores keeps a synced count per store", async () => {
  const id = newId();
  const work = opencodeProfileDbPath("work");
  seed(opencodeDbPath(), id, "/machine-cwd"); // 1 message
  seed(work, id, "/work-cwd");
  addMessages(work, id, 2); // 3 messages: a profile seeded with a copy of the machine store, then ahead of it
  registerOpencodeStore(work, "work");

  const sent: number[] = [];
  const server = new Proxy({} as SyncService, {
    get: (_target, method) => typeof method === "symbol" || method === "then" ? undefined : async (args: unknown) => {
      if (method === "createConversation") return "conversation-created";
      if (method === "addMessages" || method === "addMessagesBatch") {
        const rows = (args as { messages?: unknown[] }).messages;
        if (Array.isArray(rows)) sent.push(rows.length);
      }
      return undefined;
    },
  });
  const cache = {};
  const run = (store: string) => processOpencodeSession(id, server, "user", undefined, cache, queue, {}, {}, () => {}, store);

  await run(work); // the profile: its 3 messages, count 3
  await run(opencodeDbPath()); // the machine's copy: 1 message, its own count 1
  sent.length = 0;
  await run(work);
  // With one count for the id the machine pass would have rewound it to 1 and this would resend all 3.
  expect(sent).toEqual([1]); // only the last, already-synced message, which streams in
});

test("a profile watcher that is registered and unregistered over and over never exhausts the retry owner", async () => {
  const listed: DirEventWatcher[] = [];
  const store = opencodeDbPath();
  for (let n = 0; n < 17; n++) {
    const watcher = Object.assign(new EventEmitter(), { start() {}, stop() {} });
    const unregister = registerTranscriptDirWatcher(watcher as unknown as DirEventWatcher, "OpenCode", async () => {}, listed);
    // The first event registers the watcher's retry map with the owner, which holds 16 of them.
    expect(() => watcher.emit("session", { sessionId: `ses_cycle${n}`, filePath: `${store}#${n}`, store })).not.toThrow();
    unregister();
    expect(listed).toHaveLength(0);
  }
});

test("a released watcher's late event reaches no pass, and a live one's does", async () => {
  const listed: DirEventWatcher[] = [];
  const store = opencodeDbPath();
  const passes: string[] = [];
  const watcher = Object.assign(new EventEmitter(), { start() {}, stop() {} });
  const unregister = registerTranscriptDirWatcher(watcher as unknown as DirEventWatcher, "OpenCode", async (event) => { passes.push(event.sessionId); }, listed);
  watcher.emit("session", { sessionId: "ses_live", filePath: "ses_live", store });
  await pollUntil(() => passes.includes("ses_live"), "the live watcher's event reaches its pass");
  unregister();
  // The watcher's own query was still running when its profile went: its event arrives after the release.
  watcher.emit("session", { sessionId: "ses_late", filePath: "ses_late", store });
  await new Promise((r) => setTimeout(r, 100));
  expect(passes).toEqual(["ses_live"]);
  expect(listed).toHaveLength(0);
});

test("a released watcher's late events never take a retry registry slot back", async () => {
  const listed: DirEventWatcher[] = [];
  const store = opencodeDbPath();
  const passes: string[] = [];
  // The owner holds 16 registries: a late event that took its map back would fill them within 16 released watchers.
  for (let n = 0; n < 20; n++) {
    const watcher = Object.assign(new EventEmitter(), { start() {}, stop() {} });
    const unregister = registerTranscriptDirWatcher(watcher as unknown as DirEventWatcher, "OpenCode", async (event) => { passes.push(event.sessionId); }, listed);
    unregister();
    // A queued worker reply: the event arrives after the profile's watcher was released.
    expect(() => watcher.emit("session", { sessionId: `ses_late${n}`, filePath: `${store}#${n}`, store })).not.toThrow();
  }
  await new Promise((r) => setTimeout(r, 100));
  expect(passes).toEqual([]);
  expect(listed).toHaveLength(0);
});
