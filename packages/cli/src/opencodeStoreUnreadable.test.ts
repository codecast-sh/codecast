// The heartbeat's word on OpenCode stores: set from each watcher's own poll answer on the main thread, cleared by
// the next readable answer, a removed file or a stopped watcher, and read with no I/O.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpencodeStorageWatcher, opencodeBeatFields, queryOpencodeDelta } from "./opencodeStorage.js";
import type { OpencodeDelta } from "./opencodeStorageQuery.js";
import { resetUnreadableOpencodeStoreWarnings } from "./opencodeStorageQuery.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { clearPosition } from "./positionTracker.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { addV2Message, addV2Session, createV2Store } from "./test-helpers/opencodeV2Store.js";

const isolated = isolateCodecastDir("cast-test-opencode-unreadable-");
const dirs: string[] = [];
afterAll(() => {
  isolated.restore();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => resetUnreadableOpencodeStoreWarnings());

function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc-unread-"));
  dirs.push(dir);
  return path.join(dir, "opencode.db");
}

/** A file with a table of neither generation: what an OpenCode this codecast has never seen leaves behind. */
function neitherStore(file: string): void {
  const db = new Database(file);
  db.run("CREATE TABLE something_else (id TEXT)");
  db.close();
}

function readableStore(file: string): void {
  const db = new Database(file);
  createV2Store(db);
  addV2Session(db, { id: "ses_ok", updated: 2000 });
  addV2Message(db, { id: "msg_ok", session: "ses_ok", type: "user", seq: 0, data: { text: "hi", time: { created: 1 } } });
  db.close();
}

/** queryOpencodeDelta that remembers what each poll saw, so a test waits for a poll and not for a clock. */
function countingQuery() {
  const deltas: OpencodeDelta[] = [];
  return { deltas, query: (dbPath: string, watermark: number) => { const delta = queryOpencodeDelta(dbPath, watermark); deltas.push(delta); return delta; } };
}

function watch(file: string, query?: (dbPath: string, watermark: number) => OpencodeDelta | Promise<OpencodeDelta>) {
  clearPosition(file);
  const polls = countingQuery();
  const watcher = new OpencodeStorageWatcher(file, 20, { queryDelta: query ?? polls.query });
  return { watcher, polls };
}

describe("opencodeBeatFields", () => {
  test("a store with neither generation's tables sets it, and the heartbeat says so", async () => {
    const file = tmpDb();
    neitherStore(file);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(opencodeBeatFields()).toEqual({ opencode_store_unreadable: false });
    const { watcher } = watch(file);
    watcher.start();
    try {
      await pollUntil(() => opencodeBeatFields().opencode_store_unreadable, "the unreadable store is reported");
      expect(opencodeBeatFields()).toEqual({ opencode_store_unreadable: true });
    } finally {
      watcher.stop();
      warn.mockRestore();
    }
    expect(opencodeBeatFields().opencode_store_unreadable).toBe(false);
  });

  test("a store the reader understands never sets it", async () => {
    const file = tmpDb();
    readableStore(file);
    const { watcher, polls } = watch(file);
    watcher.start();
    try {
      await pollUntil(() => polls.deltas.length >= 1, "first poll");
      await new Promise((resolve) => setImmediate(resolve));
      expect(opencodeBeatFields().opencode_store_unreadable).toBe(false);
    } finally {
      watcher.stop();
    }
  });

  test("an upgrade that creates the tables clears it by itself", async () => {
    const file = tmpDb();
    neitherStore(file);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { watcher } = watch(file);
    watcher.start();
    try {
      await pollUntil(() => opencodeBeatFields().opencode_store_unreadable, "the unreadable store is reported");
      const db = new Database(file);
      createV2Store(db);
      db.close();
      await pollUntil(() => !opencodeBeatFields().opencode_store_unreadable, "the upgraded store reads and clears it");
    } finally {
      watcher.stop();
      warn.mockRestore();
    }
  });

  test("a store file that is gone clears it", async () => {
    const file = tmpDb();
    neitherStore(file);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { watcher } = watch(file);
    watcher.start();
    try {
      await pollUntil(() => opencodeBeatFields().opencode_store_unreadable, "the unreadable store is reported");
      fs.rmSync(file, { force: true });
      fs.rmSync(file + "-wal", { force: true });
      await pollUntil(() => !opencodeBeatFields().opencode_store_unreadable, "the removed file clears it");
    } finally {
      watcher.stop();
      warn.mockRestore();
    }
  });

  test("a profile's store counts, and the machine store keeps delivering beside it", async () => {
    const machine = tmpDb();
    const profile = tmpDb();
    readableStore(machine);
    neitherStore(profile);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const first = watch(machine);
    const second = watch(profile);
    const emitted: string[] = [];
    first.watcher.on("session", (event) => emitted.push(event.sessionId));
    first.watcher.start();
    second.watcher.start();
    try {
      await pollUntil(() => opencodeBeatFields().opencode_store_unreadable && emitted.length > 0, "the profile store reported and the machine store read");
      expect(emitted).toEqual(["ses_ok"]);
      second.watcher.stop();
      expect(opencodeBeatFields().opencode_store_unreadable).toBe(false);
    } finally {
      first.watcher.stop();
      second.watcher.stop();
      warn.mockRestore();
    }
  });

  test("a poll that fails leaves it as it was", async () => {
    const file = tmpDb();
    neitherStore(file);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let fail = false;
    const real = countingQuery();
    const { watcher } = watch(file, (dbPath, watermark) => {
      if (fail) throw new Error("worker died");
      return real.query(dbPath, watermark);
    });
    watcher.on("error", () => {});
    watcher.start();
    try {
      await pollUntil(() => opencodeBeatFields().opencode_store_unreadable, "the unreadable store is reported");
      fail = true;
      const db = new Database(file);
      db.run("CREATE TABLE another (id TEXT)");
      db.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(opencodeBeatFields().opencode_store_unreadable).toBe(true);
    } finally {
      watcher.stop();
      warn.mockRestore();
    }
  });

  test("the heartbeat reads it at once while a poll is still waiting on the store", async () => {
    const file = tmpDb();
    neitherStore(file);
    let release: ((delta: OpencodeDelta) => void) | null = null;
    const { watcher } = watch(file, () => new Promise<OpencodeDelta>((resolve) => { release = resolve; }));
    watcher.start();
    try {
      await pollUntil(() => release !== null, "the poll started");
      expect(opencodeBeatFields()).toEqual({ opencode_store_unreadable: false });
      release!({ globalMax: 0, sessionIds: [], unreadable: true });
      await pollUntil(() => opencodeBeatFields().opencode_store_unreadable, "the answer sets it");
    } finally {
      watcher.stop();
    }
  });
});

describe("the heartbeat", () => {
  test("syncHealthFields, which both heartbeat bodies spread, carries the field from the watcher's state and awaits nothing for it", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const start = source.indexOf("async function syncHealthFields(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(body).toContain("...opencodeBeatFields(),");
    expect(body).not.toMatch(/await[^\n]*opencode/i);
    expect(source.match(/\.\.\.\(?await syncHealthFields\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});
