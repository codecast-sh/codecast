// RC43 soak 106499: a write's lock was displaced by a later write of the same cell. The server acknowledged the first
// write, then refused the second, and the rollback brought the first write's lock back. Its send was already answered,
// so nothing retired it: the cell kept the first value over every later server value of the field.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const KEY = `items:${A}:n`;
const CONFIG: PlatformConfig = {
  dbName: "acked-prior-refused",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function store(landLocksOnAck: boolean) {
  const platform = createLocalFirstStore<any>({ ...CONFIG, landLocksOnAck }, () => ({
    items: {},
    pending: {},
    setN: action(function (this: any, id: string, n: number) { this.items[id].n = n; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }));
  const s = platform.useStore;
  s.setState({ items: { [A]: { _id: A, n: 3, updated_at: 1 } } } as any);
  const outbox = new Map<string, OutboxEntry>();
  s.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)),
  );
  // Each send waits for the test to answer it, in the order sent.
  const answers: Array<{ ok: () => void; refuse: () => void }> = [];
  s.getState()._setDispatch(() => new Promise((res, rej) => {
    answers.push({ ok: () => res({}), refuse: () => rej(new Error("Uncaught Error: refused")) });
  }));
  return { s, answers };
}

async function plantDisplaceAckRefuse(landLocksOnAck: boolean) {
  const { s, answers } = store(landLocksOnAck);
  s.getState().setN(A, 2);
  await sleep(20);
  s.getState().setN(A, 4);
  await sleep(20);
  answers[0].ok();
  await sleep(20);
  expect(answers.length).toBe(2);
  answers[1].refuse();
  await sleep(20);
  return s;
}

// Codecast retires its own locks (landLocksOnAck false, the soak's web-codecast camps): there the re-planted lock
// hides another writer's later value. With landing on ack, the old engine marked it landed and only the first case failed.
for (const landLocksOnAck of [false, true]) describe(`landLocksOnAck ${landLocksOnAck}: a refused write never brings back a displaced lock whose own send the server acknowledged (RC43 106499)`, () => {
  it("the cell shows the acked value with no lock", async () => {
    const s = await plantDisplaceAckRefuse(landLocksOnAck);
    expect(s.getState().pending[KEY]).toBeUndefined();
    expect(s.getState().items[A].n).toBe(2);
  });

  it("another writer's later value of the field lands", async () => {
    const s = await plantDisplaceAckRefuse(landLocksOnAck);
    s.getState().syncItems([{ _id: A, n: 7, updated_at: 3 }]);
    expect(s.getState().items[A].n).toBe(7);
    expect(s.getState().pending[KEY]).toBeUndefined();
  });
});
