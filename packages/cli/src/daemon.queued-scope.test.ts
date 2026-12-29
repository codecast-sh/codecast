// What waits in the retry queue asks the sync scope when it is sent, not only when it was queued.

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { awaitRecentSessionFile, conversationFolder, executeRetryOperation, findCachedSessionIdForConversation, processCodexSession, processSessionFile, resetSessionFileIndexForTests, resolveTranscriptProjectPath, setActiveConfigForTests } from "./daemon.js";
import { passScope, releaseHeldWrites, resetHeldWritesMemo } from "./queuedScope.js";
import { getPosition } from "./positionTracker.js";
import { RetryQueue } from "./retryQueue.js";
import { markLaunched, takeExcludedPaths } from "./syncScope.js";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

const FOLDER = "/side/notes";
const CHOSEN: Config = { sync_mode: "selected", sync_projects: ["/work/app", FOLDER] };
const LEFT_OUT: Config = { sync_mode: "selected", sync_projects: ["/work/app"] };

const isolated = isolateCodecastDir("queued-scope-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "queued-scope-"));
const home = process.env.HOME;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
afterEach(() => {
  setActiveConfigForTests(null);
  fs.rmSync(codecastPath("held-writes.json"), { force: true });
  resetHeldWritesMemo();
});
afterAll(() => {
  process.env.HOME = home;
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const row = (sessionId: string, uuid: string, content: string) =>
  JSON.stringify({ type: "user", sessionId, cwd: FOLDER, uuid, timestamp: "2026-12-28T12:00:00.000Z", message: { role: "user", content } }) + "\n";

/** A session whose lines reached the retry queue because the server was down, and the daemon that takes it from there. */
async function queuedSession(down: "createConversation" | "addMessages", opts: { launched?: boolean } = {}) {
  const sessionId = randomUUID();
  const conversationId = `conversation-${sessionId}`;
  const file = path.join(scratch, `${sessionId}.jsonl`);
  fs.writeFileSync(file, row(sessionId, `${sessionId}-1`, "Add a retry to the upload job."));
  if (opts.launched) markLaunched({ conversationId });
  const cache: Record<string, string> = {};
  const calls: Array<{ method: string; args: any }> = [];
  let failing = true;
  const server = new Proxy({} as SyncService, {
    get: (_target, method) => typeof method === "symbol" || method === "then" ? undefined : async (args: unknown) => {
      if (failing && method === down) throw new Error("backend unavailable");
      calls.push({ method, args });
      return method === "createConversation" ? conversationId : undefined;
    },
  });
  const queueFiles = { persistPath: path.join(scratch, `${sessionId}-queue.json`), droppedPath: path.join(scratch, `${sessionId}-dropped.json`), persistDebounceMs: 0 };
  // As the daemon builds it. The scope is known to the process that ran the pass, and is on disk for the next one.
  const newQueue = () => new RetryQueue({ ...queueFiles, initialDelayMs: 1, maxDelayMs: 5, scopeOf: ({ sessionId: id, conversationId: conv }) => passScope((id as string) ?? findCachedSessionIdForConversation(cache, conv as string)) });
  let queue = newQueue();
  const pass = () => processSessionFile(file, sessionId, FOLDER, server, "u", undefined, cache, queue, {}, {}, () => {}).catch(() => {});

  setActiveConfigForTests(CHOSEN);
  await pass();
  expect(queue.getPendingOperations().map((op) => op.type)).toEqual([down]);
  queue.persistNow({ sync: true });
  queue.stop();
  failing = false;
  calls.length = 0;

  const uploads = () => calls.filter((call) => call.method === "createConversation" || call.method === "addMessages");
  /** The daemon starts again and drains what is on disk. */
  const drainAfterRestart = async () => {
    queue = newQueue();
    expect(queue.getQueueSize()).toBe(1);
    queue.setExecutor((op) => executeRetryOperation(op, { syncService: server, conversationCache: cache, pendingMessages: {}, retryQueue: queue, updateState: () => {} }));
    queue.start();
    expect(await queue.waitForCompletion(20_000)).toBe(true);
    queue.stop();
  };
  return { conversationId, pass, uploads, drainAfterRestart };
}

for (const down of ["createConversation", "addMessages"] as const) {
  test(`a queued ${down} is not sent once its folder leaves the selected projects, and the transcript syncs when it is back`, async () => {
    const session = await queuedSession(down);
    setActiveConfigForTests(LEFT_OUT);
    await session.drainAfterRestart();
    expect(session.uploads()).toEqual([]);

    setActiveConfigForTests(CHOSEN);
    await session.pass();
    expect(JSON.stringify(session.uploads())).toContain("Add a retry to the upload job.");
  }, 60_000);

  test(`a queued ${down} is sent while its folder syncs, with nothing extra on it`, async () => {
    const session = await queuedSession(down);
    await session.drainAfterRestart();
    expect(session.uploads()[0]?.method).toBe(down);
    expect(session.uploads()[0]?.args).not.toHaveProperty("scope");
  }, 60_000);
}

test("a queued write of a session codecast started is sent outside the selected projects, never from an excluded folder", async () => {
  const session = await queuedSession("addMessages", { launched: true });
  setActiveConfigForTests(LEFT_OUT);
  await session.drainAfterRestart();
  expect(session.uploads().map((call) => call.args.conversationId)).toEqual([session.conversationId]);

  const excluded = await queuedSession("addMessages", { launched: true });
  setActiveConfigForTests({ ...LEFT_OUT, excluded_paths: FOLDER });
  await excluded.drainAfterRestart();
  expect(excluded.uploads()).toEqual([]);
}, 60_000);

test("a queued write with no folder on it is sent, and merged writes keep the newest folder", async () => {
  setActiveConfigForTests(LEFT_OUT);
  const sent: string[] = [];
  const syncService = { addMessages: async (args: { conversationId: string }) => { sent.push(args.conversationId); } } as unknown as SyncService;
  let scope: { folder: string; launched: boolean } | undefined;
  const queue = new RetryQueue({ persistPath: path.join(scratch, "merged.json"), droppedPath: path.join(scratch, "merged-dropped.json"), scopeOf: () => scope });
  const add = (conversationId: string, messageUuid: string) => queue.add("addMessages", { conversationId, messages: [{ messageUuid, role: "human", content: messageUuid, timestamp: 1 }] });
  add("unread", "a");
  scope = { folder: "/work/app", launched: false };
  add("moved", "b");
  scope = { folder: FOLDER, launched: false };
  add("moved", "c");
  const ops = queue.getPendingOperations();
  expect(ops).toHaveLength(2);
  for (const op of ops) await executeRetryOperation(op, { syncService, conversationCache: {}, pendingMessages: {}, retryQueue: queue, updateState: () => {} });
  expect(sent).toEqual(["unread"]);
  queue.stop();
});

test("a running daemon takes the excluded folders on disk, and says when one came back", () => {
  const active: Config = { sync_mode: "all" };
  const said: string[] = [];
  const take = (excluded_paths?: string) => takeExcludedPaths(active, { excluded_paths }, (line) => said.push(line));
  expect(take(`${FOLDER}, /work/app`)).toBe(false);
  expect(active.excluded_paths).toBe(`${FOLDER}, /work/app`);
  expect(take(`${FOLDER}, /work/app`)).toBe(false);
  expect(take(FOLDER)).toBe(true);
  expect(take(undefined)).toBe(true);
  expect(active.excluded_paths).toBeUndefined();
  expect(said).toHaveLength(3);
});

test("a folder guessed from the transcript's directory name is kept only when it exists", () => {
  const app = path.join(scratch, "work", "my_app");
  fs.mkdirSync(app, { recursive: true });
  const slug = app.replace(/[/_.]/g, "-"); // the directory name cannot tell my_app from my/app
  const file = path.join(scratch, "guessed.jsonl");
  fs.writeFileSync(file, "");
  expect(resolveTranscriptProjectPath(file, slug)).not.toBe(app);
  fs.writeFileSync(file, JSON.stringify({ type: "user", cwd: app }) + "\n");
  expect(resolveTranscriptProjectPath(file, slug)).toBe(app);
});

const line = (messageUuid: string, content = messageUuid) => ({ messageUuid, role: "human", content, timestamp: 1 });

/** A daemon with this queue file, a server that is up, and the sessions its cache knows. */
function daemonWith(name: string, cache: Record<string, string>, service?: SyncService) {
  const calls: Array<{ method: string; args: any[] }> = [];
  const syncService = service ?? new Proxy({} as SyncService, {
    get: (_target, method) => typeof method === "symbol" || method === "then" ? undefined : async (...args: unknown[]) => { calls.push({ method, args }); return method === "createConversation" ? `created-${name}` : undefined; },
  });
  const persistPath = path.join(scratch, `${name}.json`);
  let queue: RetryQueue | undefined;
  /** Starts (again) on what is on disk, and drains it. */
  const drain = async (fill?: (queue: RetryQueue) => void) => {
    queue?.stop();
    resetHeldWritesMemo();
    queue = new RetryQueue({ persistPath, droppedPath: path.join(scratch, `${name}-dropped.json`), persistDebounceMs: 0, initialDelayMs: 1, maxDelayMs: 5 });
    fill?.(queue);
    const running = queue;
    queue.setExecutor((op) => executeRetryOperation(op, { syncService, conversationCache: cache, pendingMessages: {}, retryQueue: running, updateState: () => {} }));
    queue.start();
    expect(await queue.waitForCompletion(20_000)).toBe(true);
    queue.persistNow({ sync: true });
    queue.stop();
  };
  /** What the heartbeat does. */
  const release = (config: Config) => releaseHeldWrites(queue!, config, (id) => conversationFolder(id, cache));
  const sent = () => calls.filter((call) => call.method === "addMessages").flatMap((call) => call.args[0].messages.map((message: any) => message.content));
  return { calls, sent, drain, release, syncService, persistPath };
}

test("a queued message of an app-server Codex session waits for its folder, since no pass reads its rollout again", async () => {
  const sessionId = randomUUID(), conversationId = `conversation-${sessionId}`;
  const cache = { [sessionId]: conversationId };
  const rollout = path.join(process.env.HOME!, ".codex/sessions/2026/12/28", `rollout-2026-12-28T12-00-00-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, [
    { type: "session_meta", timestamp: "2026-12-28T12:00:00.000Z", payload: { id: sessionId, cwd: FOLDER, originator: "codecast" } },
    { type: "response_item", timestamp: "2026-12-28T12:00:01.000Z", payload: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "The retry is in." }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const daemon = daemonWith("app-server", cache);
  const pass = () => processCodexSession(rollout, sessionId, daemon.syncService, "u", undefined, cache, new RetryQueue(), {}, {}, () => {});

  setActiveConfigForTests({ sync_mode: "all" });
  await pass();
  expect(getPosition(rollout)).toBe(fs.statSync(rollout).size);
  setActiveConfigForTests({ sync_mode: "all", excluded_paths: FOLDER });
  await daemon.drain((queue) => queue.add("addMessages", { conversationId, scope: passScope(undefined, FOLDER), messages: [line("m1", "The retry is in.")] }));
  expect(daemon.sent()).toEqual([]);

  // Still held after a restart, and while the folder stays out.
  await daemon.drain();
  expect(await daemon.release({ sync_mode: "all", excluded_paths: FOLDER })).toBe(0);
  setActiveConfigForTests({ sync_mode: "all" });
  await pass();
  expect(daemon.sent()).toEqual([]);
  expect(await daemon.release({ sync_mode: "all" })).toBe(1);
  await daemon.drain();
  expect(daemon.sent()).toEqual(["The retry is in."]);
  expect(await daemon.release({ sync_mode: "all" })).toBe(0);
}, 60_000);

test("a line the daemon wrote itself waits with the write it was merged into, and the newest copy of a line is the one sent", async () => {
  const daemon = daemonWith("own-line", {});
  const scope = { folder: FOLDER, launched: false };
  setActiveConfigForTests(LEFT_OUT);
  await daemon.drain((queue) => {
    queue.add("addMessages", { conversationId: "c", scope, messages: [line("read", "from the transcript"), line("turn", "half")] });
    queue.add("addMessages", { conversationId: "c", messages: [line("own", "from the daemon")] });
  });
  await daemon.drain((queue) => queue.add("addMessages", { conversationId: "c", scope, messages: [line("turn", "whole"), line("after")] }));
  expect(daemon.sent()).toEqual([]);

  setActiveConfigForTests(CHOSEN);
  expect(await daemon.release(CHOSEN)).toBe(2);
  await daemon.drain();
  expect(daemon.sent()).toEqual(["from the transcript", "from the daemon", "whole", "after"]);
}, 60_000);

test("a held copy never shortens the line the server has, when the server cannot say at first which lines it has", async () => {
  // A line of Grok grows under one uuid, and the server takes whatever text comes for it.
  const rows = new Map([["turn", "the whole answer"]]);
  const service = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "t" });
  let lookups = 0;
  (service as any).client = {
    query: async (_name: string, args: { message_uuids: string[] }) => {
      if (++lookups === 1) throw new Error("Server Error");
      return args.message_uuids.filter((uuid) => rows.has(uuid));
    },
    mutation: async (_name: string, args: { messages: Array<{ message_uuid: string; content: string }> }) => {
      for (const message of args.messages) rows.set(message.message_uuid, message.content);
      return { inserted: args.messages.length, ids: [] };
    },
  };
  const daemon = daemonWith("grown", {}, service);
  setActiveConfigForTests(LEFT_OUT);
  await daemon.drain((queue) => queue.add("addMessages", { conversationId: "c", scope: { folder: FOLDER, launched: false }, messages: [line("turn", "the wh"), line("missing")] }));
  expect(lookups).toBe(0);

  setActiveConfigForTests(CHOSEN);
  expect(await daemon.release(CHOSEN)).toBe(1);
  await daemon.drain();
  expect(lookups).toBe(2);
  expect([...rows]).toEqual([["turn", "the whole answer"], ["missing", "missing"]]);
}, 60_000);

test("writes queued by an older version are judged by the folder of their conversation", async () => {
  const claude = randomUUID(), codex = randomUUID(), create = randomUUID();
  const daemon = daemonWith("older", { [claude]: "of-claude", [codex]: "of-codex" });
  const files: Array<[string, unknown]> = [
    [`.claude/projects/-side-notes/${claude}.jsonl`, JSON.parse(row(claude, "c1", "hello"))],
    [`.codex/sessions/2026/12/28/rollout-2026-12-28T12-00-00-${codex}.jsonl`, { type: "session_meta", payload: { id: codex, cwd: FOLDER } }],
  ];
  for (const [name, entry] of files) {
    fs.mkdirSync(path.dirname(path.join(process.env.HOME!, name)), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME!, name), JSON.stringify(entry) + "\n");
  }
  const op = (id: string, type: string, params: object) => ({ id, type, params, attempts: 3, nextRetryAt: 0, createdAt: Date.now() });
  fs.writeFileSync(daemon.persistPath, JSON.stringify([
    op("1", "createConversation", { sessionId: create, projectPath: FOLDER, userId: "u" }),
    op("2", "addMessages", { conversationId: "of-claude", messages: [line("a")] }),
    op("3", "addMessages", { conversationId: "of-codex", messages: [line("b")] }),
    op("4", "addMessages", { conversationId: "of-nobody-known", messages: [line("c")] }),
  ]));
  resetSessionFileIndexForTests(); // as at a start: the first walk has not run
  const walk = awaitRecentSessionFile(randomUUID());
  expect(await conversationFolder("of-claude", { [claude]: "of-claude" })).toBe(FOLDER); // asked while it runs
  await walk;
  setActiveConfigForTests(LEFT_OUT);
  await daemon.drain();
  expect(daemon.sent()).toEqual(["c"]);
  expect(daemon.calls.map((call) => call.method)).toEqual(["addMessages"]);

  setActiveConfigForTests(CHOSEN);
  expect(await daemon.release(CHOSEN)).toBe(3);
  await daemon.drain();
  expect(daemon.sent().sort()).toEqual(["a", "b", "c"]);
  expect(daemon.calls.filter((call) => call.method === "createConversation")).toHaveLength(1);
}, 60_000);

test("a queued session id still binds outside the sync scope, without the folder and its git address", async () => {
  const daemon = daemonWith("binding", { bound: "conversation-bound" });
  const params = { conversationId: "conversation-bound", sessionId: "bound", projectPath: FOLDER, gitRoot: FOLDER, gitRemoteUrl: "git@example.com:me/notes.git" };
  setActiveConfigForTests(LEFT_OUT);
  await daemon.drain((queue) => queue.add("updateSessionId", params));
  setActiveConfigForTests(CHOSEN);
  await daemon.drain((queue) => queue.add("updateSessionId", params));
  expect(daemon.calls.map((call) => call.args.filter((arg) => arg !== undefined))).toEqual([
    ["conversation-bound", "bound"],
    ["conversation-bound", "bound", FOLDER, FOLDER, "git@example.com:me/notes.git"],
  ]);
}, 60_000);

test("the daemon's heartbeat releases what is held, and its queue knows an app-server thread's folder", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  const heartbeat = source.slice(source.indexOf("async function sendHeartbeat("));
  expect(heartbeat.slice(0, heartbeat.indexOf("\n}\n"))).toContain("releaseHeldWrites(retryQueueRef, activeConfig, conversationFolder)");
  expect(source).toMatch(/scopeOf: .*passScope\(.*persistedAppServerThreads\.get\(.*\?\.cwd\)/);
});
