// What waits in the retry queue asks the sync scope when it is sent, not only when it was queued.

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { executeRetryOperation, findCachedSessionIdForConversation, processSessionFile, resolveTranscriptProjectPath, setActiveConfigForTests } from "./daemon.js";
import { passScope } from "./queuedScope.js";
import { RetryQueue } from "./retryQueue.js";
import { markLaunched, takeExcludedPaths } from "./syncScope.js";
import type { Config } from "./config/types.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

const FOLDER = "/side/notes";
const CHOSEN: Config = { sync_mode: "selected", sync_projects: ["/work/app", FOLDER] };
const LEFT_OUT: Config = { sync_mode: "selected", sync_projects: ["/work/app"] };

const isolated = isolateCodecastDir("queued-scope-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "queued-scope-"));
const home = process.env.HOME;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
afterEach(() => setActiveConfigForTests(null));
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
  test(`a queued ${down} is let go of once its folder leaves the selected projects, and the transcript syncs when it is back`, async () => {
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
