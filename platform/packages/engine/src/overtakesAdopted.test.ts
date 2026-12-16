// Soak 104189 (RC29/RC30): a page sends s.n=1, and before it is answered
// writes s.n=2, which overtakes the first send (it writes back every cell of
// it). The newer send lands, its answer is lost, and the page dies. The page
// that adopts its outbox must not replay the overtaken s.n=1 over the s.n=2
// the server holds: the overtaking row records what it overtakes (overtakes),
// so the adopter drops that row as the writing page would have.
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "s".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "overtakes-adopted",
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: {},
  },
  syncRegistry: {},
  // setN's whole effect is its patch; argN stands for an action the server runs from its args (a note or doc edit,
  // ct-100597), and createRow makes a row.
  patchOnlyActions: ["setN", "setAt"],
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function page(outbox: Map<string, OutboxEntry>) {
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: { [R]: { _id: R, n: 0 } } as Record<string, any>,
      pending: {},
      setN: action(function (this: any, v: number) { this.items[R].n = v; }),
      argN: action(function (this: any, v: number) { this.items[R].n = v; }),
      createRow: action(function (this: any, id: string, v: number) { this.items[id] = { _id: id, n: v }; }),
      setAt: action(function (this: any, id: string, v: number) { this.items[id].n = v; }),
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

// A server that applies a write once: a send whose locks it already applied is refused for good, as an acked
// write's replay is (the harness's lock refusal).
function server() {
  const s = { n: 0, applied: new Set<string>(), log: [] as string[] };
  const apply = (patches: any, meta: any) => {
    const locks: string[] = (meta?.locks ?? []).map((l: any) => l.lock);
    if (locks.length > 0 && locks.every((l) => s.applied.has(l))) { s.log.push("refused"); throw new Error("Uncaught: write already applied"); }
    for (const l of locks) s.applied.add(l);
    const n = patches?.item_rows?.[R]?.n;
    s.log.push(`n=${n}`);
    if (n !== undefined) s.n = n;
  };
  return { s, apply };
}

describe("104189: an adopter never replays a send the newer write overtook", () => {
  it("the overtaken s.n=1 is dropped, and the server keeps the s.n=2 that landed", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const srv = server();
    const p1 = page(outbox);
    let calls = 0;
    p1.w._setDispatch((_a: string, _args: any, patches: any, _r: any, _c: any, meta: any) => {
      calls++;
      // The first send is lost on the way; the second lands, and its answer is lost with the page.
      if (calls === 2) srv.apply(patches, meta);
      return new Promise(() => {});
    });
    p1.get().setN(1);
    await sleep(10);
    p1.get().setN(2);
    await sleep(20);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.length).toBe(2);
    expect(rows[1]!.overtakes).toEqual([rows[0]!.id]);
    p1.w._clearRuntimeBindings();

    const p2 = page(outbox);
    p2.w._setDispatch(async (_a: string, _args: any, patches: any, _r: any, _c: any, meta: any) => { srv.apply(patches, meta); return {}; });
    await sleep(80);
    expect(srv.s.n).toBe(2);
    expect(srv.s.log).not.toContain("n=1");
    expect(outbox.size).toBe(0);
  });

  // jx70wn8 (RC30): dropping an overtaken row is safe only when the newer write re-creates all it does. An args-run
  // write or a create does more than the cells the newer write covers: the adopter still sends it, before the newer one.
  for (const kind of ["args-run", "create"] as const) {
    it(`an overtaken ${kind} write is still sent by the adopter, before the newer single-cell edit`, async () => {
      const outbox = new Map<string, OutboxEntry>();
      const row = kind === "create" ? "n".repeat(32) : R;
      const p1 = page(outbox);
      p1.w._setDispatch(() => new Promise(() => {}));
      if (kind === "create") p1.get().createRow(row, 1);
      else p1.get().argN(1);
      await sleep(10);
      // The newer single-cell edit of the same row, while the older send is still on its first attempt.
      if (kind === "create") p1.get().setAt(row, 2);
      else p1.get().setN(2);
      await sleep(20);
      const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
      expect(rows.length).toBe(2);
      expect(rows[1]!.overtakes ?? []).toEqual([]);
      p1.w._clearRuntimeBindings();
      const p2 = page(outbox);
      const sent: string[] = [];
      p2.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
      await sleep(80);
      expect(sent).toEqual(kind === "create" ? ["createRow", "setAt"] : ["argN", "setN"]);
      expect(outbox.size).toBe(0);
    });
  }
});
