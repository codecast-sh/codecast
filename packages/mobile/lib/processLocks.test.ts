import { describe, expect, test } from "bun:test";
import { installProcessLocks, ProcessLockManager } from "./processLocks";
import {
  createPrincipalDispatchOutbox,
  type MobileDispatchDatabase,
} from "./dispatchOutbox";
import { asyncAction, mutativeMiddleware } from "@codecast/web/store/mutativeMiddleware";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("ProcessLockManager (navigator.locks for one JS context)", () => {
  test("an exclusive lock is held until the callback's promise settles; a second request waits for it", async () => {
    const locks = new ProcessLockManager();
    const order: string[] = [];
    let release!: () => void;
    const first = locks.request("a", { mode: "exclusive" }, async () => {
      order.push("first");
      await new Promise<void>((r) => (release = r));
      return 1;
    });
    const second = locks.request("a", () => { order.push("second"); return 2; });
    await tick();
    expect(order).toEqual(["first"]);
    expect((await locks.query()).held.map((l) => l.name)).toEqual(["a"]);
    expect((await locks.query()).pending.map((l) => l.name)).toEqual(["a"]);
    release();
    expect(await first).toBe(1);
    expect(await second).toBe(2);
    expect(order).toEqual(["first", "second"]);
    expect((await locks.query()).held).toEqual([]);
  });

  test("ifAvailable hands the callback null while the lock is held, and the lock otherwise", async () => {
    const locks = new ProcessLockManager();
    void locks.request("a", () => new Promise(() => {}));
    expect(await locks.request("a", { ifAvailable: true }, (lock) => lock)).toBeNull();
    expect(await locks.request("b", { ifAvailable: true }, (lock) => lock)).toEqual({ name: "b", mode: "exclusive" });
  });

  test("a callback that throws or rejects releases the lock and rejects the request", async () => {
    const locks = new ProcessLockManager();
    await expect(locks.request("a", () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(locks.request("a", async () => { throw new Error("later"); })).rejects.toThrow("later");
    expect((await locks.query()).held).toEqual([]);
  });

  test("shared mode, steal and signal fail loudly instead of being ignored", async () => {
    const locks = new ProcessLockManager();
    await expect(locks.request("a", { mode: "shared" }, () => 1)).rejects.toThrow('mode "shared" is not supported');
    await expect(locks.request("a", { steal: true }, () => 1)).rejects.toThrow("steal is not supported");
    await expect(locks.request("a", { signal: {} }, () => 1)).rejects.toThrow("signal is not supported");
  });

  test("installs only where the runtime has no navigator.locks", () => {
    const bare: any = {};
    installProcessLocks(bare);
    expect(bare.navigator.locks).toBeInstanceOf(ProcessLockManager);
    const native = { request() {}, query() {} };
    const browser: any = { navigator: { locks: native } };
    installProcessLocks(browser);
    expect(browser.navigator.locks).toBe(native);
  });
});

// The phone's outbox across app launches, against the shared engine. Each launch is a fresh JS context, so it gets a
// fresh lock manager: the earlier launch's owner lock is gone with it. The boot order is the phone's: the store first
// wires the native key-value outbox (empty), then auth swaps in the SQLite outbox.
function memoryDatabase(): MobileDispatchDatabase {
  const rows = new Map<string, { principal_id: string; id: string; entry_json: string; ts: number }>();
  const mutate = (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO")) {
      const [p, id, json, ts] = params as [string, string, string, number];
      rows.set(`${p}:${id}`, { principal_id: p, id, entry_json: json, ts });
    } else if (sql.includes("UPDATE")) {
      const [json, ts, p, id] = params as [string, number, string, string];
      const row = rows.get(`${p}:${id}`);
      if (row) rows.set(`${p}:${id}`, { ...row, entry_json: json, ts });
    } else if (sql.includes("DELETE")) {
      const [p, id] = params as [string, string];
      rows.delete(`${p}:${id}`);
    }
  };
  return {
    async execAsync() {},
    runSync(sql, ...params) { mutate(sql, params); },
    async runAsync(sql, ...params) { mutate(sql, params); },
    getFirstSync(_sql, ...params) {
      const [p, id] = params as [string, string];
      const row = rows.get(`${p}:${id}`);
      return row ? { entry_json: row.entry_json } : null;
    },
    async getAllAsync(_sql, ...params) {
      const [p] = params as [string];
      return [...rows.values()].filter((r) => r.principal_id === p).sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    },
  };
}

type Launch = ReturnType<typeof launch>;
function launch(database: MobileDispatchDatabase, principal: string, lockManager: ProcessLockManager | null) {
  let state: any;
  const store = mutativeMiddleware(
    () => ({
      records: {} as Record<string, unknown>,
      createThing: asyncAction(function (this: any, id: string) { this.records[id] = { id }; }),
    }),
    { retryDelays: [], lockManager, stampClock: null },
  )((next: any) => { state = next; }, () => state, {});
  state = store;
  // The native key-value outbox the store wires at boot, empty.
  store._setOutbox(() => {}, async () => {}, async () => [], async () => {});
  // auth.tsx: close the enqueue surface, then install the principal's SQLite outbox.
  store._setOutbox(null, null, null);
  const outbox = createPrincipalDispatchOutbox(database, principal);
  store._setOutbox(outbox.enqueue, outbox.remove, outbox.load, outbox.update);
  const sent: string[] = [];
  return {
    store,
    outbox,
    sent,
    online() {
      store._setDispatch(async (action: string, args: unknown[]) => { sent.push(`${action}:${String(args[0])}`); return {}; });
      store._drainOutbox();
    },
  };
}

async function parkOffline(l: Launch, ...ids: string[]) {
  await tick(10);
  for (const id of ids) void l.store.createThing(id).catch(() => {});
  await tick(10);
}

describe("the phone's outbox across launches (engine + SQLite outbox + ProcessLockManager)", () => {
  test("a write parked offline, then a kill and an online relaunch: the row drains once", async () => {
    const db = memoryDatabase();
    const first = launch(db, "user-a", new ProcessLockManager());
    await parkOffline(first, "intent-1");
    const parked = await first.outbox.load();
    expect(parked.map((e) => [e.action, typeof e.owner])).toEqual([["createThing", "string"]]);

    const second = launch(db, "user-a", new ProcessLockManager());
    second.online();
    await tick(60);
    second.store._drainOutbox();
    await tick(60);
    expect(second.sent).toEqual(["createThing:intent-1"]);
    expect(await second.outbox.load()).toEqual([]);
  });

  test("without a lock manager the same relaunch strands the row (the failure this fixes)", async () => {
    const db = memoryDatabase();
    const first = launch(db, "user-a", null);
    await parkOffline(first, "intent-1");
    const second = launch(db, "user-a", null);
    second.online();
    await tick(60);
    expect(second.sent).toEqual([]);
    expect((await second.outbox.load()).length).toBe(1);
  });

  test("a second launch reads the first launch's owner as dead and adopts its rows exactly once", async () => {
    const db = memoryDatabase();
    const first = launch(db, "user-a", new ProcessLockManager());
    await parkOffline(first, "intent-1", "intent-2", "intent-3");
    const locks = new ProcessLockManager();
    const second = launch(db, "user-a", locks);
    second.online();
    for (let i = 0; i < 4; i++) {
      await tick(40);
      second.store._drainOutbox();
    }
    await tick(60);
    expect(second.sent).toEqual(["createThing:intent-1", "createThing:intent-2", "createThing:intent-3"]);
    expect(await second.outbox.load()).toEqual([]);
    // Its own owner lock is held for the life of the launch; no adoption lock is left behind.
    const held = (await locks.query()).held.map((l) => l.name);
    expect(held.filter((n) => n.startsWith("platform-outbox-owner:")).length).toBe(1);
    expect(held.filter((n) => n.startsWith("platform-outbox-adopt:"))).toEqual([]);
  });

  test("account switch: each principal's earlier-launch rows go out under that principal only", async () => {
    const db = memoryDatabase();
    // An earlier launch parked a row for each account.
    const earlierA = launch(db, "user-a", new ProcessLockManager());
    await parkOffline(earlierA, "a-1");
    const earlierB = launch(db, "user-b", new ProcessLockManager());
    await parkOffline(earlierB, "b-1");

    // This launch boots signed in as A, goes online, then switches to B.
    const now = launch(db, "user-a", new ProcessLockManager());
    now.online();
    await tick(80);
    expect(now.sent).toEqual(["createThing:a-1"]);
    now.store._clearRuntimeBindings();
    now.store._setOutbox(null, null, null);
    const b = createPrincipalDispatchOutbox(db, "user-b");
    now.store._setOutbox(b.enqueue, b.remove, b.load, b.update);
    now.online();
    await tick(80);
    now.store._drainOutbox();
    await tick(80);
    expect(now.sent).toEqual(["createThing:a-1", "createThing:b-1"]);
    expect(await createPrincipalDispatchOutbox(db, "user-a").load()).toEqual([]);
    expect(await b.load()).toEqual([]);
  });
});
