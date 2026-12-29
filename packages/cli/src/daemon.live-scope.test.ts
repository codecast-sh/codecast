// The live stream of an app-server Codex thread asks the sync scope: a folder can be excluded while the thread is open.

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appServerTurnProgress, conversationFolder, executeRetryOperation, flushAppServerPartialSync, persistedAppServerThreads, setActiveConfigForTests, syncAppServerTurnMessagesIfChanged } from "./daemon.js";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { flushHeldWrites, releaseHeldWrites, resetHeldWritesMemo } from "./queuedScope.js";
import { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

const FOLDER = "/side/notes";
const IN: Config = { sync_mode: "all" };
const OUT: Config = { sync_mode: "all", excluded_paths: FOLDER };

const isolated = isolateCodecastDir("live-scope-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "live-scope-"));
const held = () => fs.existsSync(codecastPath("held-writes.json")) ? JSON.parse(fs.readFileSync(codecastPath("held-writes.json"), "utf8")) as Array<{ params: { messages: Array<{ content: string }> } }> : [];
/** The lines of each held write, once what waits to be written is. */
const heldLines = () => { flushHeldWrites(); return held().map((op) => op.params.messages.map((message) => message.content)); };

beforeEach(() => {
  persistedAppServerThreads.set("c", { threadId: "thread", cwd: FOLDER, updatedAt: 1 });
  appServerTurnProgress.set("turn", { threadId: "thread", items: [], partials: new Map(), partialOrder: [] });
});
afterEach(() => {
  persistedAppServerThreads.clear();
  appServerTurnProgress.clear();
  setActiveConfigForTests(null);
  fs.rmSync(codecastPath("held-writes.json"), { force: true });
  resetHeldWritesMemo();
});
afterAll(() => {
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const reply = (id: string, content = id) => ({ uuid: id, role: "assistant" as const, content, timestamp: 1 });

/** The daemon's side of one thread, with a server that keeps a line under its uuid. */
function openThread() {
  const rows = new Map<string, string>();
  const uploads: string[] = [];
  let down = false;
  const syncService = {
    offloadImages: async () => { uploads.push("images"); },
    addMessages: async ({ messages, reconcileRemoteExisting }: { messages: Array<{ messageUuid: string; content: string; grows?: boolean }>; reconcileRemoteExisting?: boolean }) => {
      if (down) throw new Error("backend unavailable");
      uploads.push("messages");
      for (const message of messages) if (!reconcileRemoteExisting || message.grows || !rows.has(message.messageUuid)) rows.set(message.messageUuid, message.content);
      return { inserted: messages.length, ids: [] };
    },
  } as unknown as SyncService;
  const queue = new RetryQueue({ persistPath: path.join(scratch, `${Math.random()}.json`), droppedPath: path.join(scratch, "dropped.json"), persistDebounceMs: 0, initialDelayMs: 1, maxDelayMs: 5 });
  return {
    queue, uploads,
    sent: () => [...rows.values()],
    setDown: (value: boolean) => { down = value; },
    /** An item finished, or the turn did: every line of the turn so far. */
    lines: (...messages: ReturnType<typeof reply>[]) => syncAppServerTurnMessagesIfChanged("turn", "c", messages, syncService, queue, "thread"),
    /** The reply being written, as the 500 ms flush sends it. */
    stream: (text: string) => {
      Object.assign(appServerTurnProgress.get("turn")!, { partials: new Map([["m", { itemId: "m", content: text }]]), partialOrder: ["m"] });
      return flushAppServerPartialSync("turn", "c", syncService, queue, "thread");
    },
    /** What the heartbeat does, after a restart. */
    release: async (config: Config) => {
      setActiveConfigForTests(config);
      flushHeldWrites();
      resetHeldWritesMemo();
      return releaseHeldWrites(queue, config, (id) => conversationFolder(id, {}));
    },
    drain: async () => {
      queue.setExecutor((op) => executeRetryOperation(op, { syncService, conversationCache: {}, pendingMessages: {}, retryQueue: queue, updateState: () => {} }));
      queue.start();
      expect(await queue.waitForCompletion(20_000)).toBe(true);
      queue.stop();
    },
  };
}

test("a folder excluded while the thread is open stops its live lines, and they arrive once when it is back", async () => {
  const thread = openThread();
  setActiveConfigForTests(IN);
  await thread.lines(reply("a"));
  expect(thread.sent()).toEqual(["a"]);

  setActiveConfigForTests(OUT);
  thread.uploads.length = 0;
  await thread.lines(reply("a"), reply("b"));
  await thread.lines(reply("a"), reply("b"), reply("c"));
  expect(thread.uploads).toEqual([]);
  expect(heldLines()).toEqual([["a", "b", "c"]]); // one entry for the turn, its newest

  expect(await thread.release(OUT)).toBe(0);
  expect(await thread.release(IN)).toBe(1);
  await thread.drain();
  expect(thread.sent()).toEqual(["a", "b", "c"]);
  expect(held()).toEqual([]);
}, 60_000);

test("a reply still being written is neither sent nor held, and streams again when the folder is back", async () => {
  const thread = openThread();
  setActiveConfigForTests(OUT);
  await thread.stream("The re");
  expect(thread.uploads).toEqual([]);
  expect(held()).toEqual([]);

  setActiveConfigForTests(IN);
  await thread.stream("The re");
  expect(thread.sent()).toEqual(["The re"]);
}, 60_000);

test("a line queued before the folder left gives way to its live copy, also when it is held after it", async () => {
  const thread = openThread();
  setActiveConfigForTests(IN);
  thread.setDown(true);
  await thread.lines(reply("a", "half"));
  expect(thread.queue.getQueueSize()).toBe(1);

  setActiveConfigForTests(OUT);
  thread.setDown(false);
  await thread.lines(reply("a", "whole"), reply("b"));
  await thread.drain();
  expect(thread.sent()).toEqual([]);
  expect(heldLines()).toEqual([["whole", "b"], ["half"]]);

  expect(await thread.release(IN)).toBe(2);
  await thread.drain();
  expect(thread.sent()).toEqual(["whole", "b"]);
}, 60_000);

test("a thread codecast runs outside the selected projects goes on live, never from an excluded folder", async () => {
  const thread = openThread();
  const selected: Config = { sync_mode: "selected", sync_projects: ["/work/app"] };
  setActiveConfigForTests(selected);
  await thread.lines(reply("a"));
  expect(thread.sent()).toEqual(["a"]);
  setActiveConfigForTests({ ...selected, excluded_paths: FOLDER });
  await thread.lines(reply("a"), reply("b"));
  expect(thread.sent()).toEqual(["a"]);
  // Back outside the selection, as before: what is held goes as well.
  expect(await thread.release(selected)).toBe(1);
  await thread.drain();
  expect(thread.sent()).toEqual(["a", "b"]);
}, 60_000);

test("held writes that cannot be read are not written over, and the live lines wait in the queue", async () => {
  const thread = openThread();
  fs.writeFileSync(codecastPath("held-writes.json"), "{not json");
  setActiveConfigForTests(OUT);
  await thread.lines(reply("a"));
  expect(thread.uploads).toEqual([]);
  expect(thread.queue.getPendingOperations().map((op) => op.params.scope)).toEqual([{ folder: FOLDER, launched: true }]);
  expect(fs.readFileSync(codecastPath("held-writes.json"), "utf8")).toBe("{not json");
}, 60_000);

test("a thread's new name asks as well", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  const handler = source.slice(source.indexOf('codexAppServerInstance.on("threadNameUpdated"'));
  expect(handler.slice(0, handler.indexOf("updateTitle("))).toContain("liveScopeRefusal(entry.cwd, activeConfig ?? {})");
});

test("a reply half sent when the server went down, or half queued, arrives whole", async () => {
  const thread = openThread();
  setActiveConfigForTests(IN);
  await thread.stream("The re");
  thread.setDown(true);
  await thread.stream("The retry i");
  expect(thread.queue.getQueueSize()).toBe(1);
  await thread.lines(reply("m", "The retry is in."), reply("tool"));
  thread.setDown(false);
  await thread.drain();
  expect(thread.sent()).toEqual(["The retry is in.", "tool"]);
}, 60_000);

test("a reply half sent when its folder was excluded arrives whole once the folder is back", async () => {
  const thread = openThread();
  setActiveConfigForTests(IN);
  await thread.stream("The re");
  setActiveConfigForTests(OUT);
  await thread.lines(reply("m", "The retry is in."));
  expect(await thread.release(IN)).toBe(1);
  await thread.drain();
  expect(thread.sent()).toEqual(["The retry is in."]);
}, 60_000);

test("a held copy never replaces a newer one that went out live", async () => {
  const thread = openThread();
  setActiveConfigForTests(OUT);
  await thread.lines(reply("a"), reply("m", "The re"));
  setActiveConfigForTests(IN);
  await thread.stream("The retry is in.");
  expect(heldLines()).toEqual([["a"]]);
  await thread.release(IN);
  await thread.drain();
  expect(thread.sent().sort()).toEqual(["The retry is in.", "a"]);
}, 60_000);

test("a copy being sent when a newer one is queued is not tried again", async () => {
  const thread = openThread();
  setActiveConfigForTests(IN);
  const tries: string[][] = [];
  let failFirst!: () => void;
  const failed = new Promise<void>((resolve) => { failFirst = resolve; });
  thread.queue.setExecutor(async (op) => {
    tries.push((op.params.messages as Array<{ content: string }>).map((message) => message.content));
    if (tries.length === 1) { await failed; throw new Error("backend unavailable"); }
    return true;
  });
  thread.queue.add("addMessages", { conversationId: "c", messages: [{ messageUuid: "m", content: "half", grows: true }, { messageUuid: "b", content: "b", grows: true }] });
  thread.queue.start();
  while (tries.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await thread.lines(reply("m", "whole"));
  failFirst();
  expect(await thread.queue.waitForCompletion(20_000)).toBe(true);
  thread.queue.stop();
  expect(tries[0]).toEqual(["half", "b"]);
  expect(tries.slice(1).flat().sort()).toEqual(["b", "whole"]);
}, 60_000);

test("a long held turn is not written again for every item, and is on disk when the process exits", async () => {
  const before = process.listeners("exit");
  const thread = openThread();
  setActiveConfigForTests(OUT);
  const lines = Array.from({ length: 30 }, (_, i) => reply(`item ${i}`));
  for (let i = 1; i <= lines.length; i++) await thread.lines(...lines.slice(0, i));
  expect(held()).toEqual([]);
  flushHeldWrites();
  expect(heldLines()).toEqual([lines.map((line) => line.content)]);
  const file = fs.statSync(codecastPath("held-writes.json"));
  flushHeldWrites(); // nothing waits any more
  expect(fs.statSync(codecastPath("held-writes.json")).ino).toBe(file.ino);
  expect([...before, ...process.listeners("exit")]).toContain(flushHeldWrites);
}, 60_000);

test("a write held at once takes along what waits to be written", async () => {
  const thread = openThread();
  setActiveConfigForTests(OUT);
  await thread.lines(reply("live"));
  thread.queue.add("addMessages", { conversationId: "c", messages: [{ messageUuid: "queued", role: "human", content: "queued", timestamp: 1 }] });
  await thread.drain();
  expect(held().map((op) => op.params.messages.map((message) => message.content))).toEqual([["live"], ["queued"]]);
}, 60_000);

test("a write whose lookup says the conversation is another account's is dropped at once", async () => {
  // A retry asks which lines the server has before it sends, and that question is refused in words of its own.
  const thread = openThread();
  let tries = 0;
  thread.queue.setExecutor(async () => { tries++; throw new Error("Unauthorized: can only read your own conversations"); });
  thread.queue.add("addMessages", { conversationId: "moved", messages: [] });
  thread.queue.start();
  expect(await thread.queue.waitForCompletion(20_000)).toBe(true);
  thread.queue.stop();
  expect(tries).toBe(1);
}, 60_000);
