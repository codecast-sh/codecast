// A user write whose durable outbox write fails while its page lives on (an
// aborted transaction, a transient storage error) is written again, so it is
// on disk and goes out when dispatch is bound (rc12-cand-486 a.title).
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "q".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "enqueue-retry",
  dbVersion: 1,
  registry: { items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } }, pending: {} },
  syncRegistry: {},
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a failed outbox write is written again", () => {
  it("the write reaches disk after an aborted first attempt and is sent once dispatch is bound", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let failNext = 1;
    let state: any;
    const w = mutativeMiddleware(
      () => ({ items: { [R]: { _id: R, title: "b" } } as Record<string, any>, pending: {}, rename: action(function (this: any, t: string) { this.items[R].title = t; }) }),
      CONFIG,
      { retryDelays: [], lockManager: null, stampClock: null },
    )((x: any) => { state = x; }, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry) => {
        if (failNext > 0) { failNext--; throw new DOMException("A request was aborted", "AbortError"); }
        outbox.set(e.id, structuredClone(e));
      },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
    );
    state.rename("k1");
    await sleep(2500);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["rename"]);
    const sent: string[] = [];
    state._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(30);
    expect(sent).toEqual(["rename"]);
  });

  it("a write whose outbox write never succeeds is still sent from memory while its page lives (idbFail floor)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let state: any;
    const w = mutativeMiddleware(
      () => ({ items: { [R]: { _id: R, title: "b", n: 0 } } as Record<string, any>, pending: {},
        rename: action(function (this: any, t: string) { this.items[R].title = t; }),
        setN: action(function (this: any, v: number) { this.items[R].n = v; }) }),
      CONFIG,
      { retryDelays: [], lockManager: null, stampClock: null },
    )((x: any) => { state = x; }, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async () => { throw new DOMException("quota", "QuotaExceededError"); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
    );
    // Offline: neither write goes out live; both must be sent once dispatch is bound.
    state.rename("k1");
    state.setN(5);
    await sleep(50);
    expect(outbox.size).toBe(0);
    const sent: string[] = [];
    state._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(50);
    expect(sent).toEqual(["rename", "setN"]);
    // Delivered: nothing is sent again on the next drain.
    state._drainOutbox();
    await sleep(30);
    expect(sent).toEqual(["rename", "setN"]);
  });

  it("this page's older row on disk and newer row in memory go out from this page alone, in order, so the newer value lands last; a live peer sends neither", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const held = new Set<string>();
    const lockManager = {
      request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
        if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
        held.add(name);
        return Promise.resolve(cb({ name }));
      },
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
    };
    let failWrites = false;
    const make = () => {
      let state: any;
      const w = mutativeMiddleware(
        () => ({ items: { [R]: { _id: R, title: "b", n: 0 } } as Record<string, any>, pending: {},
          rename: action(function (this: any, t: string) { this.items[R].title = t; this.items[R].n = 1; }),
          retitle: action(function (this: any, t: string) { this.items[R].title = t; }) }),
        CONFIG,
        { retryDelays: [], lockManager, stampClock: null },
      )((x: any) => { state = x; }, () => state, { setState: () => {} });
      state = w;
      w._setOutbox(
        async (e: OutboxEntry) => { if (failWrites) throw new DOMException("quota", "QuotaExceededError"); outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      );
      return () => state;
    };
    const a = make();
    a().rename("older");     // on disk
    await sleep(20);
    failWrites = true;
    a().retitle("newer");    // memory only
    await sleep(50);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["rename"]);
    // A live peer drains: this page's rows are its own to send (its owner lock is held).
    const peerSent: string[] = [];
    const b = make();
    b()._setDispatch(async (x: string) => { peerSent.push(x); return {}; });
    await sleep(40);
    expect(peerSent).toEqual([]);
    // This page drains: the older row first, then the newer one, held behind it (F22: a page's own rows go in its own order).
    const sent: Array<{ a: string; p: any }> = [];
    a()._setDispatch(async (x: string, _args: any, p: any) => { sent.push({ a: x, p }); return {}; });
    await sleep(60);
    expect(sent.map((x) => x.a)).toEqual(["rename", "retitle"]);
    expect(sent[0]!.p?.item_rows?.[R]?.n).toBe(1);
    expect(sent[1]!.p?.item_rows?.[R]?.title).toBe("newer");
    expect(outbox.size).toBe(0);
  });

  it("a memory-only row of the outgoing account is never sent after the account boundary", async () => {
    let state: any;
    const w = mutativeMiddleware(
      () => ({ items: { [R]: { _id: R, title: "b" } } as Record<string, any>, pending: {}, rename: action(function (this: any, t: string) { this.items[R].title = t; }) }),
      CONFIG,
      { retryDelays: [], lockManager: null, stampClock: null },
    )((x: any) => { state = x; }, () => state, { setState: () => {} });
    state = w;
    const enqueue = async () => { throw new DOMException("quota", "QuotaExceededError"); };
    const remove = async () => {};
    const load = async () => [] as OutboxEntry[];
    w._setOutbox(enqueue, remove, load);
    state.rename("under-A");
    await sleep(30);
    // The account switches: the same outbox functions, the next account's binding.
    w._clearRuntimeBindings();
    w._setOutbox(enqueue, remove, load);
    const sent: string[] = [];
    state._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual([]);
  });

  it("a copy waiting to retry after a transient answer is not sent again once another copy of the same write was acknowledged (outboxwide 286, F36)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let state: any;
    const w = mutativeMiddleware(
      () => ({ items: { [R]: { _id: R, title: "b" } } as Record<string, any>, pending: {}, rename: action(function (this: any, t: string) { this.items[R].title = t; }) }),
      CONFIG,
      { retryDelays: [60], lockManager: null, stampClock: null },
    )((x: any) => { state = x; }, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
    );
    const answers: Array<{ ok: () => void; fail: (e: unknown) => void }> = [];
    const sends: string[] = [];
    const held = (tag: string) => (a: string) => { sends.push(`${tag}:${a}`); return new Promise((res, rej) => answers.push({ ok: () => res({}), fail: rej })); };
    w._setDispatch(held("A"));
    state.rename("k1");            // copy 1 on binding A
    await sleep(20);
    w._setDispatch(null);          // offline
    w._setDispatch(held("B"));     // online: the drain sends copy 2
    await sleep(30);
    expect(sends).toEqual(["A:rename", "B:rename"]);
    answers[1]!.fail(new Error("Your request timed out")); // copy 2: transient, a retry is scheduled
    await sleep(5);
    answers[0]!.ok();              // copy 1: acknowledged
    await sleep(150);
    expect(sends).toEqual(["A:rename", "B:rename"]);
  });
});
