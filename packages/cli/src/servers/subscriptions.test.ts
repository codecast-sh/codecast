// The router with fake services: what it does with a server's connection when
// servers.json drops that server or signs it in again. No socket is opened.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SyncService } from "../syncService.js";
import { ServerLedger } from "./ledger.js";
import { RoutedSync, type LaneEntry, type RuleState } from "./routedSync.js";

const FEED = "pendingMessages:getPendingMessagesForDaemon";

type FakeClient = { server: string; token: string | undefined; subs: Array<{ args: any; closed: boolean }>; closed: number; onUpdate: (...a: any[]) => () => void; close: () => Promise<void>; connectionState: () => object; subscribeToConnectionState: () => () => void };

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "servers-subs-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function client(server: string, token: string | undefined): FakeClient {
  const c: FakeClient = {
    server, token, subs: [], closed: 0,
    onUpdate: (_name, args) => { const sub = { args, closed: false }; c.subs.push(sub); return () => { sub.closed = true; }; },
    close: async () => { c.closed++; },
    connectionState: () => ({ isWebSocketConnected: true }),
    subscribeToConnectionState: () => () => {},
  };
  return c;
}

const fakeService = (c: FakeClient) => ({ getSubscriptionClient: () => c, setDeliveryEchoes: () => {}, setTokenRejectionHooks: () => {}, getClient: () => ({ query: async () => [], mutation: async () => null }) }) as unknown as SyncService;

function setup(initial: Record<string, string>) {
  const clients: FakeClient[] = [];
  const lanes = (tokens: Record<string, string>): Map<string, LaneEntry> =>
    new Map(Object.entries(tokens).map(([name, token]) => [name, { name, url: `https://${name}.example`, userId: `u-${name}`, token: () => token }]));
  let version = 0;
  let next: RuleState = { rules: [], lanes: lanes(initial), problems: [], heldAll: false };
  const def = client("default", "tok-d");
  clients.push(def);
  const routed = new RoutedSync({
    def: fakeService(def),
    defaultIdentity: { userId: "u-d", token: "tok-d" },
    lanes: next.lanes,
    rules: [],
    ledger: new ServerLedger(path.join(dir, "ledger.jsonl")),
    source: { stamp: () => String(version), load: () => next },
    stamp: "0",
    reloadCheckMs: 0,
    make: (lane) => { const c = client(lane.name, lane.token()); clients.push(c); return fakeService(c); },
    log: () => {},
  });
  const reload = (tokens: Record<string, string>) => { next = { rules: [], lanes: lanes(tokens), problems: [], heldAll: false }; version++; routed.laneNames(); };
  const mux = (routed.asSyncService() as any).getSubscriptionClient();
  const live = () => clients.flatMap((c) => c.subs.filter((s) => !s.closed).map(() => `${c.server}:${c.token}`));
  return { routed, mux, reload, clients, live };
}

describe("a server dropped from servers.json", () => {
  test("loses its feed subscription and its connection, and the others keep theirs", () => {
    const { mux, reload, clients, live } = setup({ work: "tok-w", lab: "tok-l" });
    mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    expect(live()).toEqual(["default:tok-d", "work:tok-w", "lab:tok-l"]);
    reload({ lab: "tok-l" });
    expect(live()).toEqual(["default:tok-d", "lab:tok-l"]);
    const [def, work, lab] = clients;
    expect([def.closed, work.closed, lab.closed]).toEqual([0, 1, 0]);
  });

  test("a server signed in again gets a new connection on its new token, and the old one is closed", () => {
    const { mux, reload, clients, live } = setup({ work: "tok-old" });
    mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    reload({ work: "tok-new" });
    expect(live()).toEqual(["default:tok-d", "work:tok-new"]);
    const workClients = clients.filter((c) => c.server === "work");
    expect(workClients.map((c) => [c.token, c.closed])).toEqual([["tok-old", 1], ["tok-new", 0]]);
  });

  test("a connection nobody opened is not opened to be closed", () => {
    const { routed, reload, clients } = setup({ work: "tok-w" });
    routed.service("work");
    reload({});
    expect(clients.find((c) => c.server === "work")!.subs).toEqual([]);
    expect(clients.find((c) => c.server === "work")!.closed).toBe(0);
  });

  test("a server that did not change keeps its service and its connection", () => {
    const { mux, reload, clients, live } = setup({ work: "tok-w" });
    mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    reload({ work: "tok-w", lab: "tok-l" });
    expect(live()).toEqual(["default:tok-d", "work:tok-w", "lab:tok-l"]);
    expect(clients.filter((c) => c.server === "work")).toHaveLength(1);
    expect(clients.every((c) => c.closed === 0)).toBe(true);
  });
});
