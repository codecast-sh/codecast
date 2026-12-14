import { describe, expect, test } from "bun:test";
import {
  createPrincipalDispatchOutbox,
  type MobileDispatchDatabase,
  type MobileDispatchOutboxEntry,
} from "./dispatchOutbox";
import {
  asyncAction,
  DispatchNotWiredError,
  mutativeMiddleware,
} from "@codecast/web/store/mutativeMiddleware";

function memoryDatabase(): MobileDispatchDatabase {
  const rows = new Map<string, { principal_id: string; id: string; entry_json: string; ts: number }>();
  const mutate = (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO mobile_dispatch_outbox")) {
      const [principalId, id, entryJson, ts] = params as [string, string, string, number];
      rows.set(`${principalId}:${id}`, {
        principal_id: principalId,
        id,
        entry_json: entryJson,
        ts,
      });
      return;
    }
    if (sql.includes("UPDATE mobile_dispatch_outbox")) {
      const [entryJson, ts, principalId, id] = params as [string, number, string, string];
      const row = rows.get(`${principalId}:${id}`);
      if (row) rows.set(`${principalId}:${id}`, { ...row, entry_json: entryJson, ts });
      return;
    }
    if (sql.includes("DELETE FROM mobile_dispatch_outbox")) {
      const [principalId, id] = params as [string, string];
      rows.delete(`${principalId}:${id}`);
    }
  };
  return {
    async execAsync() {},
    runSync(sql, ...params) {
      mutate(sql, params);
    },
    getFirstSync(_sql, ...params) {
      const [principalId, id] = params as [string, string];
      const row = rows.get(`${principalId}:${id}`);
      return row ? { entry_json: row.entry_json } : null;
    },
    async runAsync(sql, ...params) {
      mutate(sql, params);
    },
    async getAllAsync(_sql, ...params) {
      const [principalId] = params as [string];
      return [...rows.values()]
        .filter((row) => row.principal_id === principalId)
        .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    },
  };
}

const entry = (id: string, ts: number): MobileDispatchOutboxEntry => ({
  id,
  action: "createSession",
  args: [{ session_id: id, agent_type: "codex" }],
  patches: undefined,
  result: undefined,
  ts,
});

function middlewareHarness(outbox: ReturnType<typeof createPrincipalDispatchOutbox>) {
  let state: any;
  const wrapped = mutativeMiddleware(
    () => ({
      records: {} as Record<string, unknown>,
      createThing: asyncAction(function (this: any, id: string) {
        this.records[id] = { id };
      }),
    }),
    { retryDelays: [] },
  )(
    (next: any) => {
      state = next;
    },
    () => state,
    {},
  );
  state = wrapped;
  wrapped._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
  return wrapped;
}

describe("principal-scoped mobile dispatch outbox", () => {
  test("never loads or removes another principal's rows", async () => {
    const database = memoryDatabase();
    const alice = createPrincipalDispatchOutbox(database, "user-alice");
    const bob = createPrincipalDispatchOutbox(database, "user-bob");

    await alice.enqueue(entry("a", 2));
    await bob.enqueue(entry("b", 1));

    expect((await alice.load()).map((row) => row.id)).toEqual(["a"]);
    expect((await bob.load()).map((row) => row.id)).toEqual(["b"]);

    await alice.remove("b");
    expect((await bob.load()).map((row) => row.id)).toEqual(["b"]);
  });

  test("round-trips replay metadata in stable creation order", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    await outbox.enqueue({ ...entry("later", 20), attempts: 4 });
    await outbox.enqueue(entry("earlier", 10));

    expect(await outbox.load()).toEqual([
      entry("earlier", 10),
      { ...entry("later", 20), attempts: 4 },
    ]);
  });

  test("rejects an empty principal binding", () => {
    expect(() => createPrincipalDispatchOutbox(memoryDatabase(), "")).toThrow(
      "principal",
    );
  });

  test("surfaces an enqueue storage failure synchronously", () => {
    const database = memoryDatabase();
    database.runSync = () => {
      throw new Error("disk unavailable");
    };
    const outbox = createPrincipalDispatchOutbox(database, "user-a");

    let thrown: unknown;
    try {
      outbox.enqueue(entry("not-durable", 1));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("disk unavailable");
  });

  test("middleware reports parked only after the native row exists", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    const store = middlewareHarness(outbox);

    await expect(store.createThing("intent-a")).rejects.toEqual(
      new DispatchNotWiredError("createThing", true),
    );
    expect((await outbox.load()).map((row) => row.action)).toEqual([
      "createThing",
    ]);
  });

  test("middleware propagates a failed native insert instead of parked:true", () => {
    const database = memoryDatabase();
    database.runSync = () => {
      throw new Error("disk unavailable");
    };
    const store = middlewareHarness(
      createPrincipalDispatchOutbox(database, "user-a"),
    );

    expect(() => store.createThing("intent-a")).toThrow("disk unavailable");
  });
});

describe("mobile dispatch outbox update (the engine's atomic row rewrite)", () => {
  // The engine's own bookkeeping on a row: it must survive a store and a reload.
  const engineRow = (id: string, ts: number): MobileDispatchOutboxEntry => ({
    ...entry(id, ts),
    owner: "page-1",
    sentAt: ts + 1,
    locks: [{ key: `tasks:${id}:title`, lock: "l.1" }],
    forced: ["tasks\u0000x\u0000title"],
    overtakes: ["older"],
  });

  test("load keeps every field the engine wrote on the row", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    outbox.enqueue(engineRow("a", 10));
    expect(await outbox.load()).toEqual([engineRow("a", 10)]);
  });

  test("rewrites a parked row in place", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    outbox.enqueue(engineRow("a", 10));
    await outbox.update("a", (e) => ({ ...e, acked: true, patches: { tasks: {} } }));
    expect(await outbox.load()).toEqual([{ ...engineRow("a", 10), acked: true, patches: { tasks: {} } }]);
  });

  test("never brings back a row removed before the rewrite", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    outbox.enqueue(engineRow("a", 10));
    await outbox.remove("a");
    await outbox.update("a", (e) => ({ ...e, acked: true }));
    expect(await outbox.load()).toEqual([]);
  });

  test("an edit that returns nothing leaves the row as it was", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    outbox.enqueue(engineRow("a", 10));
    await outbox.update("a", () => undefined);
    expect(await outbox.load()).toEqual([engineRow("a", 10)]);
  });

  test("touches only its own principal's row", async () => {
    const database = memoryDatabase();
    const alice = createPrincipalDispatchOutbox(database, "user-a");
    const bob = createPrincipalDispatchOutbox(database, "user-b");
    alice.enqueue(engineRow("same", 10));
    bob.enqueue(engineRow("same", 10));
    await alice.update("same", (e) => ({ ...e, acked: true }));
    expect((await alice.load())[0]?.acked).toBe(true);
    expect((await bob.load())[0]?.acked).toBeUndefined();
  });

  test("a storage failure rejects, so the engine sees storage failing", async () => {
    const database = memoryDatabase();
    const outbox = createPrincipalDispatchOutbox(database, "user-a");
    outbox.enqueue(engineRow("a", 10));
    database.runSync = () => {
      throw new Error("disk unavailable");
    };
    await expect(outbox.update("a", (e) => ({ ...e, acked: true }))).rejects.toThrow("disk unavailable");
  });

  test("wired like web, the middleware marks an acknowledged row acked on disk before removing it", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    const edits: Array<Record<string, unknown> | undefined> = [];
    const removed: string[] = [];
    let state: any;
    const wrapped = mutativeMiddleware(
      () => ({
        records: {} as Record<string, unknown>,
        createThing: asyncAction(function (this: any, id: string) {
          this.records[id] = { id };
        }),
      }),
      { retryDelays: [] },
    )((next: any) => { state = next; }, () => state, {});
    state = wrapped;
    wrapped._setOutbox(
      outbox.enqueue,
      async (id: string) => { removed.push(id); await outbox.remove(id); },
      outbox.load,
      async (id: string, edit: (e: MobileDispatchOutboxEntry) => MobileDispatchOutboxEntry | undefined) => {
        await outbox.update(id, (e) => { const next = edit(e); edits.push(next as any); return next; });
      },
    );
    wrapped._setDispatch(async () => ({}));
    await wrapped.createThing("intent-a");
    await new Promise((r) => setTimeout(r, 20));
    expect(edits.some((e) => e?.acked === true)).toBe(true);
    // The engine may remove an acknowledged row through more than one path; every removal names that row.
    expect(new Set(removed).size).toBe(1);
    expect(await outbox.load()).toEqual([]);
  });
});

describe("mobile dispatch outbox after an OTA update (rows the old 7-field loader wrote)", () => {
  // What a build before ade48a031 stored: only these fields, no engine bookkeeping.
  const oldRow = (id: string, ts: number) =>
    JSON.stringify({ id, action: "createThing", args: [id], patches: undefined, result: undefined, ts, attempts: 1 });
  const UPSERT = "INSERT INTO mobile_dispatch_outbox (principal_id, id, entry_json, ts) VALUES (?, ?, ?, ?)";

  test("an old row loads, and update() rewrites it without throwing or dropping it", async () => {
    const database = memoryDatabase();
    database.runSync(UPSERT, "user-a", "old-1", oldRow("old-1", 10), 10);
    const outbox = createPrincipalDispatchOutbox(database, "user-a");
    expect((await outbox.load()).map((e) => [e.id, e.action, e.attempts])).toEqual([["old-1", "createThing", 1]]);
    await outbox.update("old-1", (e) => ({ ...e, sentAt: 11 }));
    expect(await outbox.load()).toEqual([{ id: "old-1", action: "createThing", args: ["old-1"], ts: 10, attempts: 1, sentAt: 11 }]);
  });

  test("an old row is sent by the drain and removed once acknowledged", async () => {
    const database = memoryDatabase();
    // A recent row: the drain drops rows too old to replay.
    const now = Date.now();
    database.runSync(UPSERT, "user-a", "old-1", oldRow("old-1", now), now);
    const outbox = createPrincipalDispatchOutbox(database, "user-a");
    const sent: Array<[string, unknown]> = [];
    let state: any;
    const wrapped = mutativeMiddleware(
      () => ({ records: {} as Record<string, unknown>, createThing: asyncAction(function (this: any, id: string) { this.records[id] = { id }; }) }),
      { retryDelays: [] },
    )((next: any) => { state = next; }, () => state, {});
    state = wrapped;
    wrapped._setDispatch(async (action: string, args: unknown) => { sent.push([action, args]); return {}; });
    wrapped._setOutbox(outbox.enqueue, outbox.remove, outbox.load, outbox.update);
    wrapped._drainOutbox();
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toEqual([["createThing", ["old-1"]]]);
    expect(await outbox.load()).toEqual([]);
  });
});
