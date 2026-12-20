// Which server a call goes to: only what is typed as an id or a transcript path
// counts, a pinned id beats a path argument, a session whose conversation is
// pinned elsewhere follows the conversation, and a file is fetched from its
// conversation's server whatever this daemon remembers. Real router, ledger and
// SyncServices over the recording HTTP layer.

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { serversHarness, LAB, ME, WORK } from "../test-helpers/serversHarness.js";
import { routedSync } from "./boot.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { namedBy } from "./routedSync.js";

const h = serversHarness("servers-routing-");
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_L = "bbbbbbbb-0000-4000-8000-000000000002";
const SESSION_2 = "dddddddd-0000-4000-8000-000000000004";
const SESSION_3 = "eeeeeeee-0000-4000-8000-000000000005";

describe("what a call names", () => {
  test("ids are the fields and arguments typed as ids, and free text names nothing", () => {
    expect(namedBy("updateTitle", ["conv-d", `see session ${SESSION_W}`])).toEqual({ ids: ["conv-d"], paths: [] });
    expect(namedBy("enqueueUserMessage", ["conv-d", SESSION_W, "client-1"])).toEqual({ ids: ["conv-d"], paths: [] });
    expect(namedBy("addMessages", [{ conversationId: "conv-d", messages: [{ content: SESSION_W }], title: SESSION_W }])).toEqual({ ids: ["conv-d"], paths: [] });
    expect(namedBy("updateMessageStatus", [{ messageId: "m1", status: "injected", message_ids: ["m2"] }]).ids).toEqual(["m1", "m2"]);
    expect(namedBy("updateSessionId", ["conv-d", SESSION_2, "/w/x"])).toEqual({ ids: ["conv-d", SESSION_2], paths: [] });
    expect(namedBy("getSyncCursor", [`/p/${SESSION_W}.jsonl`])).toEqual({ ids: [], paths: [`/p/${SESSION_W}.jsonl`] });
    expect(namedBy("updateSyncCursor", [{ filePath: `/p/${SESSION_W}.jsonl`, byteOffset: 4 }])).toEqual({ ids: [], paths: [`/p/${SESSION_W}.jsonl`] });
  });
});

describe("a title or a message that mentions a session id", () => {
  test("never moves a default conversation's call to that session's server", async () => {
    const svc = h.boot();
    await h.create(svc, SESSION_W, "/w/a");
    h.seen.length = 0;
    h.answers = (_o, p) => (p.startsWith("messages:") ? { inserted: 0, ids: [] } : null);
    await svc.updateTitle("conv-d2", `look at session ${SESSION_W} and ${path.join("/home/me/.claude/projects/w", `${SESSION_W}.jsonl`)}`);
    await svc.enqueueUserMessage("conv-d2", SESSION_W);
    await svc.addMessages({ conversationId: "conv-d2", messages: [{ messageUuid: "u1", role: "user", content: `about ${SESSION_W}`, timestamp: 1 }] } as any);
    expect(h.drain().map(([origin]) => origin)).toEqual([ME.url, ME.url, ME.url]);
    expect(h.seen.every((s) => !s.text.includes(WORK.token))).toBe(true);
  });

  test("a transcript path still names its session's server, and a conversation call about a work session still goes to work", async () => {
    const svc = h.boot();
    const conv = await h.create(svc, SESSION_W, "/w/a");
    h.seen.length = 0;
    await svc.getSyncCursor(`/home/me/.claude/projects/w/${SESSION_W}.jsonl`);
    await svc.updateTitle(conv, "work title");
    const origins = h.drain().map(([origin]) => origin);
    expect(origins).toEqual([WORK.url, WORK.url]);
  });
});

describe("a call that names a pinned conversation and a path", () => {
  test("goes by the pin, never by the path argument", async () => {
    const svc = h.boot();
    routedSync()!.ledger.pin(undefined, "conv-d", "default");
    await svc.updateSessionId("conv-d", SESSION_2, "/w/x");
    expect(h.drain()).toEqual([[ME.url, "conversations:updateSessionId"]]);
    expect(routedSync()!.ledger.serverOfSession(SESSION_2)).toBe("default");
  });

  test("with nothing pinned the path decides, and the pair is pinned to the server the call was sent to", async () => {
    const svc = h.boot();
    await svc.updateSessionId("conv-new", SESSION_3, "/w/x");
    expect(h.drain()).toEqual([[WORK.url, "conversations:updateSessionId"]]);
    expect(routedSync()!.ledger.serverOfSession(SESSION_3)).toBe("work");
    expect(routedSync()!.ledger.serverOfConversation("conv-new")).toBe("work");
  });
});

describe("a session whose conversation is pinned elsewhere", () => {
  test("a fork written to the cache before it was pinned stays on its conversation's server across a restart", async () => {
    // Before the restart: the daemon pinned the conversation to work, then a fork wrote its new session to the cache.
    new ServerLedger(path.join(h.dir, LEDGER_FILE)).pin(SESSION_W, "conv-w", "work");
    const svc = h.boot(h.store(), { [SESSION_W]: "conv-w", [SESSION_2]: "conv-w" });
    const ledger = routedSync()!.ledger;
    expect(ledger.serverOfSession(SESSION_2)).toBe("work");
    await svc.updateTitle("conv-w", "after the restart");
    expect(h.drain()).toEqual([[WORK.url, "conversations:updateTitle"]]);
    // And on disk: the next restart reads the same answer.
    expect(new ServerLedger(path.join(h.dir, LEDGER_FILE)).serverOfSession(SESSION_2)).toBe("work");
  });

  test("sessions the daemon already synced before any server existed are still the default's", () => {
    h.boot(h.store(), { [SESSION_3]: "conv-old" });
    expect(routedSync()!.ledger.serverOfSession(SESSION_3)).toBe("default");
    expect(routedSync()!.ledger.serverOfConversation("conv-old")).toBe("default");
  });
});

describe("a file a message carries", () => {
  test("is fetched from its conversation's server after a restart, with no memory of the feed", async () => {
    new ServerLedger(path.join(h.dir, LEDGER_FILE)).pin(SESSION_L, "conv-lab", "lab");
    const svc = h.boot(h.store(), { [SESSION_L]: "conv-lab" });
    await svc.getImageUrl("st-1", "conv-lab");
    expect(h.seen.map((s) => [s.origin, s.args.api_token])).toEqual([[LAB.url, LAB.token]]);
    h.seen.length = 0;
    await svc.getImageUrl("st-2", "conv-default-not-pinned");
    expect(h.drain()).toEqual([[ME.url, "images:getImageUrl"]]);
  });

  test("with no conversation and no memory of who handed out its id, it is refused and nothing is sent", async () => {
    const svc = h.boot();
    await expect(svc.getImageUrl("st-unknown")).rejects.toThrow(/server is not known/);
    expect(h.seen).toHaveLength(0);
  });

  test("a conversation on a server this machine is not signed in to is refused, not asked of the default", async () => {
    new ServerLedger(path.join(h.dir, LEDGER_FILE)).pin(SESSION_L, "conv-lab", "lab");
    const svc = h.boot(h.store({ servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url }, lab: { url: LAB.url } } }));
    await expect(svc.getImageUrl("st-1", "conv-lab")).rejects.toThrow(/not signed in to server lab/);
    expect(h.seen).toHaveLength(0);
  });
});
