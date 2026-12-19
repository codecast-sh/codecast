// The subscription side of the router: the daemon's feed subscriptions are
// opened on every server, each with its own token, and their rows are joined.

import { describe, expect, test } from "bun:test";
import { MuxSubscriptionClient, type LaneAccess } from "./mux.js";

type Sub = { server: string; name: string; args: any; cb: (v: any) => void; onError?: (e: unknown) => void; closed: boolean };

function setup(rejected: string[] = []) {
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
    isRejected: (n) => rejected.includes(n),
    noteRejected: (n) => noted.push(n),
    log: (l) => logs.push(l),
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
    expect(remembered.get("c1")).toBe("default");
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
