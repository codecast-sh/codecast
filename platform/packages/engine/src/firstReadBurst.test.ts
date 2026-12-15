// Writes a page makes while its first outbox read is still running wait for that read, then go behind the held rows
// they overlap. The read parks this page's own rows that reached disk meanwhile, so each write found the others held
// and parked behind all of them, newer ones included: every row named the others in `after` and none was ever sent
// (codecast store/__tests__/tabActionOutbox.guard.test.ts, RC41 to RC44). A write parks only behind rows made before it.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const B = "b".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "first-read-burst",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A page whose first outbox read takes `readMs`; every send is answered ok at once.
function page(landLocksOnAck: boolean, readMs: number) {
  const platform = createLocalFirstStore<any>({ ...CONFIG, landLocksOnAck }, () => ({
    items: {},
    pending: {},
    setN: action(function (this: any, id: string, n: number) { this.items[id].n = n; }),
    setTitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
  }));
  const s = platform.useStore;
  s.setState({ items: { [A]: { _id: A, n: 0, title: "", updated_at: 1 }, [B]: { _id: B, n: 0, updated_at: 1 } } } as any);
  const outbox = new Map<string, OutboxEntry>();
  s.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => { await sleep(readMs); return [...outbox.values()].map((e) => structuredClone(e)); },
  );
  const sent: Array<{ action: string; args: unknown[] }> = [];
  s.getState()._setDispatch((action: string, args: unknown[]) => { sent.push({ action, args }); return Promise.resolve({}); });
  return { s, sent, outbox };
}
// The drain sets its first read after an await (the live owners); a burst a moment later lands inside the read.
const intoFirstRead = () => sleep(5);

// No durable row of this page may wait on a row the page made after it: that is the cycle.
function newerInAfter(outbox: Map<string, OutboxEntry>): string[] {
  const rows = [...outbox.values()];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: string[] = [];
  for (const r of rows) for (const a of r.after ?? []) {
    const o = byId.get(a);
    if (o && o.owner === r.owner && (o.ts > r.ts || (o.ts === r.ts && o.id > r.id))) out.push(`${r.action}(${r.id}) after newer ${o.action}(${o.id})`);
  }
  return out;
}

for (const landLocksOnAck of [false, true]) describe(`landLocksOnAck ${landLocksOnAck}: overlapping writes made during the first outbox read`, () => {
  it("three writes of one cell are all sent, in the order made, and the last value stays", async () => {
    const { s, sent, outbox } = page(landLocksOnAck, 40);
    const before = (globalThis as any).__engineStats?.afterNamesNewer ?? 0;
    await intoFirstRead();
    s.getState().setN(A, 1);
    s.getState().setN(A, 2);
    s.getState().setN(A, 3);
    await sleep(60);
    expect(newerInAfter(outbox)).toEqual([]);
    await sleep(200);
    expect(sent.map((x) => x.args)).toEqual([[A, 1], [A, 2], [A, 3]]);
    expect(outbox.size).toBe(0);
    expect(s.getState().items[A].n).toBe(3);
    // The engine's own check of every durable put found no row waiting on a newer one.
    expect((globalThis as any).__engineStats?.afterNamesNewer ?? 0).toBe(before);
  });

  it("writes of one row's different fields and of another row all go out", async () => {
    const { s, sent, outbox } = page(landLocksOnAck, 40);
    await intoFirstRead();
    s.getState().setN(A, 5);
    s.getState().setTitle(A, "x");
    s.getState().setN(B, 6);
    s.getState().setN(A, 7);
    await sleep(200);
    expect(sent.map((x) => x.action)).toEqual(["setN", "setTitle", "setN", "setN"]);
    expect(sent.filter((x) => x.args[0] === A && x.action === "setN").map((x) => x.args[1])).toEqual([5, 7]);
    expect(outbox.size).toBe(0);
    expect(newerInAfter(outbox)).toEqual([]);
  });
});
