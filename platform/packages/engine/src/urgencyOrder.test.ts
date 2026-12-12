// Condition 2 (jx70wn8, RC30): the urgency a drain rebuilds from durable
// `after` lists (a row another row must follow goes first) never puts a row
// ahead of an older row that writes the same cell. Two dead pages left rows on
// disk: an older write of A.title and a newer one, the newer made urgent by a
// third row that must follow it. Whatever order the drain sends them in, the
// server ends on the newer value, in both page orders.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const B = "b".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "urgency-order",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function edit(id: string, owner: string, ts: number, row: string, title: string, prior: string, lock: string, after?: string[]): OutboxEntry {
  return {
    id, action: "rename", args: [row, title], ts, owner,
    patches: { item_rows: { [row]: { title } } },
    locks: [{ key: `items:${row}:title`, storeKey: "items", recordId: row, field: "title", value: title, ts, lock, prior, hadPrior: true }],
    ...(after ? { after } : {}),
  } as any;
}

async function run(olderOwner: string, newerOwner: string, fromArgs = false) {
  const outbox = new Map<string, OutboxEntry>();
  const t = Date.now() - 10_000;
  outbox.set("old-1", edit("old-1", olderOwner, t, A, "one", "zero", `${olderOwner}.1`));
  outbox.set("new-1", edit("new-1", newerOwner, t + 100, A, "two", "one", `${newerOwner}.1`));
  outbox.set("new-2", edit("new-2", newerOwner, t + 200, B, "x", "w", `${newerOwner}.2`, ["new-1"]));
  const platform = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.getState().syncItems([{ _id: A, title: "zero", updated_at: 1 }, { _id: B, title: "w", updated_at: 1 }]);
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  const server: Record<string, any> = { [A]: { title: "zero" }, [B]: { title: "w" } };
  const order: string[] = [];
  store.getState()._setDispatch(async (_a: string, args: any[], patches: any) => {
    order.push(`${args[0] === A ? "A" : "B"}=${patches?.item_rows?.[args[0]]?.title ?? "(trimmed)"}`);
    // A server that runs the call from its args (an args-only collection, ct-100597) writes what the args name,
    // whatever the patch kept; otherwise it applies the patch.
    if (fromArgs) server[args[0]] = { ...server[args[0]], title: args[1] };
    else for (const [id, f] of Object.entries((patches?.item_rows ?? {}) as Record<string, any>)) server[id] = { ...server[id], ...f };
    return {};
  });
  await sleep(80);
  return { order, server, left: outbox.size };
}

describe("condition 2: a rebuilt urgency never overtakes an older write of the same cell", () => {
  for (const fromArgs of [false, true])
  for (const [older, newer] of [["dead-a", "dead-b"], ["dead-b", "dead-a"]]) {
    it(`older row on ${older}, newer (urgent) row on ${newer}, server applies ${fromArgs ? "args" : "patches"}: the older write goes first and the server ends on the newer value`, async () => {
      const r = await run(older, newer, fromArgs);
      if (process.env.DEBUG_ORDER) process.stderr.write(`ORDER ${older}->${newer} ${fromArgs ? "args" : "patch"}: ${r.order.join(" ")}\n`);
      expect(r.left).toBe(0);
      expect(r.server[A].title).toBe("two");
      expect(r.server[B].title).toBe("x");
      // The older row's send (its A.title trimmed off or not: the newer write owns the cell) comes before the newer one.
      const olderAt = r.order.findIndex((o) => o === "A=one" || o === "A=(trimmed)");
      expect(olderAt).toBeGreaterThanOrEqual(0);
      expect(olderAt).toBeLessThan(r.order.indexOf("A=two"));
    });
  }
});
