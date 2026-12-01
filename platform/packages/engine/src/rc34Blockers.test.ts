// RC34's three blockers from the RC33 soak, each as the smallest engine run that loses the write on RC33.
import { beforeEach, describe, expect, it } from "bun:test";
import { action, mutativeMiddleware, sync } from "./middleware";
import { createSyncEngine } from "./syncEngine";
import { _resetUndoStacks, performUndo } from "./undoStack";
import type { OutboxEntry, PlatformConfig } from "./types";

const R1 = "1".repeat(32);
const R2 = "2".repeat(32);
const R3 = "3".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const REGISTRY: PlatformConfig["registry"] = {
  items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
  pending: { persistence: { kind: "meta", key: "pending" } },
};

type Page = ReturnType<typeof page>;

// One window: a store over a shared outbox (a Map standing in for IndexedDB).
function page(outbox: Map<string, OutboxEntry>, config: Partial<PlatformConfig>, opts: { lockManager?: any; retryDelays?: number[] } = {}) {
  let state: any;
  const full = { dbName: "rc34", dbVersion: 1, registry: REGISTRY, syncRegistry: { items: { isDelta: true } }, landLocksOnAck: false, forceSameValueWrites: false, ...config } as PlatformConfig;
  const engine = createSyncEngine(full);
  const w = mutativeMiddleware(
    () => ({
      items: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      applyUndoPatches: action(function () {}),
      // Retitles each [id, title] pair: a patch-only edit, as the soak's editMany.
      editMany: action(function (this: any, pairs: Array<[string, string]>) { for (const [id, t] of pairs) this.items[id].title = t; }),
      // A note edit the server runs from its args (the text): it upserts the note row.
      noteEdit: action(function (this: any, id: string, text: string) { this.items[id] = { ...(this.items[id] ?? { _id: id }), text }; }),
      setTags: action(function (this: any, id: string, tags: string[]) { this.items[id].tags = tags; }),
      pushTag: action(function (this: any, id: string, tag: string) { this.items[id].tags.push(tag); }),
      push: sync(function (this: any, rows: any[]) { engine.syncTable(this, "items", rows, { isDelta: true }); }),
    }),
    full,
    { retryDelays: opts.retryDelays ?? [], lockManager: opts.lockManager ?? null, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: (p: any) => { state = { ...state, ...p }; } });
  state = w;
  w._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
  );
  return { w, get s() { return state; } };
}

type Sent = { action: string; args: any[]; rows: Record<string, any> };
const recorder = (p: Page, sent: Sent[], answer: () => Promise<unknown> = async () => ({})) =>
  p.w._setDispatch((a: string, args: any[], grouped: any) => { sent.push({ action: a, args, rows: structuredClone(grouped?.item_rows ?? {}) }); return answer(); });

beforeEach(() => _resetUndoStacks());

// RC33 soak nt-pdpr-604: a host edits a note (its text in the args) and is killed while the send is out. The note row
// exists on the server, so the adopting window holds it as a pushed row, but the dead page's include lock on it is not
// this window's. RC33 took that for the landing of a create and retired the row as delivered: the note's text never
// reached the server. Only a deduplicated create or a declared restore is delivered by its row existing.
describe("RC34 blocker 1 (RC33 soak 604): a dead page's sent row that the server's copy of its row does not deliver", () => {
  it("an adopted, already-sent note edit with an include lock on a row the server holds is sent, not retired", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    // The killed page's note edit: sent once (sentAt), never answered, its include lock on the note row.
    outbox.set("dead-1", {
      id: "dead-1", action: "noteEdit", args: [R1, "n1"], ts, sentAt: ts + 5, owner: "dead-host",
      patches: { item_rows: { [R1]: { _id: R1, text: "n1" } } },
      locks: [{ key: `items:${R1}`, storeKey: "items", recordId: R1, field: "", membership: "include", rowKey: "_id", lock: "dead.1", ts, value: undefined, prior: undefined, hadPrior: false }],
    } as any);
    const p = page(outbox, {});
    // The server already holds the note row (made by another writer), pushed to this window.
    p.s.push([{ _id: R1, title: "c", updated_at: 1 }]);
    const sent: Sent[] = [];
    recorder(p, sent);
    p.s._drainOutbox();
    await sleep(40);
    expect(sent.map((x) => `${x.action}:${x.args[1]}`)).toEqual(["noteEdit:n1"]);
  });
});

// RC33 soak nt-fd-869: row A writes R1.title = "x" and is on the wire. Row B writes R1.title = "x" again (a forced cell
// behind A's lock) and R2.title = "y", and is undone while its first attempt is out: the undo row records that it
// overtakes B. The page dies; the adopter drops B as overtaken, but on RC33 B's writer entry stayed in the index after
// its forced cells were forgotten, so it owned R1.title and A went out without it. A row that will never be sent owns
// no cell (ownsCell), and its writer entry is dropped (dropUnsentWriter).
describe("RC34 blocker 2 (RC33 soak 869): an overtaken row that will not be sent owns no cell", () => {
  it("the adopter sends the older row A with the cell the undone row B wrote as a forced same value", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const undo = { replayAction: "applyUndoPatches", stampFields: new Set(["updated_at"]), specs: { editMany: { label: () => "Edited" } } };
    const cfg = { undo, patchOnlyActions: ["editMany"] } as Partial<PlatformConfig>;
    const p1 = page(outbox, cfg);
    p1.s.push([{ _id: R1, title: "a", updated_at: 1 }, { _id: R2, title: "b", updated_at: 1 }, { _id: R3, title: "c", updated_at: 1 }]);
    // Every send hangs: the page dies with all of them out.
    p1.w._setDispatch(() => new Promise(() => {}));
    p1.s.editMany([[R1, "x"], [R3, "z"]]);
    await sleep(10);
    p1.s.editMany([[R1, "x"], [R2, "y"]]);
    await sleep(10);
    performUndo();
    await sleep(20);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.length).toBe(3);
    const [, b, u] = rows as [OutboxEntry, OutboxEntry, OutboxEntry];
    expect(b.forced).toEqual([`item_rows\u0000${R1}\u0000title`]);
    expect(u.overtakes).toEqual([b.id]);
    p1.w._clearRuntimeBindings();

    const p2 = page(outbox, cfg);
    p2.s.push([{ _id: R1, title: "a", updated_at: 1 }, { _id: R2, title: "b", updated_at: 1 }, { _id: R3, title: "c", updated_at: 1 }]);
    const sent: Sent[] = [];
    recorder(p2, sent);
    await sleep(80);
    // The undo row follows B, retired in that pass: it goes on the next one.
    p2.s._drainOutbox();
    await sleep(40);
    // B is never sent; A goes out whole, R1.title included, then the undo.
    expect(sent.map((x) => x.action)).toEqual(["editMany", "applyUndoPatches"]);
    expect(sent[0]!.rows).toEqual({ [R1]: { title: "x" }, [R3]: { title: "z" } });
    expect(sent[1]!.rows).toEqual({ [R2]: { title: "b" } });
    expect(outbox.size).toBe(0);
  });
});

// A lock manager shared by the windows of one origin: a request takes its lock for as long as the callback's promise
// is pending, so each window's owner lock stays held while it lives (outboxOwner.ts).
function locks() {
  const held = new Set<string>();
  return {
    held,
    request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
      held.add(name);
      return Promise.resolve(cb({ name }));
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  };
}

// RC33 soak 587: live window W2 writes setTags(n, []) offline; later live window W3 writes pushTag(n, "q"). At
// reconnect W3 drains first and sends its pushTag; W2's older setTags then lands last and wipes the tag. A row waits
// while another live window holds an older unsent row of one of its cells (heldByOlderElsewhere), so the cell's
// writes reach the server in the order they were made.
describe("RC34 blocker 3 (RC33 soak 587): cross-window write order at reconnect", () => {
  it("W3's later pushTag waits for W2's older offline setTags, so the server ends on [\"q\"]", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const w2 = page(outbox, {}, { lockManager: lm });
    const w3 = page(outbox, {}, { lockManager: lm });
    for (const w of [w2, w3]) w.s.push([{ _id: R1, title: "t", tags: ["a"], updated_at: 1 }]);
    await sleep(10);
    // Both windows alive, each holding its owner lock.
    expect([...lm.held].filter((n) => n.startsWith("platform-outbox-owner:")).length).toBe(2);
    // Offline in both (no dispatch bound): W2's setTags, then W3's pushTag, each parked on disk.
    w2.s.setTags(R1, []);
    await sleep(5);
    w3.s.pushTag(R1, "q");
    await sleep(10);
    expect([...outbox.values()].map((e) => e.action).sort()).toEqual(["pushTag", "setTags"]);
    // The server runs each call from its args.
    const server = { tags: ["a"] as string[], order: [] as string[] };
    const answer = (a: string, args: any[]) => {
      server.order.push(a);
      if (a === "setTags") server.tags = [...args[1]];
      if (a === "pushTag") server.tags = [...server.tags, args[1]];
      return Promise.resolve({});
    };
    // Reconnect: W3 drains first, then W2, then W3's next pass.
    w3.w._setDispatch((a: string, args: any[]) => answer(a, args));
    await sleep(30);
    w2.w._setDispatch((a: string, args: any[]) => answer(a, args));
    await sleep(30);
    w3.s._drainOutbox();
    await sleep(30);
    expect(server.order).toEqual(["setTags", "pushTag"]);
    expect(server.tags).toEqual(["q"]);
  });
});
