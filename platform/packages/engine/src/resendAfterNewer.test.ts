// RC30 proof cases (jx70wn8): a page's send leaves and never answers, the page
// dies, and a page that adopts its outbox writes the cell again. The newer
// write is not held (the old send has no outcome), and the drain's re-send of
// the old row carries only the cells no newer write owns: the server keeps
// the newer value, and an old row left with other cells is sent, not retired.
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "r".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "resend-after-newer",
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: {},
  },
  syncRegistry: {},
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function page(outbox: Map<string, OutboxEntry>) {
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: { [R]: { _id: R, title: "t0", n: 0 } } as Record<string, any>,
      pending: {},
      setBoth: action(function (this: any, title: string, n: number) { this.items[R].title = title; this.items[R].n = n; }),
      setTitle: action(function (this: any, title: string) { this.items[R].title = title; }),
    }),
    CONFIG,
    { retryDelays: [], lockManager: null, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: () => {} });
  state = w;
  w._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
  );
  return { w, get: () => state };
}

describe("an old send with no outcome, re-sent after a newer write of its cell", () => {
  it("the server keeps the newer value, and the re-send still delivers the old row's other cell", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p1 = page(outbox);
    // The old send leaves and never answers; the page dies with it on the wire.
    p1.w._setDispatch(() => new Promise(() => {}));
    p1.get().setBoth("old", 7);
    await sleep(20);
    expect([...outbox.values()][0]!.sentAt).toBeDefined();
    p1.w._clearRuntimeBindings();

    const p2 = page(outbox);
    const server = { title: "t0", n: 0 };
    const sends: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    p2.w._setDispatch(async (_a: string, _args: any, patches: any) => {
      const f = patches?.item_rows?.[R] ?? {};
      sends.push(JSON.stringify(f));
      // The drain's first send waits until the newer write has gone out.
      if (sends.length === 1 && f.title === undefined && "n" in f) await gate;
      Object.assign(server, f);
      return {};
    });
    // The adopting page writes the title again before its drain's re-send lands.
    p2.get().setTitle("new");
    await sleep(30);
    release();
    await sleep(60);
    expect(server.title).toBe("new");
    expect(server.n).toBe(7);
    // The old row went out, without the title the newer write owns.
    expect(sends.some((s) => s === JSON.stringify({ n: 7 }))).toBe(true);
    expect(sends.some((s) => s.includes('"old"'))).toBe(false);
    expect(outbox.size).toBe(0);
  });
});
