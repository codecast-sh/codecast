// RC30, soak fuzz 400217 (jx70wn8): a sent row with no outcome holds no newer write of its cells, because a re-send of
// it is trimmed of the cells the newer write owns (laterOwned). An element write (pushTag) owns no cell it appends to,
// so no trim keeps a whole-array re-send off it. A sent row still holds a newer write's element cells, so the re-send
// lands first and the element after it.
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "t".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "element-hold",
  dbVersion: 1,
  registry: { items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } }, pending: {} },
  syncRegistry: {},
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function page(outbox: Map<string, OutboxEntry>) {
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: { [R]: { _id: R, tags: [] as string[] } } as Record<string, any>,
      pending: {},
      setTags: action(function (this: any, tags: string[]) { this.items[R].tags = tags; }),
      pushTag: action(function (this: any, tag: string) { this.items[R].tags.push(tag); }),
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

describe("an element write behind a sent whole-array write (400217)", () => {
  it("a dead page's setTags went out with no outcome: the adopter's pushTag waits for its re-send, and both tags land", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p1 = page(outbox);
    // The setTags leaves and never answers; its page dies with it on the wire.
    p1.w._setDispatch(() => new Promise(() => {}));
    p1.get().setTags(["r"]);
    await sleep(20);
    expect([...outbox.values()][0]!.sentAt).toBeDefined();
    p1.w._clearRuntimeBindings();
    const p2 = page(outbox);
    const server = { tags: [] as string[] };
    const arrived: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    p2.w._setDispatch(async (a: string, _args: any, patches: any) => {
      arrived.push(a);
      if (a === "setTags") { await gate; const t = patches?.item_rows?.[R]?.tags; if (Array.isArray(t)) server.tags = t; }
      else if (a === "pushTag") { const el = patches?.item_rows?.[R]?.tags; for (const v of Object.values(el ?? {})) if (!server.tags.includes(v as string)) server.tags = [...server.tags, v as string]; }
      return {};
    });
    // The adopting page's drain re-sends the setTags (held at the gate); meanwhile the user appends p.
    await sleep(10);
    p2.get().pushTag("p");
    await sleep(10);
    release();
    await sleep(80);
    expect(arrived.indexOf("setTags")).toBeLessThan(arrived.indexOf("pushTag"));
    expect(server.tags).toEqual(["r", "p"]);
  });
});
