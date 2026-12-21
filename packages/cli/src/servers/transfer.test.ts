// A peer transfer on a machine with more than one server: the request for a
// bundle, the outcomes that name its commands and the discard all go to the
// server that issued the commands, and a bundle is fetched from the server of
// the conversation it belongs to. A call that failed binds nothing.

import { describe, expect, test } from "bun:test";
import { serversHarness, LAB, ME, WORK } from "../test-helpers/serversHarness.js";
import { routedSync } from "./boot.js";

const h = serversHarness("servers-transfer-");
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_D = "cccccccc-0000-4000-8000-000000000003";
const SESSION_X = "eeeeeeee-0000-4000-8000-000000000005";
const origins = () => h.seen.map((s) => s.origin);

function exportAnswers(ids: Record<string, string[]>) {
  h.answers = (origin, p) => {
    if (p === "conversations:createConversation") return `conv-${h.seen.length}`;
    if (p === "sessionTransfer:requestSessionExport" || p === "folderSync:requestFolderExport") return { command_ids: ids[origin] ?? [], labels: {} };
    return [];
  };
}

describe("a peer transfer of a session that syncs to an extra server", () => {
  test("the outcomes and the discard of its export commands go to that server, not the default", async () => {
    const svc = h.boot();
    const conv = await h.create(svc, SESSION_W, "/w/a");
    exportAnswers({ [WORK.url]: ["cmd-w-1", "cmd-w-2"] });
    h.seen.length = 0;
    const asked = await svc.requestSessionExport(conv, "dev-1");
    expect(asked.command_ids).toEqual(["cmd-w-1", "cmd-w-2"]);
    await svc.sessionExportOutcomes(["cmd-w-1", "cmd-w-2"]);
    await svc.discardSessionBundle("cmd-w-1");
    expect(origins()).toEqual([WORK.url, WORK.url, WORK.url]);
    expect(h.seen.map((s) => s.args.api_token)).toEqual([WORK.token, WORK.token, WORK.token]);
  });

  test("a folder export's outcomes and discard follow it the same way", async () => {
    const svc = h.boot();
    const conv = await h.create(svc, SESSION_W, "/w/a");
    exportAnswers({ [WORK.url]: ["cmd-w-9"] });
    h.seen.length = 0;
    await svc.requestFolderExport(conv, "dev-1", "/w/a");
    await svc.folderExportOutcomes(["cmd-w-9"]);
    await svc.discardFolderBundle("cmd-w-9");
    expect(origins()).toEqual([WORK.url, WORK.url, WORK.url]);
  });

  test("two servers' commands are told apart by who issued them", async () => {
    const svc = h.boot();
    const convW = await h.create(svc, SESSION_W, "/w/a");
    const convL = await h.create(svc, SESSION_X, "/l/a");
    exportAnswers({ [WORK.url]: ["cmd-w"], [LAB.url]: ["cmd-l"] });
    await svc.requestSessionExport(convW, "dev-1");
    await svc.requestSessionExport(convL, "dev-1");
    h.seen.length = 0;
    await svc.sessionExportOutcomes(["cmd-l"]);
    await svc.discardSessionBundle("cmd-w");
    expect(origins()).toEqual([LAB.url, WORK.url]);
  });

  test("a batch that names commands of two servers is refused", async () => {
    const svc = h.boot();
    const convW = await h.create(svc, SESSION_W, "/w/a");
    const convL = await h.create(svc, SESSION_X, "/l/a");
    exportAnswers({ [WORK.url]: ["cmd-w"], [LAB.url]: ["cmd-l"] });
    await svc.requestSessionExport(convW, "dev-1");
    await svc.requestSessionExport(convL, "dev-1");
    h.seen.length = 0;
    await expect(svc.sessionExportOutcomes(["cmd-w", "cmd-l"])).rejects.toThrow(/two servers/);
    expect(h.seen).toHaveLength(0);
  });
});

describe("a peer transfer of a default session on a multi-server machine", () => {
  test("the bundle's url is asked of the default server, naming the conversation", async () => {
    const svc = h.boot(h.store(), { [SESSION_D]: "conv-d" });
    exportAnswers({ [ME.url]: ["cmd-d"] });
    h.seen.length = 0;
    await svc.requestSessionExport("conv-d", "dev-1");
    await svc.sessionExportOutcomes(["cmd-d"]);
    await svc.getImageUrl("st-bundle", "conv-d");
    expect(origins()).toEqual([ME.url, ME.url, ME.url]);
  });

  test("a bundle's url asked with no conversation and no known owner is refused, which is why the transfer names its conversation", async () => {
    const svc = h.boot(h.store(), { [SESSION_D]: "conv-d" });
    await expect(svc.getImageUrl("st-bundle")).rejects.toThrow(/server is not known/);
  });
});

describe("a call binds a session only once it went through", () => {
  const failing = async (run: () => Promise<unknown>) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    try { await run().catch(() => {}); } finally { globalThis.fetch = real; }
  };

  test("a failed updateSessionId leaves the session and its conversation unpinned, a good one pins them to the server it reached", async () => {
    const svc = h.boot();
    await failing(() => svc.updateSessionId("conv-unknown", SESSION_X, "/w/a"));
    expect(routedSync()!.ledger.serverOfSession(SESSION_X)).toBeUndefined();
    expect(routedSync()!.ledger.serverOfConversation("conv-unknown")).toBeUndefined();
    h.seen.length = 0;
    await svc.updateSessionId("conv-unknown", SESSION_X, "/w/a");
    expect(origins()).toEqual([WORK.url]);
    expect(routedSync()!.ledger.serverOfSession(SESSION_X)).toBe("work");
    expect(routedSync()!.ledger.serverOfConversation("conv-unknown")).toBe("work");
  });

  test("a failed registerManagedSession pins nothing either", async () => {
    const svc = h.boot();
    await failing(() => svc.registerManagedSession(SESSION_D, 4242, "cc-x", "conv-reg"));
    expect(routedSync()!.ledger.serverOfSession(SESSION_D)).toBeUndefined();
    expect(routedSync()!.ledger.serverOfConversation("conv-reg")).toBeUndefined();
    await svc.registerManagedSession(SESSION_D, 4242, "cc-x", "conv-reg");
    expect(routedSync()!.ledger.serverOfSession(SESSION_D)).toBe("default");
    expect(routedSync()!.ledger.serverOfConversation("conv-reg")).toBe("default");
  });
});
