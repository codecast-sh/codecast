// The subscription side of the router: the daemon's feed subscriptions are
// opened on every server, each with its own token, and their rows are joined.

import { describe, expect, test } from "bun:test";
import { MuxSubscriptionClient, type LaneAccess } from "./mux.js";

type Sub = { server: string; name: string; args: any; cb: (v: any) => void; onError?: (e: unknown) => void; closed: boolean };

function setup(rejected: string[] = [], pins: Map<string, string> = new Map([["c2", "work"]])) {
  const subs: Sub[] = [];
  const remembered = new Map<string, string>();
  const logs: string[] = [];
  const noted: string[] = [];
  const tokens: Record<string, string> = { default: "tok-d", work: "tok-w" };
  const access: LaneAccess = {
    names: () => ["default", "work"],
    client: () => { throw new Error("no http here"); },
    subscription: (server) => ({
      onUpdate: (name, args, cb, onError) => {
        const sub: Sub = { server, name, args, cb, onError, closed: false };
        subs.push(sub);
        return () => { sub.closed = true; };
      },
      connectionState: () => ({ isWebSocketConnected: true }),
      subscribeToConnectionState: () => () => {},
    }),
    token: (n) => tokens[n],
    userId: (n) => (n === "default" ? "u-d" : "u-w"),
    serverFor: () => "default",
    remember: (id, server) => remembered.set(id, server),
    mode: () => undefined,
    owner: (conversationId) => pins.get(conversationId),
    isRejected: (n) => rejected.includes(n),
    noteRejected: (n) => noted.push(n),
    log: (l) => logs.push(l),
    onReload: () => () => {},
    identity: (n) => n,
  };
  return { subs, remembered, logs, noted, mux: new MuxSubscriptionClient(access) };
}

describe("the feed subscriptions", () => {
  test("a feed is subscribed on every server with that server's token, and the rows are joined and remembered", () => {
    const { subs, remembered, mux } = setup();
    const seen: unknown[][] = [];
    mux.onUpdate("pendingMessages:getPendingMessagesForDaemon", { api_token: "tok-d", device_id: "d" }, (rows) => seen.push(rows));
    expect(subs.map((s) => [s.server, s.args.api_token])).toEqual([["default", "tok-d"], ["work", "tok-w"]]);
    subs[0].cb([{ _id: "m1", conversation_id: "c1" }]);
    subs[1].cb([{ _id: "m2", conversation_id: "c2" }]);
    expect((seen.at(-1) as any[]).map((r) => r._id)).toEqual(["m1", "m2"]);
    expect(remembered.get("m2")).toBe("work");
    // Only a pin says where a conversation's calls go: a row naming one remembers the row, never the conversation.
    expect(remembered.has("c1") || remembered.has("c2")).toBe(false);
  });

  test("a query that is not a feed is the default server's alone", () => {
    const { subs, mux } = setup();
    mux.onUpdate("localReads:getPending", { api_token: "tok-d" }, () => {});
    expect(subs.map((s) => s.server)).toEqual(["default"]);
  });

  test("an extra server's failure is kept off the daemon's own error path, and a refused sign-in is noted", () => {
    const { subs, noted, mux } = setup();
    const errors: unknown[] = [];
    mux.onUpdate("permissions:getAllRespondedPermissions", { api_token: "tok-d" }, () => {}, (e) => errors.push(e));
    subs[1].onError?.(new Error("invalid token"));
    expect(errors).toEqual([]);
    expect(noted).toEqual(["work"]);
    subs[0].onError?.(new Error("boom"));
    expect(errors.length).toBe(1);
  });

  test("closing the subscription closes every server's", () => {
    const { subs, mux } = setup();
    const close = mux.onUpdate("permissions:getAllRespondedPermissions", { api_token: "tok-d" }, () => {});
    close();
    expect(subs.every((s) => s.closed)).toBe(true);
  });
});

describe("a feed row that names a session", () => {
  const PERMISSIONS = "permissions:getAllRespondedPermissions";
  // Sessions s-w and s-d are pinned (with their conversations c-w and c-d); the permission rows carry only the session.
  const pins = new Map([["s-w", "work"], ["c-w", "work"], ["s-d", "default"], ["c-d", "default"]]);

  test("a permission row for a session another server owns is dropped, so a server cannot answer a prompt in a session it does not hold", () => {
    const { subs, logs, mux } = setup([], pins);
    const seen: any[][] = [];
    mux.onUpdate(PERMISSIONS, { api_token: "tok-d" }, (rows) => seen.push(rows));
    subs[0].cb([{ _id: "p-own", session_id: "s-d", response: "allow" }, { _id: "p-theirs", session_id: "s-w", response: "allow" }]);
    subs[1].cb([{ _id: "q-own", session_id: "s-w", response: "deny" }, { _id: "q-hijack", session_id: "s-d", response: "allow" }, { _id: "q-unpinned", session_id: "s-nobody", response: "allow" }]);
    expect((seen.at(-1) as any[]).map((r) => r._id)).toEqual(["p-own", "q-own"]);
    expect(logs.some((l) => l.includes("a feed row for session s-d is dropped") && l.includes("syncs to default, not work"))).toBe(true);
  });

  test("a row's session with no pin of its own follows the conversation the same row names", () => {
    const { subs, mux } = setup([], pins);
    const seen: any[][] = [];
    mux.onUpdate(PERMISSIONS, { api_token: "tok-d" }, (rows) => seen.push(rows));
    subs[1].cb([{ _id: "m-ok", conversation_id: "c-w", session_id: "s-new" }, { _id: "m-bad", conversation_id: "c-d", session_id: "s-new" }]);
    expect((seen.at(-1) as any[]).map((r) => r._id)).toEqual(["m-ok"]);
  });
});

describe("the feed subscriptions follow the stored servers", () => {
  const FEED = "pendingMessages:getPendingMessagesForDaemon";

  // A mux over servers that change: `lanes` maps a name to the sign-in it holds, `reload` tells the subscription.
  function live(initial: Record<string, string>) {
    const lanes = new Map(Object.entries({ default: "default", ...initial }));
    const subs: Sub[] = [];
    const listeners = new Set<() => void>();
    const rejected = new Set<string>();
    const access: LaneAccess = {
      names: () => [...lanes.keys()],
      client: () => { throw new Error("no http here"); },
      subscription: (server) => ({
        onUpdate: (name, args, cb, onError) => {
          const sub: Sub = { server, name, args, cb, onError, closed: false };
          subs.push(sub);
          return () => { sub.closed = true; };
        },
        connectionState: () => ({ isWebSocketConnected: true }),
        subscribeToConnectionState: () => () => {},
      }),
      token: (n) => lanes.get(n),
      userId: () => "u",
      serverFor: () => "default",
      mode: () => undefined,
      remember: () => {},
      owner: () => undefined,
      isRejected: (n) => rejected.has(n),
      noteRejected: (n) => rejected.add(n),
      log: () => {},
      onReload: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      identity: (n) => lanes.get(n),
    };
    const reload = (next: Record<string, string>) => {
      lanes.clear();
      for (const [n, v] of Object.entries({ default: "default", ...next })) lanes.set(n, v);
      for (const l of [...listeners]) l();
    };
    const open = () => subs.filter((x) => !x.closed).map((x) => `${x.server}:${x.args.api_token ?? ""}`);
    return { mux: new MuxSubscriptionClient(access), subs, reload, listeners, rejected, open };
  }

  test("a server removed from servers.json loses its subscription and its rows leave the join", () => {
    const { mux, subs, reload, open } = live({ work: "tok-w" });
    const seen: unknown[][] = [];
    mux.onUpdate(FEED, { api_token: "tok-d" }, (rows) => seen.push(rows));
    subs[0].cb([{ _id: "m-d" }]);
    subs[1].cb([{ _id: "m-w" }]);
    expect((seen.at(-1) as any[]).map((r) => r._id)).toEqual(["m-d", "m-w"]);
    reload({});
    expect(subs[1].closed).toBe(true);
    expect(subs[0].closed).toBe(false);
    expect(open()).toEqual(["default:tok-d"]);
    expect((seen.at(-1) as any[]).map((r) => r._id)).toEqual(["m-d"]);
  });

  test("a server signed in again is subscribed again with its new token, and the old subscription is closed", () => {
    const { mux, subs, reload, open } = live({ work: "tok-old" });
    mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    expect(open()).toEqual(["default:tok-d", "work:tok-old"]);
    reload({ work: "tok-new" });
    expect(subs.filter((x) => x.server === "work").map((x) => x.closed)).toEqual([true, false]);
    expect(open()).toEqual(["default:tok-d", "work:tok-new"]);
  });

  test("a server added while the daemon runs is subscribed, and one that did not change is left alone", () => {
    const { mux, subs, reload, open } = live({ work: "tok-w" });
    mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    reload({ work: "tok-w", lab: "tok-l" });
    expect(open()).toEqual(["default:tok-d", "work:tok-w", "lab:tok-l"]);
    expect(subs).toHaveLength(3);
  });

  test("a server whose sign-in was refused is not opened again until it is signed in again", () => {
    const { mux, subs, reload, rejected, open } = live({ work: "tok-old" });
    mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    subs[1].onError?.(new Error("invalid token"));
    expect(rejected.has("work")).toBe(true);
    reload({ work: "tok-old" });
    expect(open()).toEqual(["default:tok-d"]);
    rejected.clear();
    reload({ work: "tok-new" });
    expect(open()).toEqual(["default:tok-d", "work:tok-new"]);
  });

  test("closing the subscription stops it following the file", () => {
    const { mux, subs, reload, listeners } = live({});
    const close = mux.onUpdate(FEED, { api_token: "tok-d" }, () => {});
    expect(listeners.size).toBe(1);
    close();
    expect(listeners.size).toBe(0);
    reload({ work: "tok-w" });
    expect(subs.map((x) => x.server)).toEqual(["default"]);
  });
});
