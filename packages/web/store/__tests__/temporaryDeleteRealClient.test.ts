import "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { BaseConvexClient } from "convex/browser";
import { parsePress, pressTooOld } from "@codecast/convex/convex/lib/temporaryPress";
import { enqueueDispatch, loadOutbox, removeDispatch, _reopenForTests } from "../idbCache";
import { useInboxStore } from "../inboxStore";
import { makeAppDispatch } from "../../lib/hostedKick";
import { settledDeleteNow } from "../temporaryDelete";
import { registerReviewWindow, reviewConnected, startDeleteNow } from "../temporaryReview";

// The real Convex client does not fail a write when the connection drops: it keeps it and sends it again when the socket is back (its
// RequestManager restarts every mutation it has not seen answered), hours later if the tab lives. These drive the real BaseConvexClient
// over a fake socket, with the real outbox and the dispatch the app builds, and a server that judges a press by the very functions
// the Convex mutation uses (lib/temporaryPress) on a clock of its own that the test makes 2 minutes ahead of the machine's.

await _reopenForTests({ indexedDB, IDBKeyRange });

const ID = "k57temporaryrealclient00000000000";
const SERVER_AHEAD_MS = 120_000;
const serverNow = () => Date.now() + SERVER_AHEAD_MS;
const st = () => useInboxStore.getState() as any;
const until = async (ok: () => boolean, ms = 4000) => { const end = performance.now() + ms; while (!ok()) { if (performance.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 5)); } };
const row = () => ({ _id: ID, conversation_id: ID, phase: "active", rev: 1, created_at: Date.now() - 1000, delete_at: Date.now() + 3_600_000 });

const u64 = (n: number) => Buffer.from(new BigUint64Array([BigInt(n)]).buffer).toString("base64");
const server = { phase: "active" as "active" | "expired", mutations: [] as Array<{ requestId: number; seen: string }>, up: true, hold: false, ts: 0 };
let sockets: FakeSocket[] = [];

class FakeSocket {
  readyState = 0;
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  version = { querySet: 0, identity: 0, ts: 0 };
  held: any[] = [];
  constructor(public url: string) {
    sockets.push(this);
    setTimeout(() => { if (!server.up) this.die(); else { this.readyState = 1; this.onopen?.({}); } }, 0);
  }
  send(data: string) {
    const msg = JSON.parse(data);
    if (msg.type !== "Mutation") return;
    if (server.hold) { this.held.push(msg); return; }
    setTimeout(() => this.answer(msg), 0);
  }
  answer(msg: any) {
    const args = msg.args[0];
    const press = parsePress(args.result?.press);
    server.mutations.push({ requestId: msg.requestId, seen: press ? `at=${press.at}` : "none" });
    let value: unknown;
    if (server.phase !== "active") value = { status: "expired", replay: true, rev: 2 };
    else if (pressTooOld(press, serverNow())) value = { status: "stale", rev: 1 };
    else { server.phase = "expired"; value = { status: "expired", rev: 2, delete_at: serverNow() + 86_400_000 }; }
    const from = this.version.ts;
    this.version.ts = ++server.ts;
    this.receive({ type: "MutationResponse", requestId: msg.requestId, success: true, result: value, ts: u64(this.version.ts), logLines: [] });
    this.receive({ type: "Transition", startVersion: { querySet: 0, identity: 0, ts: u64(from) }, endVersion: { querySet: 0, identity: 0, ts: u64(this.version.ts) }, modifications: [] });
  }
  receive(m: unknown) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(m) }); }
  die() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1006, reason: "network lost" }); }
  close() { this.die(); }
}

let client: BaseConvexClient;
const calls: string[] = [];
async function connect() {
  sockets = [];
  server.up = true; server.hold = false; server.phase = "active"; server.mutations = [];
  client = new BaseConvexClient("https://fake.convex.cloud", () => {}, { webSocketConstructor: FakeSocket as any, unsavedChangesWarning: false, logger: false, skipConvexDeploymentUrlCheck: true } as any);
  await until(() => client.connectionState().isWebSocketConnected);
  st()._setOutbox(enqueueDispatch, removeDispatch, loadOutbox);
  st()._setDispatch(makeAppDispatch(async (a) => {
    calls.push(a.action);
    // The one dispatch mutation of the app, carrying what the engine kept for it (convex values: no undefined).
    return client.mutation("dispatch:run", JSON.parse(JSON.stringify({ action: a.action, args: a.args, result: a.result })) as any);
  }, async () => {}));
}
const connected = () => client.connectionState().isWebSocketConnected;
let unregister = () => {};
/** The review the dialog makes: the server's own read, here with a clock 2 minutes ahead of this machine's. */
async function openDialog() {
  unregister = registerReviewWindow(ID, { read: async () => ({ page: [], has_more_above: false, message_count: 0, transcript_revision: 0, tail_signature: "0.abc", server_now: serverNow() }), shown: () => [], put: () => {}, connected });
  expect(await startDeleteNow(ID)).toBeNull();
}
const press = () => settledDeleteNow(st(), ID, () => reviewConnected(ID));
const outcomeOf = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e: Error) => ({ err: e.message }));

describe("Delete now over the real Convex client", () => {
  beforeEach(async () => {
    for (const e of await loadOutbox()) await removeDispatch(e.id);
    calls.length = 0;
    useInboxStore.setState({ ...useInboxStore.getInitialState(), temporarySessions: { [ID]: row() }, sessions: { [ID]: { _id: ID, title: "probe" } }, conversations: { [ID]: { _id: ID } } } as any);
    await connect();
  });
  afterEach(() => { unregister(); setSystemTime(); client.close(); void 0; });
  afterAll(() => { st()._setOutbox(null, null, null); });

  it("pressed while the connection is down: nothing is sent, the line says why, and the session is untouched", async () => {
    await openDialog();
    server.up = false;
    sockets.forEach((s) => s.die());
    await until(() => !connected());
    expect(await outcomeOf(press())).toEqual({ err: "Delete now needs a connection" });
    // The connection comes back: nothing is sent late either.
    server.up = true;
    await until(connected);
    await new Promise((r) => setTimeout(r, 100));
    expect(server.mutations).toEqual([]);
    expect(calls).toEqual([]);
    expect(await loadOutbox()).toEqual([]);
    expect(server.phase).toBe("active");
    expect(st().temporarySessions[ID].phase).toBe("active");
  });

  it("the socket dies between the press and the answer and comes back 10 minutes later: the session is not deleted, the wait ends and says why", async () => {
    await openDialog();
    server.hold = true;
    const waiting = outcomeOf(press());
    await until(() => sockets.some((s) => s.held.length > 0));
    expect(st().temporarySessions[ID].phase).toBe("expired");
    // The write was sent and not answered. The socket dies, and 10 minutes pass before it is back.
    server.hold = false;
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    sockets.forEach((s) => s.die());
    // The client sends the same write again on the new socket.
    expect(await waiting).toEqual({ err: "Delete now needs a connection" });
    expect(server.mutations).toHaveLength(1);
    expect(server.phase).toBe("active");
    await until(() => st().temporarySessions[ID]?.phase === "active");
    expect(await loadOutbox()).toEqual([]);
  });

  it("the socket dies and comes back 2 seconds later: the press still goes through, once", async () => {
    await openDialog();
    server.hold = true;
    const waiting = outcomeOf(press());
    await until(() => sockets.some((s) => s.held.length > 0));
    server.hold = false;
    setSystemTime(new Date(Date.now() + 2_000));
    sockets.forEach((s) => s.die());
    expect(await waiting).toEqual({ ok: expect.objectContaining({ status: "expired" }) });
    expect(server.mutations).toHaveLength(1);
    expect(server.phase).toBe("expired");
  });

  it("with the connection up a press goes out once and is answered", async () => {
    await openDialog();
    const done = await outcomeOf(press());
    expect(done).toEqual({ ok: expect.objectContaining({ status: "expired" }) });
    expect(server.mutations).toHaveLength(1);
  });
});
