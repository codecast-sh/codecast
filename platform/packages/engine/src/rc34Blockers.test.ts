// RC34's three blockers from the RC33 soak, and RC35's from the RC34 soak (104305), each as the smallest engine run
// that loses the write on the build before the fix.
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
  // Args-only, like codecast's docs: no dispatchTable, the server runs each call from its args.
  docs: { persistence: { kind: "collection", key: "docs" }, localFirst: true },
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
      docs: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      applyUndoPatches: action(function () {}),
      // Retitles each [id, title] pair: a patch-only edit, as the soak's editMany.
      editMany: action(function (this: any, pairs: Array<[string, string]>) { for (const [id, t] of pairs) this.items[id].title = t; }),
      // A note edit the server runs from its args (the text): it upserts the note row.
      noteEdit: action(function (this: any, id: string, text: string) { this.items[id] = { ...(this.items[id] ?? { _id: id }), text }; }),
      setTags: action(function (this: any, id: string, tags: string[]) { this.items[id].tags = tags; }),
      pushTag: action(function (this: any, id: string, tag: string) { this.items[id].tags.push(tag); }),
      createItem: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
      deleteItem: action(function (this: any, id: string) { delete this.items[id]; }),
      // A row another window made, as replication or the shared cache shows it: no server push confirms it.
      pushLocal: sync(function (this: any, rows: any[]) { for (const r of rows) this.items[r._id] = r; }),
      docEdit: action(function (this: any, id: string, text: string) { const r = this.docs[id]; if (r) r.text = text; else this.docs[id] = { _id: id, text }; }),
      pushDocs: sync(function (this: any, rows: any[]) { for (const r of rows) this.docs[r._id] = r; }),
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

// RC34 soak 104305: row X writes R1.title = "x" and is on the wire. Row W writes R1.title = "x" again (a forced
// same-value cell behind X's lock) and R2.title = "y". On RC34 W's forced cell counted as a write of R1.title, so W
// overtook X as if it carried X's value. W is undone while its first attempt is out; the undo writes back only what
// W changed (R2.title) and overtakes W. The page dies; the adopter drops X as overtaken by W and W as overtaken by
// the undo, and "x" never reaches the server. A forced cell overtakes nothing.
describe("RC35 blocker (RC34 soak 104305): a forced same-value cell does not overtake the send it restates", () => {
  it("after sent edit, same-value editMany, undo, kill and adoption, the adopter sends the real write's value", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const undo = { replayAction: "applyUndoPatches", stampFields: new Set(["updated_at"]), specs: { editMany: { label: () => "Edited" } } };
    const cfg = { undo, patchOnlyActions: ["editMany"] } as Partial<PlatformConfig>;
    const p1 = page(outbox, cfg);
    p1.s.push([{ _id: R1, title: "a", updated_at: 1 }, { _id: R2, title: "b", updated_at: 1 }]);
    // Every send hangs: the page dies with all of them out.
    p1.w._setDispatch(() => new Promise(() => {}));
    p1.s.editMany([[R1, "x"]]);
    await sleep(10);
    p1.s.editMany([[R1, "x"], [R2, "y"]]);
    await sleep(10);
    performUndo();
    await sleep(20);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.length).toBe(3);
    const [x, w, u] = rows as [OutboxEntry, OutboxEntry, OutboxEntry];
    expect(w.forced).toEqual([`item_rows\u0000${R1}\u0000title`]);
    // W overtakes nothing; the undo overtakes W alone.
    expect(w.overtakes ?? []).toEqual([]);
    expect(u.overtakes).toEqual([w.id]);
    p1.w._clearRuntimeBindings();

    const p2 = page(outbox, cfg);
    p2.s.push([{ _id: R1, title: "a", updated_at: 1 }, { _id: R2, title: "b", updated_at: 1 }]);
    const sent: Sent[] = [];
    recorder(p2, sent);
    await sleep(80);
    p2.s._drainOutbox();
    await sleep(40);
    // X goes out with "x"; W is never sent; the undo puts R2 back.
    expect(sent.map((s) => s.action)).toEqual(["editMany", "applyUndoPatches"]);
    expect(sent[0]!.args).toEqual([[[R1, "x"]]]);
    expect(sent[0]!.rows).toEqual({ [R1]: { title: "x" } });
    expect(sent[1]!.rows).toEqual({ [R2]: { title: "b" } });
    expect(outbox.size).toBe(0);
    expect(x.id).not.toBe(w.id);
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

// RC35 m30soak 300038 (shrink; a POST-RELEASE candidate, not in RC35: main30 has the same race, jx70wn8 2026-12-02).
// Two live windows edit one doc offline: W1 first, then W2. A doc edit is args-only (no patch, no cells), so the
// cell-keyed cross-window hold never saw that both write doc D. At reconnect W2 drained first, and W1's older edit
// landed last. An args-only row now waits behind another live window's older unsent row of a row it names by lock.
describe("Args-only cross-window write order (RC35 m30soak 300038)", () => {
  it("W2's later doc edit waits for W1's older offline edit of the same doc, so the server ends on W2's text", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    // Docs sync like codecast's, so an edit plants its field lock on the doc.
    const cfg = { syncRegistry: { items: { isDelta: true }, docs: { isDelta: true } } } as Partial<PlatformConfig>;
    const w1 = page(outbox, cfg, { lockManager: lm });
    const w2 = page(outbox, cfg, { lockManager: lm });
    for (const w of [w1, w2]) w.s.pushDocs([{ _id: R1, text: "d0" }]);
    await sleep(10);
    w1.s.docEdit(R1, "d2");
    await sleep(5);
    w2.s.docEdit(R1, "d1");
    await sleep(10);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["docEdit", "docEdit"]);
    const server = { text: "d0", order: [] as string[] };
    const answer = (a: string, args: any[]) => {
      if (a === "docEdit") { server.order.push(args[1]); server.text = args[1]; }
      return Promise.resolve({});
    };
    // Reconnect: W2 drains first, then W1, then W2's next pass.
    w2.w._setDispatch((a: string, args: any[]) => answer(a, args));
    await sleep(30);
    w1.w._setDispatch((a: string, args: any[]) => answer(a, args));
    await sleep(30);
    w2.s._drainOutbox();
    await sleep(30);
    expect(server.order).toEqual(["d2", "d1"]);
    expect(server.text).toBe("d1");
  });
});

// RC35 m30soak 300032 (full plan, jx70wn8 2026-12-02: the hold goes into RC35). W12 creates doc D offline (.4m, an
// include lock the server does not hold yet); W2, which has D from replication, edits it offline (.6x); W12 edits it
// again (.7d). W2's .6x waits for the create (waitsOnCreate's args-named branch); W12's .7d must wait for W2's older
// .6x, even while .6x is itself held behind .4m. The chain goes .4m, .6x, .7d and nothing stalls.
describe("Args-only hold behind a row that itself waits on a create (RC35 m30soak 300032)", () => {
  it("sends the create, then the other window's older edit, then the newer edit, and empties the outbox", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const cfg = { syncRegistry: { items: { isDelta: true }, docs: { isDelta: true } } } as Partial<PlatformConfig>;
    const w12 = page(outbox, cfg, { lockManager: lm });
    const w2 = page(outbox, cfg, { lockManager: lm });
    await sleep(10);
    w12.s.docEdit(R1, "d3"); // .4m: creates D
    await sleep(5);
    w2.s.pushDocs([{ _id: R1, text: "d3" }]); // W2 sees D through replication; the server has no D yet
    w2.s.docEdit(R1, "d2"); // .6x: older edit
    await sleep(5);
    w12.s.docEdit(R1, "d1"); // .7d: newer edit
    await sleep(10);
    expect(outbox.size).toBe(3);
    const server = { exists: false, text: undefined as string | undefined, order: [] as string[] };
    const answer = (a: string, args: any[]) => {
      if (a === "docEdit") { server.order.push(args[1]); server.exists = true; server.text = args[1]; }
      return Promise.resolve({});
    };
    // W2 reconnects first: its .6x must wait for W12's create.
    w2.w._setDispatch((a: string, args: any[]) => answer(a, args));
    await sleep(30);
    expect(server.order).toEqual([]);
    // W12 reconnects: the create goes, and its newer .7d waits for W2's older .6x.
    w12.w._setDispatch((a: string, args: any[]) => answer(a, args));
    await sleep(30);
    // Next passes in both windows.
    for (let i = 0; i < 3; i++) {
      w2.s._drainOutbox();
      await sleep(20);
      w12.s._drainOutbox();
      await sleep(20);
    }
    expect(server.order).toEqual(["d3", "d2", "d1"]);
    expect(server.text).toBe("d1");
    expect(outbox.size).toBe(0);
  });
});

// RC35 m30soak 300145, 300034, 300036, 300026 (jx70wn8 2026-12-02: rc35s4). A delete reached the server while an older
// create of its row was still on disk unconfirmed (the page's own, an adopted dead page's or a live peer's offline one),
// so it removed nothing and the create then brought the row back. A live delete now waits for every such create.
describe("RC35 rc35s4: a live delete waits for an older unconfirmed create of its row", () => {
  type Server = { rows: Set<string>; order: string[] };
  const serve = (server: Server, refuseCreate = false) => (a: string, args: any[]) => {
    if (a === "createItem") {
      if (refuseCreate) return Promise.reject(new Error("Uncaught Error: refused"));
      server.rows.add(args[0]); server.order.push(`create:${args[0]}`);
    }
    if (a === "deleteItem") { server.rows.delete(args[0]); server.order.push(`delete:${args[0]}`); }
    return Promise.resolve({});
  };

  it("the page's own create that failed once: the delete waits, the create lands, then the delete removes it", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    const server: Server = { rows: new Set(), order: [] };
    let fail = true;
    p.w._setDispatch((a: string, args: any[]) => (a === "createItem" && fail ? Promise.reject(new Error("network")) : serve(server)(a, args)));
    p.s.createItem(R1, "t");
    await sleep(20);
    expect(server.rows.has(R1)).toBe(false);
    p.s.deleteItem(R1);
    // The display shows it deleted at once.
    expect(p.s.items[R1]).toBeUndefined();
    await sleep(20);
    expect(server.order).toEqual([]);
    fail = false;
    for (let i = 0; i < 3; i++) { p.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`create:${R1}`, `delete:${R1}`]);
    expect(server.rows.has(R1)).toBe(false);
    expect(outbox.size).toBe(0);
  });

  it("a live peer's older offline create: the delete waits for it (300026)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const peer = page(outbox, {}, { lockManager: lm });
    const me = page(outbox, {}, { lockManager: lm });
    await sleep(10);
    peer.s.createItem(R1, "t"); // offline: parked on disk
    await sleep(10);
    me.s.pushLocal([{ _id: R1, title: "t" }]); // seen through replication; the server has no row yet
    const server: Server = { rows: new Set(), order: [] };
    me.w._setDispatch(serve(server));
    await sleep(20);
    me.s.deleteItem(R1);
    expect(me.s.items[R1]).toBeUndefined();
    await sleep(30);
    expect(server.order).toEqual([]);
    // The peer reconnects and sends its create; then this window's next pass sends the delete.
    peer.w._setDispatch(serve(server));
    await sleep(30);
    for (let i = 0; i < 3; i++) { me.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`create:${R1}`, `delete:${R1}`]);
    expect(server.rows.has(R1)).toBe(false);
  });

  it("an adopted dead page's create, acked but unseen and re-sent by the adopter: the delete waits for it (300036)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const dead = page(outbox, {}, { lockManager: lm });
    dead.w._setDispatch(() => new Promise(() => {})); // sent, never answered to this page
    dead.s.createItem(R1, "t");
    await sleep(20);
    const row = [...outbox.values()][0]!;
    expect(row.sentAt).toBeDefined();
    // The page dies; the server applied its create and the row was removed again since (its ack was never seen).
    dead.w._clearRuntimeBindings();
    lm.held.delete(`platform-outbox-owner:${row.owner}`);
    const server: Server = { rows: new Set(), order: [] };
    const me = page(outbox, {}, { lockManager: lm });
    me.s.pushLocal([{ _id: R1, title: "t" }]);
    let releaseCreate!: () => void;
    me.w._setDispatch((a: string, args: any[]) => {
      if (a === "createItem") return new Promise((resolve) => { releaseCreate = () => { server.rows.add(args[0]); server.order.push(`create:${args[0]}`); resolve({}); }; });
      return serve(server)(a, args);
    });
    await sleep(40); // this window adopts the dead page's row and re-sends the create: on the wire, unanswered
    expect(typeof releaseCreate).toBe("function");
    me.s.deleteItem(R1);
    expect(me.s.items[R1]).toBeUndefined();
    await sleep(30);
    expect(server.order).toEqual([]);
    releaseCreate();
    await sleep(20);
    for (let i = 0; i < 3; i++) { me.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`create:${R1}`, `delete:${R1}`]);
    expect(server.rows.has(R1)).toBe(false);
  });

  it("a lockless delete of a row known only through a live peer's unsent create waits for it (300026 full plan)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    // The app declares its delete actions: nothing else tells the engine a lockless, patchless write deletes.
    const cfg = { deleteActions: ["deleteItem"] } as Partial<PlatformConfig>;
    const peer = page(outbox, cfg, { lockManager: lm });
    const me = page(outbox, cfg, { lockManager: lm });
    await sleep(10);
    peer.s.createItem(R1, "t"); // offline: parked on disk; this window never receives the row
    await sleep(10);
    const server: Server = { rows: new Set(), order: [] };
    me.w._setDispatch(serve(server));
    await sleep(20);
    expect(me.s.items[R1]).toBeUndefined();
    me.s.deleteItem(R1); // no local row: the delete plants no lock
    await sleep(10);
    const mine = [...outbox.values()].find((e) => e.action === "deleteItem");
    expect(mine?.locks ?? []).toEqual([]);
    await sleep(20);
    expect(server.order).toEqual([]);
    peer.w._setDispatch(serve(server));
    await sleep(30);
    for (let i = 0; i < 3; i++) { me.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`create:${R1}`, `delete:${R1}`]);
    expect(server.rows.has(R1)).toBe(false);
  });

  it("rc35s5: a delete of a server-confirmed row with no known create is sent at once, and a kill right after still delivers it (300118)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "t", updated_at: 1 }]); // the server's row
    const sent: string[] = [];
    p.w._setDispatch((a: string, args: any[]) => { sent.push(`${a}:${args[0]}`); return new Promise(() => {}); });
    await sleep(10);
    p.s.deleteItem(R1);
    // Same tick: no outbox read awaited before the send.
    expect(sent).toEqual([`deleteItem:${R1}`]);
    // The page dies at once: the delete already left.
    p.w._clearRuntimeBindings();
    expect(sent).toEqual([`deleteItem:${R1}`]);
  });

  it("rc35s5: a server-confirmed row with an adopted dead page's unconfirmed create pending is still held, through the outbox snapshot (300036)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const dead = page(outbox, {}, { lockManager: lm });
    dead.w._setDispatch(() => new Promise(() => {}));
    dead.s.createItem(R1, "t");
    await sleep(20);
    const row = [...outbox.values()][0]!;
    dead.w._clearRuntimeBindings();
    lm.held.delete(`platform-outbox-owner:${row.owner}`);
    const server: Server = { rows: new Set(), order: [] };
    const me = page(outbox, {}, { lockManager: lm });
    // The server once pushed the row to this page (it landed, its ack unseen), so the store holds it as confirmed.
    me.s.push([{ _id: R1, title: "t", updated_at: 1 }]);
    let releaseCreate!: () => void;
    me.w._setDispatch((a: string, args: any[]) => {
      if (a === "createItem") return new Promise((resolve) => { releaseCreate = () => { server.rows.add(args[0]); server.order.push(`create:${args[0]}`); resolve({}); }; });
      return serve(server)(a, args);
    });
    await sleep(40); // the drain read the outbox (snapshot) and adopted the dead page's create: on the wire, unanswered
    me.s.deleteItem(R1);
    await sleep(30);
    expect(server.order).toEqual([]);
    releaseCreate();
    await sleep(20);
    for (let i = 0; i < 3; i++) { me.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`create:${R1}`, `delete:${R1}`]);
  });

  it("released when the create is refused for good", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    const server: Server = { rows: new Set(), order: [] };
    let mode: "fail" | "refuse" = "fail";
    p.w._setDispatch((a: string, args: any[]) => (a === "createItem" ? (mode === "fail" ? Promise.reject(new Error("network")) : serve(server, true)(a, args)) : serve(server)(a, args)));
    p.s.createItem(R1, "t");
    await sleep(20);
    p.s.deleteItem(R1);
    await sleep(20);
    expect(server.order).toEqual([]);
    mode = "refuse";
    for (let i = 0; i < 3; i++) { p.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`delete:${R1}`]);
    expect(outbox.size).toBe(0);
  });

  it("never waits on a newer create of the row", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const me = page(outbox, {}, { lockManager: lm });
    const peer = page(outbox, {}, { lockManager: lm });
    me.s.pushLocal([{ _id: R1, title: "t" }]);
    const server: Server = { rows: new Set([R1]), order: [] };
    me.w._setDispatch(() => new Promise(() => {})); // this window's sends hang: the delete is on the wire
    await sleep(10);
    me.s.deleteItem(R1);
    await sleep(10);
    peer.s.createItem(R1, "again"); // newer, offline
    await sleep(10);
    // A later delete of the row from this window is not held behind the peer's NEWER create.
    me.w._setDispatch(serve(server));
    me.s.pushLocal([{ _id: R2, title: "u" }]);
    me.s.deleteItem(R2);
    await sleep(30);
    expect(server.order).toContain(`delete:${R2}`);
  });
});

// RC35 rc35s5 (300026 shrink): a host applied a follower's replicated create as if the server had confirmed it, so a
// delete of the row went out at once, ahead of the follower's in-flight create. Rows a host applies from a follower are
// not server-confirmed until a server push carries them.
describe("RC35 rc35s5: a follower's replicated rows are not server-confirmed on the host", () => {
  type Server = { rows: Set<string>; order: string[] };
  const serve = (server: Server) => (a: string, args: any[]) => {
    if (a === "createItem") { server.rows.add(args[0]); server.order.push(`create:${args[0]}`); }
    if (a === "deleteItem") { server.rows.delete(args[0]); server.order.push(`delete:${args[0]}`); }
    return Promise.resolve({});
  };

  it("the host's delete of a follower's replicated row waits for the follower's create to land", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    const follower = page(outbox, {}, { lockManager: lm });
    const host = page(outbox, {}, { lockManager: lm });
    await sleep(10);
    let releaseCreate!: () => void;
    const server: Server = { rows: new Set(), order: [] };
    follower.w._setDispatch((a: string, args: any[]) => new Promise((resolve) => { releaseCreate = () => { serve(server)(a, args); resolve({}); }; }));
    follower.s.createItem(R1, "t"); // sent, unanswered
    await sleep(10);
    // The host takes the follower's row through replication.
    host.w._withRelayedApply(() => host.s.push([{ _id: R1, title: "t", updated_at: 1 }]));
    expect(host.w._unconfirmedRows("items", [R1])).toEqual([R1]);
    host.w._setDispatch(serve(server));
    await sleep(10);
    host.s.deleteItem(R1);
    await sleep(30);
    expect(server.order).toEqual([]);
    releaseCreate();
    await sleep(20);
    for (let i = 0; i < 3; i++) { host.s._drainOutbox(); await sleep(20); }
    expect(server.order).toEqual([`create:${R1}`, `delete:${R1}`]);
    expect(server.rows.has(R1)).toBe(false);
  });

  it("a server push of the row confirms it, and a later delete goes at once", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const host = page(outbox, {});
    host.w._withRelayedApply(() => host.s.push([{ _id: R1, title: "t", updated_at: 1 }]));
    expect(host.w._unconfirmedRows("items", [R1])).toEqual([R1]);
    host.s.push([{ _id: R1, title: "t", updated_at: 2 }]); // the server's word
    expect(host.w._unconfirmedRows("items", [R1])).toEqual([]);
    const sent: string[] = [];
    host.w._setDispatch((a: string, args: any[]) => { sent.push(`${a}:${args[0]}`); return new Promise(() => {}); });
    await sleep(10);
    host.s.deleteItem(R1);
    expect(sent).toEqual([`deleteItem:${R1}`]); // same tick
  });

  it("a host's same-value write of a follower's unconfirmed row goes out as a write (it is not the server's word)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const host = page(outbox, {});
    host.w._withRelayedApply(() => host.s.push([{ _id: R1, title: "t", updated_at: 1 }]));
    const sent: Array<Record<string, any>> = [];
    host.w._setDispatch((_a: string, _args: any[], grouped: any) => { sent.push(structuredClone(grouped?.item_rows ?? {})); return Promise.resolve({}); });
    await sleep(10);
    host.s.editMany([[R1, "t"]]);
    await sleep(10);
    expect(sent).toEqual([{ [R1]: { title: "t" } }]);
    // Once the server confirms the row, the same write is the server's word: a no-op, as before.
    host.s.push([{ _id: R1, title: "t", updated_at: 2 }]);
    sent.length = 0;
    host.s.editMany([[R1, "t"]]);
    await sleep(10);
    expect(sent.every((g) => Object.keys(g).length === 0)).toBe(true);
  });
});

// RC35 rc35s5 (300118 shrink): a page's own create acknowledged to it, then a delete before any push of the row. The
// row is the server's (its create landed), so the delete goes at once and survives a kill right after.
describe("RC35 rc35s5: a delete of a row whose own create this page saw acknowledged goes at once", () => {
  it("create, ack seen, delete with no push between, kill right after: the delete is already sent", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    const sent: string[] = [];
    p.w._setDispatch((a: string, args: any[]) => { sent.push(`${a}:${args[0]}`); return a === "createItem" ? Promise.resolve({}) : new Promise(() => {}); });
    await sleep(10);
    p.s.createItem(R1, "t");
    await sleep(20); // the create is acknowledged to this page; no push of the row follows
    expect(sent).toEqual([`createItem:${R1}`]);
    p.s.deleteItem(R1);
    expect(sent).toEqual([`createItem:${R1}`, `deleteItem:${R1}`]); // same tick
    p.w._clearRuntimeBindings(); // killed
    expect(sent).toEqual([`createItem:${R1}`, `deleteItem:${R1}`]);
  });
});

// RC35 soak 391 (mid-vis@fresh-km 6n.n): a page deletes a row its own createMany is still sending, then undoes the
// delete. rc35s4/rc35s5 parked the delete for the drain behind the create. When the create's answer came, the drain
// sent the delete and awaited that delete's answer before reaching anything else, so the page's other held rows, and
// the restore behind them, were still unsent when it closed gracefully. The adopter sent them after a newer acked edit.
// A delete waiting on its own page's live create now goes out live the moment the create is answered, and its restore
// follows it at once, as a restore follows a live delete, with no drain pass and no wait for the delete's answer.
describe("RC35 rc35s6: a delete waiting on its own page's live create is sent live when the create is answered (391)", () => {
  const undo = { replayAction: "applyUndoPatches", stampFields: new Set(["updated_at"]), specs: { deleteItem: { label: () => "Deleted" } } };
  const cfg = { undo } as Partial<PlatformConfig>;

  it("create answered: the delete and its undo's restore go out live, before the delete is answered and with no drain", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, cfg);
    const sent: string[] = [];
    let answerCreate!: () => void;
    p.w._setDispatch((a: string) => {
      sent.push(a);
      if (a === "createItem") return new Promise((resolve) => { answerCreate = () => resolve({}); });
      return new Promise(() => {}); // the delete and the restore are never answered while the page lives
    });
    p.s.createItem(R1, "t");
    await sleep(10);
    p.s.deleteItem(R1);
    await sleep(10);
    performUndo();
    await sleep(20);
    expect(sent).toEqual(["createItem"]);
    answerCreate();
    await sleep(20);
    expect(sent).toEqual(["createItem", "deleteItem", "applyUndoPatches"]);
  });

  it("the page dies before the create is answered: the delete and restore stay on disk behind it for the adopter", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, cfg);
    const sent: string[] = [];
    p.w._setDispatch((a: string) => { sent.push(a); return new Promise(() => {}); });
    p.s.createItem(R1, "t");
    await sleep(10);
    p.s.deleteItem(R1);
    await sleep(10);
    performUndo();
    await sleep(20);
    expect(sent).toEqual(["createItem"]);
    p.w._clearRuntimeBindings();
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.map((r) => r.action)).toEqual(["createItem", "deleteItem", "applyUndoPatches"]);
    expect(rows[1]!.after).toEqual([rows[0]!.id]);
    const adopter = page(outbox, cfg);
    const order: string[] = [];
    adopter.w._setDispatch((a: string) => { order.push(a); return Promise.resolve({}); });
    for (let i = 0; i < 4; i++) { adopter.s._drainOutbox(); await sleep(30); }
    expect(order).toEqual(["createItem", "deleteItem", "applyUndoPatches"]);
    expect(outbox.size).toBe(0);
  });
});

// RC36 soak 100248 (sweep@fresh-km, I1 on row a): a window edits a.title to "y" and deletes a while the edit is still
// pending. The server refuses both. The refused delete put the row back as it captured it, with the refused edit's "y"
// and the server's version, so every later push of a at that version was skipped and "y" stayed on screen for good.
// The row now comes back as the server last showed it, with only the writes still pending laid on.
describe("RC36 rc35s7: a refused delete puts its row back as the server showed it (100248)", () => {
  const refused = () => Promise.reject(new Error("Uncaught Error: refused"));

  it("a refused edit's optimistic value does not come back with the row", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "b", updated_at: 1 }]);
    let answerEdit!: (ok: boolean) => void;
    p.w._setDispatch((a: string) => {
      if (a === "editMany") return new Promise((resolve, reject) => { answerEdit = (ok) => (ok ? resolve({}) : reject(new Error("Uncaught Error: refused"))); });
      if (a === "deleteItem") return refused();
      return Promise.resolve({});
    });
    p.s.editMany([[R1, "y"]]);
    await sleep(10);
    p.s.deleteItem(R1); // captured while "y" is pending, then refused
    await sleep(20);
    answerEdit(false);
    await sleep(20);
    expect(p.s.items[R1]?.title).toBe("b");
    // A push at the version it already had changes nothing and must not need to.
    p.s.push([{ _id: R1, title: "b", updated_at: 1 }]);
    expect(p.s.items[R1]?.title).toBe("b");
  });

  it("the delete refused first, then the edit: the row shows the server's value once the edit is refused too", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "b", updated_at: 1 }]);
    p.w._setDispatch((a: string) => (a === "editMany" || a === "deleteItem" ? refused() : Promise.resolve({})));
    p.s.editMany([[R1, "y"]]);
    p.s.deleteItem(R1);
    await sleep(30);
    expect(p.s.items[R1]?.title).toBe("b");
    expect(p.s.pending[`items:${R1}:title`]).toBeUndefined();
  });

  it("an edit still pending when the delete is refused survives the rollback, with its lock", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "b", text: "t0", updated_at: 1 }]);
    p.w._setDispatch((a: string) => (a === "editMany" ? new Promise(() => {}) : a === "deleteItem" ? refused() : Promise.resolve({})));
    p.s.editMany([[R1, "y"]]); // in flight, unanswered
    await sleep(10);
    p.s.deleteItem(R1);
    await sleep(20);
    expect(p.s.items[R1]?.title).toBe("y");
    expect(p.s.items[R1]?.text).toBe("t0");
    expect(p.s.pending[`items:${R1}:title`]?.value).toBe("y");
  });
});

// RC36 soak 234 (mid@promote-default-pr): a live write parked behind a row of the running drain pass waited for that
// pass to end, and the pass waited on another row's unanswered send until the page died. A running pass now takes in
// rows parked after it read the outbox, chained by the same rule as its own.
describe("RC36 rc35s7: a running drain pass takes in rows parked after it started (234)", () => {
  const setup = () => {
    const t0 = Date.now() - 2000;
    // A dead page's rows: a row of R1 whose send is never answered; a note on R2 answered only when the test says;
    // and a write of R2's title, which follows that note (same record) and so is still unsent.
    const outbox = new Map<string, OutboxEntry>([
      ["hang-1", { id: "hang-1", action: "editMany", args: [[[R1, "h"]]], ts: t0, owner: "dead", patches: { item_rows: { [R1]: { title: "h" } } } } as any],
      ["gate-2", { id: "gate-2", action: "noteEdit", args: [R2, "n"], ts: t0 + 1, owner: "dead", patches: { item_rows: { [R2]: { text: "n" } } } } as any],
      ["dead-3", { id: "dead-3", action: "editMany", args: [[[R2, "s"]]], ts: t0 + 2, owner: "dead", patches: { item_rows: { [R2]: { title: "s" } } }, locks: [{ key: `items:${R2}:title`, storeKey: "items", recordId: R2, field: "title", value: "s", lock: "dead.3" }] } as any],
    ]);
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "a", updated_at: 1 }, { _id: R2, title: "b", text: "", updated_at: 1 }]);
    const sent: string[] = [];
    let answerGate!: () => void;
    p.w._setDispatch((_a: string, _args: any, grouped: any) => {
      const rows = grouped?.item_rows ?? {};
      if (rows[R1]) return new Promise(() => {});
      if (rows[R2]?.text !== undefined) return new Promise((resolve) => { answerGate = () => resolve({}); });
      const t = rows[R2]?.title;
      if (t !== undefined) sent.push(t);
      return Promise.resolve({});
    });
    return { p, sent, answer: () => answerGate() };
  };

  it("a live write parked behind the pass's unsent row goes out in the pass, while the pass still waits on R1", async () => {
    const { p, sent, answer } = setup();
    await sleep(30);
    expect(sent).toEqual([]);
    p.s.editMany([[R2, "z"]]); // held behind the dead page's unsent write of R2: parked during the pass
    await sleep(20);
    expect(sent).toEqual([]);
    answer();
    await sleep(40);
    expect(sent).toEqual(["s", "z"]);
  });

  it("a row parked during the pass and drained again by more calls is sent once, in order", async () => {
    const { p, sent, answer } = setup();
    await sleep(30);
    p.s.editMany([[R2, "z"]]);
    await sleep(5);
    p.s._drainOutbox();
    p.s._drainOutbox();
    await sleep(5);
    answer();
    await sleep(20);
    p.s._drainOutbox();
    await sleep(40);
    expect(sent).toEqual(["s", "z"]);
  });
});

// RC36 rc35s7: the drain chains a row on the rows that write its records. Records come from a row's cells and locks;
// its args name records only when nothing else does (a lockless declared delete). A title "b" is not record b.
describe("RC36 rc35s7: which rows the drain keeps serial", () => {
  const t0 = Date.now() - 2000;
  it("two rows whose string args coincide but whose records differ go out in parallel", async () => {
    const outbox = new Map<string, OutboxEntry>([
      ["d-1", { id: "d-1", action: "editMany", args: [[[R1, "b"]], "title"], ts: t0, owner: "dead", patches: { item_rows: { [R1]: { title: "b" } } } } as any],
      ["d-2", { id: "d-2", action: "editMany", args: [[[R2, "b"]], "title"], ts: t0 + 1, owner: "dead", patches: { item_rows: { [R2]: { title: "b" } } } } as any],
    ]);
    const p = page(outbox, {});
    const sent: string[] = [];
    p.w._setDispatch((_a: string, _args: any, grouped: any) => {
      const rows = grouped?.item_rows ?? {};
      if (rows[R1]) { sent.push("R1"); return new Promise(() => {}); }
      if (rows[R2]) sent.push("R2");
      return Promise.resolve({});
    });
    await sleep(40);
    expect(sent).toEqual(["R1", "R2"]);
  });

  it("a lockless declared delete still waits for the unanswered row of the record its args name", async () => {
    const outbox = new Map<string, OutboxEntry>([
      ["d-1", { id: "d-1", action: "editMany", args: [[[R2, "x"]]], ts: t0, owner: "dead", patches: { item_rows: { [R2]: { title: "x" } } } } as any],
      ["d-2", { id: "d-2", action: "deleteItem", args: [R2], ts: t0 + 1, owner: "dead", patches: {} } as any],
    ]);
    const p = page(outbox, { deleteActions: ["deleteItem"] } as Partial<PlatformConfig>);
    const sent: string[] = [];
    let answer!: () => void;
    p.w._setDispatch((a: string) => {
      sent.push(a);
      if (a === "editMany") return new Promise((resolve) => { answer = () => resolve({}); });
      return Promise.resolve({});
    });
    await sleep(40);
    expect(sent).toEqual(["editMany"]);
    answer();
    await sleep(40);
    expect(sent).toEqual(["editMany", "deleteItem"]);
  });
});

// RC37 stream 300024: a live delete of a row a live peer's create still holds is put twice, first with after=[]
// and then, once it parks behind that create, with after=[create]. A running drain pass took it in through the
// intake between those puts, and counted on disk only the rows it could deliver itself, so the peer's create was
// not there to hold it: the delete went out ahead of the create, and the create brought the row back.
describe("RC37 rc35s8: a delete put twice with a widening after during a pass stays behind its create", () => {
  it("the intake reads the first put, yet the delete waits for the live peer's create", async () => {
    const t0 = Date.now() - 2000;
    const outbox = new Map<string, OutboxEntry>([
      // A dead page's row whose send is never answered keeps this window's pass running.
      ["hang-1", { id: "hang-1", action: "editMany", args: [[[R1, "h"]]], ts: t0, owner: "dead", patches: { item_rows: { [R1]: { title: "h" } } } } as any],
    ]);
    const lm = locks();
    const cfg = { deleteActions: ["deleteItem"] } as Partial<PlatformConfig>;
    const me = page(outbox, cfg, { lockManager: lm });
    // A put that records an after lands 30 ms late, so a read in between sees the first put, with no after.
    me.w._setOutbox(
      async (e: OutboxEntry) => { if (e.after?.length) await sleep(30); outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
    );
    me.s.push([{ _id: R1, title: "a", updated_at: 1 }]);
    const sent: string[] = [];
    me.w._setDispatch((a: string, _args: any, grouped: any) => {
      if (grouped?.item_rows?.[R1]) return new Promise(() => {});
      sent.push(a);
      return Promise.resolve({});
    });
    await sleep(30); // this window adopts the dead page's row, and its pass hangs on it
    // A live peer whose create of R2 is on the wire and unanswered (300024: win13's createMany in flight).
    const peer = page(outbox, cfg, { lockManager: lm });
    peer.w._setDispatch(() => new Promise(() => {}));
    peer.s.createItem(R2, "t");
    await sleep(10);
    me.s.pushLocal([{ _id: R2, title: "t" }]);
    await sleep(30); // the pass is running, held on hang-1
    me.s.deleteItem(R2);
    // Another drain call (a reconnect, a tick) while the re-put is still landing: the intake reads the first put.
    await sleep(5);
    me.s._drainOutbox();
    await sleep(80);
    expect(sent).not.toContain("deleteItem");
  });
});

// RC37 stream 300081: a server push of a row arrived while this window's pending delete hid it (a delta push, so
// the row was skipped, not merged). The delete was then refused, and its rollback put back the row the delete had
// captured, older than what the server had sent; the window showed the old value and dropped a same-value write.
describe("RC37 rc35s9: a refused delete puts back the newest server row received while it was pending (300081)", () => {
  it("a delta push during the pending delete is what the row shows after the refusal", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "a", done: false, updated_at: 1 }]);
    let refuse!: () => void;
    p.w._setDispatch((a: string) => (a === "deleteItem" ? new Promise((_r, reject) => { refuse = () => reject(new Error("Uncaught Error: refused")); }) : Promise.resolve({})));
    p.s.deleteItem(R1);
    await sleep(10);
    expect(p.s.items[R1]).toBeUndefined();
    // The server's newer row arrives while the delete hides it.
    p.s.push([{ _id: R1, title: "a", done: true, updated_at: 2 }]);
    expect(p.s.items[R1]).toBeUndefined();
    refuse();
    await sleep(20);
    expect(p.s.items[R1]?.done).toBe(true);
    expect(p.s.items[R1]?.updated_at).toBe(2);
  });
});

// RC37 stream 300086: an args-only row (no patch cells) that writes several records names them in its args, and its
// locks may cover only some of them. The arg positions where its locked ids sit are its record positions, so a
// later row of the unlocked record still follows it. A text value that equals another record's id is not a record.
describe("RC37 rc35s9: records of an args-only row come from its locks and their arg positions (300086)", () => {
  const t0 = Date.now() - 2000;
  const docRow = (id: string, ts: number, pairs: Array<[string, string]>, locked: string[]) => ({
    id, action: "docEditMany", args: [pairs], ts, owner: "dead", patches: {},
    locks: locked.map((d, i) => ({ key: `docs:${d}:text`, storeKey: "docs", recordId: d, field: "text", value: "x", lock: `dead.${id}.${i}` })),
  }) as any;
  it("a later edit of the record its locks miss waits for the multi-record row", async () => {
    const D = "d".repeat(32), E = "e".repeat(32);
    const outbox = new Map<string, OutboxEntry>([
      ["m-1", docRow("m-1", t0, [[D, "x"], [E, "x"]], [D])], // locks only D; E is named only in its args
      ["e-2", docRow("e-2", t0 + 1, [[E, "y"]], [E])],
    ]);
    const p = page(outbox, {});
    const sent: string[] = [];
    let answer!: () => void;
    p.w._setDispatch((_a: string, args: any) => {
      sent.push(args[0].map((x: [string, string]) => x[0].slice(0, 1)).join(""));
      if (args[0].length === 2) return new Promise((resolve) => { answer = () => resolve({}); });
      return Promise.resolve({});
    });
    await sleep(40);
    expect(sent).toEqual(["de"]);
    answer();
    await sleep(40);
    expect(sent).toEqual(["de", "e"]);
  });

  it("a text value equal to another record's id does not make the rows serial", async () => {
    const D = "d".repeat(32), F = "f".repeat(32);
    const outbox = new Map<string, OutboxEntry>([
      ["m-1", docRow("m-1", t0, [[D, F]], [D])], // its text happens to equal F's id
      ["f-2", docRow("f-2", t0 + 1, [[F, "y"]], [F])],
    ]);
    const p = page(outbox, {});
    const sent: string[] = [];
    p.w._setDispatch((_a: string, args: any) => {
      sent.push(args[0][0][0].slice(0, 1));
      if (args[0][0][0] === D) return new Promise(() => {});
      return Promise.resolve({});
    });
    await sleep(40);
    expect(sent).toEqual(["d", "f"]);
  });
});

// RC37 soak 105296 (sweep@promote-km-pr, I6 stuck-lock tasks:h): a page creates a row, then deletes it while the
// create is unanswered, so the delete's exclude displaces the create's include lock. The create is acknowledged
// while displaced, then the delete is refused, and the rollback re-planted the include. Nothing was left to retire
// it: after another window's delete the server had no row, yet every live window kept showing it.
describe("RC38 rc35s10: a refused delete does not bring back an include lock whose create was acknowledged (105296)", () => {
  const run = async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    let answerCreate!: () => void;
    p.w._setDispatch((a: string) => {
      if (a === "createItem") return new Promise((resolve) => { answerCreate = () => resolve({}); });
      if (a === "deleteItem") return Promise.reject(new Error("Uncaught Error: refused"));
      return Promise.resolve({});
    });
    p.s.createItem(R1, "t");
    await sleep(10);
    p.s.deleteItem(R1); // displaces the create's include lock; waits behind the create
    await sleep(10);
    answerCreate(); // the create lands while its include is displaced
    await sleep(40); // the delete goes, and is refused
    return p;
  };

  it("after the refusal the row shows, as the server has it, with no lock left on it", async () => {
    const p = await run();
    expect(p.s.items[R1]?._id).toBe(R1);
    expect(p.s.pending[`items:${R1}`]).toBeUndefined();
  });

  it("the server's word on the row governs it again: a push of a newer value shows", async () => {
    const p = await run();
    expect(p.s.pending[`items:${R1}`]).toBeUndefined();
    p.s.push([{ _id: R1, title: "server", updated_at: 9 }]);
    expect(p.s.items[R1]?.title).toBe("server");
    expect(p.s.pending[`items:${R1}`]).toBeUndefined();
  });
});

// RC38 soak 795: a dead page's undo row that a trim emptied (no cells, no locks, args []) names no records. The drain
// treated it as unknown and made it a barrier: it waited on every row before it and every later row waited on it, so
// a page's own delete of an unrelated row sat behind unrelated unanswered sends until the page died. A row that names
// nothing writes nothing and orders with nothing; the barrier stays for a row whose args carry something the engine
// cannot read as records.
describe("RC39 rc35s11: an emptied row orders with nothing; an unreadable row is still a barrier (795)", () => {
  const t0 = Date.now() - 2000;
  const hang = { id: "hang-1", action: "editMany", args: [[[R1, "h"]]], ts: t0, owner: "dead", patches: { item_rows: { [R1]: { title: "h" } } } };
  const del = { id: "del-3", action: "deleteItem", args: [R2], ts: t0 + 2, owner: "dead", patches: {}, locks: [{ key: `items:${R2}`, storeKey: "items", recordId: R2, field: "", value: null, membership: "exclude", lock: "dead.3" }] };
  const run = async (middle: any) => {
    const outbox = new Map<string, OutboxEntry>([["hang-1", hang as any], ["mid-2", middle], ["del-3", del as any]]);
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: "a", updated_at: 1 }, { _id: R2, title: "b", updated_at: 1 }]);
    const sent: string[] = [];
    p.w._setDispatch((a: string, _args: any, grouped: any) => {
      sent.push(a);
      if (grouped?.item_rows?.[R1]) return new Promise(() => {}); // R1's row never answers
      return Promise.resolve({});
    });
    await sleep(40);
    return sent;
  };

  it("an emptied undo row does not hold a delete of another record behind an unanswered send", async () => {
    const emptied = { id: "mid-2", action: "applyUndoPatches", args: [], ts: t0 + 1, owner: "dead", patches: {} };
    expect(await run(emptied)).toContain("deleteItem");
  });

  it("a row whose args name nothing readable still orders its neighbours", async () => {
    const unreadable = { id: "mid-2", action: "applyUndoPatches", args: [42], ts: t0 + 1, owner: "dead", patches: {} };
    expect(await run(unreadable)).not.toContain("deleteItem");
  });
});

// RC40 soak 105048 (mid@promote-default): an offline page's editMany A titled several rows "b", and its later editMany B
// titled some of the same rows "a". B owns those cells, so a trim took them off A's row with their locks, while A's "b"
// entries stayed in pending as the priors B displaced. Both were refused at reconnect; A's refusal released only the
// locks its trimmed row still carried, and B's rollback put A's never-sent "b" back under A's locks, where nothing
// could retire it. A lock a trim took off its row now steps aside in a rollback, as a lock no send carries.
describe("RC41 rc35s13: a refused write's rollback skips the locks a trim took off an older write (105048)", () => {
  const S1 = "s1", S2 = "s2";
  const refused = () => Promise.reject(new Error("Uncaught Error: refused"));
  // Page P1, offline, writes A (R1, R2 "b") then B (R2 "a"). Another window (105048's win14, which heard B by
  // replication) trims B's cell off A's row on disk through the update hook; here the test makes that rewrite itself,
  // as trimRowsOnDisk's update does: R2's patch and its lock go. P1 still holds A's "b" on R2 in pending, displaced
  // under B's lock, and still has A's full row in memory.
  const trimmedByPeer = async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p1 = page(outbox, {});
    p1.s.push([{ _id: R1, title: S1, updated_at: 1 }, { _id: R2, title: S2, updated_at: 1 }]);
    p1.s.editMany([[R1, "b"], [R2, "b"]]);
    await sleep(5);
    p1.s.editMany([[R2, "a"]]);
    await sleep(10);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.length).toBe(2);
    const a = structuredClone(rows[0]);
    const ir = (a.patches as any).item_rows;
    delete ir[R2];
    a.locks = (a.locks ?? []).filter((l) => l.recordId !== R2);
    outbox.set(a.id, a);
    expect(p1.s.pending[`items:${R2}:title`]?.value).toBe("a");
    return { outbox, p1 };
  };

  it("both refused: the trimmed cell shows the server's value and no lock is left", async () => {
    const { p1 } = await trimmedByPeer();
    const sent: Sent[] = [];
    recorder(p1, sent, refused);
    for (let i = 0; i < 3; i++) { p1.s._drainOutbox(); await sleep(20); }
    expect(sent.map((x) => x.action)).toEqual(["editMany", "editMany"]);
    expect(Object.keys(sent[0].rows)).toEqual([R1]);
    expect(p1.s.items[R2]?.title).toBe(S2);
    expect(p1.s.items[R1]?.title).toBe(S1);
    expect(p1.s.pending[`items:${R2}:title`]).toBeUndefined();
    expect(p1.s.pending[`items:${R1}:title`]).toBeUndefined();
  });

  it("A acked without the trimmed cell, B refused: the trimmed cell shows the server's value, A's other cell its own", async () => {
    const { p1 } = await trimmedByPeer();
    const sent: Sent[] = [];
    recorder(p1, sent, () => (sent.length === 1 ? Promise.resolve({}) : refused()));
    for (let i = 0; i < 3; i++) { p1.s._drainOutbox(); await sleep(20); }
    expect(Object.keys(sent[0].rows)).toEqual([R1]);
    expect(p1.s.items[R1]?.title).toBe("b");
    expect(p1.s.items[R2]?.title).toBe(S2);
    expect(p1.s.pending[`items:${R2}:title`]).toBeUndefined();
  });

  it("A already on the wire with the cell when B is made (no trim), B refused: the cell shows A's acked value", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, {});
    p.s.push([{ _id: R1, title: S1, updated_at: 1 }, { _id: R2, title: S2, updated_at: 1 }]);
    const sent: Sent[] = [];
    let answerA!: () => void;
    recorder(p, sent, () => (sent.length === 1 ? new Promise<unknown>((r) => { answerA = () => r({}); }) : refused()));
    p.s.editMany([[R1, "b"], [R2, "b"]]); // A, sent at once and unanswered
    await sleep(10);
    expect(Object.keys(sent[0].rows).sort()).toEqual([R1, R2].sort());
    p.s.editMany([[R2, "a"]]); // B
    await sleep(10);
    answerA();
    await sleep(30);
    for (let i = 0; i < 2; i++) { p.s._drainOutbox(); await sleep(20); }
    expect(sent.length).toBe(2);
    expect(p.s.items[R2]?.title).toBe("b");
    expect(p.s.items[R1]?.title).toBe("b");
  });
});
