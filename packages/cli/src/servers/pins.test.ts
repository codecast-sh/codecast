// Where a session and a conversation are pinned, and what a server's feed may
// say about it. Real router, ledger and SyncServices over the recording HTTP
// layer, as the repro of the unpinned session was: an agent switch writes a new
// session into the daemon's cache, and until it is pinned the calls that name
// only the session (counts, browser tabs, resources) went to the default with
// the conversation of another server in them.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { serversHarness, ME, WORK } from "../test-helpers/serversHarness.js";
import { pinCachedSessions, routedSync } from "./boot.js";
import { LEDGER_FILE } from "./ledger.js";

const h = serversHarness("servers-pins-");
const S_NEW = "dddddddd-0000-4000-8000-000000000004";
const S_OLD = "aaaaaaaa-0000-4000-8000-000000000001";
const FEED = "pendingMessages:getPendingMessagesForDaemon";

describe("a session the daemon's cache gains", () => {
  test("follows its conversation's server, so the calls that name only the session reach that server (the agent switch repro)", async () => {
    const svc = h.boot();
    routedSync()!.ledger.pin(S_OLD, "conv-w", "work");
    // What an agent switch does: the new session is written into the cache for a conversation that is work's.
    pinCachedSessions({ [S_OLD]: "conv-w", [S_NEW]: "conv-w" });
    expect(routedSync()!.ledger.serverOfSession(S_NEW)).toBe("work");
    h.seen.length = 0;
    h.answers = () => [];
    await svc.getMessageCountsForReconciliation([S_NEW], [{ session_id: S_NEW } as any]);
    await svc.reportBrowserTabs([{ session_id: S_NEW, conversation_id: "conv-w" } as any]);
    const toWork = h.seen.filter((s) => s.origin === WORK.url);
    expect(toWork.length).toBeGreaterThan(0);
    // Nothing that names the work conversation or its session reached the default.
    for (const s of h.seen.filter((x) => x.origin === ME.url)) {
      expect(s.text).not.toContain("conv-w");
      expect(s.text).not.toContain(S_NEW);
    }
    expect(routedSync()!.ledger.namesIdOutside(`session ${S_NEW}`, "default")).toBe(true);
  });

  test("a session of a conversation nobody pinned is the default's, and one already pinned keeps its server", () => {
    h.boot();
    const ledger = routedSync()!.ledger;
    ledger.pin(S_OLD, "conv-w", "work");
    pinCachedSessions({ [S_NEW]: "conv-fresh", [S_OLD]: "conv-fresh-2" });
    expect(ledger.serverOfSession(S_NEW)).toBe("default");
    expect(ledger.serverOfConversation("conv-fresh")).toBe("default");
    expect(ledger.serverOfSession(S_OLD)).toBe("work");
    // A later write never moves it.
    pinCachedSessions({ [S_NEW]: "conv-w" });
    expect(ledger.serverOfSession(S_NEW)).toBe("default");
  });

  test("is appended once, and not at all when nothing is new, or on a machine with one server, or while the ledger cannot be read", () => {
    h.boot();
    const file = path.join(h.dir, LEDGER_FILE);
    pinCachedSessions({ [S_NEW]: "conv-n" });
    const size = fs.statSync(file).size;
    pinCachedSessions({ [S_NEW]: "conv-n" });
    expect(fs.statSync(file).size).toBe(size);
    expect(() => pinCachedSessions({})).not.toThrow();
    h.boot(h.store({ servers: {}, rules: [] }));
    expect(routedSync()).toBeNull();
    expect(() => pinCachedSessions({ [S_OLD]: "conv-x" })).not.toThrow();
    expect(fs.readFileSync(file, "utf-8")).not.toContain(S_OLD);
    fs.appendFileSync(file, "not an entry\n{\"session\":\"later\",\"server\":\"default\"}\n");
    h.boot();
    pinCachedSessions({ [S_OLD]: "conv-x" });
    expect(fs.readFileSync(file, "utf-8")).not.toContain(S_OLD);
  });
});

describe("a server's feed", () => {
  const feed = async (svc: ReturnType<typeof h.boot>) => (await svc.getClient().query(FEED as any, { api_token: ME.token, device_id: "d1" })) as Array<{ _id: string; conversation_id: string }>;

  test("a row for a conversation another server holds is dropped, whichever server sent it", async () => {
    const svc = h.boot();
    routedSync()!.ledger.pin(S_OLD, "conv-w", "work");
    routedSync()!.ledger.pin(undefined, "conv-d", "default");
    h.answers = (o, p) => (p === FEED ? (o === WORK.url ? [{ _id: "m-w1", conversation_id: "conv-w" }, { _id: "m-w2", conversation_id: "conv-d" }] : [{ _id: "m-d1", conversation_id: "conv-d" }, { _id: "m-d2", conversation_id: "conv-w" }]) : null);
    const rows = await feed(svc);
    expect(rows.map((r) => r._id).sort()).toEqual(["m-d1", "m-w1"]);
    expect(h.logs.some((l) => l.includes("conv-d") && l.includes("dropped"))).toBe(true);
    // The dropped message is not one the daemon will ever answer to a server.
    expect(routedSync()!.ledger.serverOfFeed("m-w2")).toBeUndefined();
  });

  test("an extra server cannot name a conversation nobody pinned to it, and the naming does not redirect that conversation's calls", async () => {
    const svc = h.boot();
    h.answers = (o, p) => (p === FEED ? (o === WORK.url ? [{ _id: "m-w9", conversation_id: "conv-unpinned" }] : []) : null);
    expect(await feed(svc)).toEqual([]);
    expect(routedSync()!.ledger.serverOf("conv-unpinned")).toBeUndefined();
    h.seen.length = 0;
    await svc.updateTitle("conv-unpinned", "mine");
    await svc.updateTitle("conv-unpinned", "again");
    expect(h.drain().map(([origin]) => origin)).toEqual([ME.url, ME.url]);
    expect(h.seen.every((s) => !s.text.includes(WORK.token))).toBe(true);
  });

  test("the default's own row for a conversation nobody pinned still reaches the daemon, as it always did", async () => {
    const svc = h.boot();
    h.answers = (o, p) => (p === FEED && o === ME.url ? [{ _id: "m-d5", conversation_id: "conv-fresh" }] : null);
    expect((await feed(svc)).map((r) => r._id)).toEqual(["m-d5"]);
  });

  test("a message id still routes its answer to the server that sent it", async () => {
    const svc = h.boot();
    routedSync()!.ledger.pin(undefined, "conv-w", "work");
    h.answers = (o, p) => (p === FEED ? (o === WORK.url ? [{ _id: "m-w3", conversation_id: "conv-w" }] : []) : null);
    await feed(svc);
    h.seen.length = 0;
    await svc.updateMessageStatus({ messageId: "m-w3", status: "injected" } as any);
    expect(h.drain().map(([origin]) => origin)).toEqual([WORK.url]);
  });
});
