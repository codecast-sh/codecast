// A sync-only server (servers.json mode) keeps syncing its sessions and cannot
// make this machine do anything. The command lane is held in mode.test.ts;
// this file holds the other ways a server reaches a session: the typed
// messages and permission answers the daemon reads from every server, the
// permission decisions it polls, and the rules it settles a tool call by.
// Only fetch and the websocket are faked, the router, mux and sync service are real.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { shellRequest } from "@codecast/shared/contracts/permissionRules";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { handlePermissionRequest, settlePermission } from "../permissionHandler.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { commandRefusal, type LaneCommand } from "./lanes.js";
import { SERVERS_FILE, writeServerStore, type ServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const CONV_W = "conv-work-1";
const CONV_L = "conv-lab-1";
const MSGS = "pendingMessages:getPendingMessagesForDaemon";
const PERMS = "permissions:getAllRespondedPermissions";

let dir: string;
let realFetch: typeof fetch;
let sent: Array<{ origin: string; path: string; body: any }>;
let values: Record<string, unknown>;
let prevEnv: Record<string, string | undefined>;
let subs: Array<{ server: string; name: string; cb: (rows: any) => void; closed: boolean }>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "drive-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  sent = [];
  values = {};
  subs = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    sent.push({ origin: url.origin, path: body.path ?? url.pathname, body });
    return new Response(JSON.stringify({ status: "success", value: values[`${url.origin}|${body.path}`] ?? null, logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const entry = (o: typeof WORK, mode?: string) => ({ url: o.url, auth_token: o.token, token_origin: o.url, site_url: o.url, token_site: o.url, user_id: o.user, ...(mode === undefined ? {} : { mode }) });
const storeWith = (work?: string, lab?: string): ServerStore => ({
  servers: { work: entry(WORK, work), lab: entry(LAB, lab) },
  rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }],
});

function boot(s: ServerStore) {
  writeServerStore(s, dir);
  const svc = createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: () => {}, configDir: dir, reloadCheckMs: 0 });
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", CONV_W, "work");
  routed.ledger.pin("sess-l", CONV_L, "lab");
  // The subscription socket is a websocket in production: a recorder stands in for every server's.
  const real = routed.service.bind(routed);
  (routed as any).service = (name: string) => {
    const service = real(name);
    (service as any).getSubscriptionClient = () => ({
      onUpdate: (q: string, _a: any, cb: (rows: any) => void) => { const sub = { server: name, name: q, cb, closed: false }; subs.push(sub); return () => { sub.closed = true; }; },
      connectionState: () => ({ isWebSocketConnected: true }),
      subscribeToConnectionState: () => () => {},
    });
    return service;
  };
  return { routed, svc };
}

const cmd = (id: string, command: string, args: object = {}): LaneCommand => ({ id, command, args: JSON.stringify(args) });
const rowsOf = (v: unknown) => (v as Array<{ _id: string }>).map((r) => r._id);
const asked = (origin: string) => sent.filter((s) => s.origin === origin).map((s) => s.path);

// Each server hands the daemon a message and an answer for a session it owns, one that names nothing, and the default's own.
const feedRows = (conv: string, tag: string) => [{ _id: `${tag}-a`, conversation_id: conv, session_id: conv === CONV_W ? "sess-w" : "sess-l" }, { _id: `${tag}-none` }];

describe("what a sync-only server's feeds hand the daemon (HTTP read)", () => {
  for (const feed of [MSGS, PERMS]) {
    test(`${feed}: every row of a sync-only server is dropped and none is remembered, the others' stay`, async () => {
      const { svc, routed } = boot(storeWith("sync-only"));
      values[`${ME.url}|${feed}`] = [{ _id: "me-1", conversation_id: "conv-me" }];
      values[`${WORK.url}|${feed}`] = feedRows(CONV_W, "w");
      values[`${LAB.url}|${feed}`] = feedRows(CONV_L, "l");
      const rows = await svc.getClient().query(feed as any, { api_token: ME.token, user_id: ME.user, device_id: "dev" });
      expect(rowsOf(rows).sort()).toEqual(["l-a", "l-none", "me-1"]);
      expect(routed.ledger.serverOfFeed("w-a")).toBeUndefined();
      expect(routed.ledger.serverOfFeed("w-none")).toBeUndefined();
      expect(routed.ledger.serverOfFeed("l-a")).toBe("lab");
    });

    test(`${feed}: a switch to sync-only and back applies to the next read with no restart`, async () => {
      const { svc } = boot(storeWith());
      const read = async () => rowsOf(await svc.getClient().query(feed as any, { api_token: ME.token, user_id: ME.user, device_id: "dev" })).sort();
      values[`${ME.url}|${feed}`] = [];
      values[`${WORK.url}|${feed}`] = feedRows(CONV_W, "w");
      expect(await read()).toEqual(["w-a", "w-none"]);
      writeServerStore(storeWith("sync-only"), dir);
      expect(await read()).toEqual([]);
      writeServerStore(storeWith("full"), dir);
      expect(await read()).toEqual(["w-a", "w-none"]);
    });
  }
});

describe("what a sync-only server's feeds hand the daemon (subscription)", () => {
  for (const feed of [MSGS, PERMS]) {
    test(`${feed}: a full server's rows pass, and the same subscription drops them once the mode is switched, with no restart`, () => {
      const { svc } = boot(storeWith());
      const seen: string[][] = [];
      svc.getSubscriptionClient().onUpdate(feed as any, { api_token: ME.token, user_id: ME.user }, (rows: any) => seen.push(rowsOf(rows)));
      const work = subs.find((s) => s.server === "work" && s.name === feed)!;
      work.cb([{ _id: "m1", conversation_id: CONV_W }]);
      expect(seen.at(-1)).toEqual(["m1"]);
      writeServerStore(storeWith("sync-only"), dir);
      work.cb([{ _id: "m2", conversation_id: CONV_W }, { _id: "m3" }]);
      expect(seen.at(-1)).toEqual([]);
      subs.find((s) => s.server === "lab" && s.name === feed)!.cb([{ _id: "l1", conversation_id: CONV_L }]);
      expect(seen.at(-1)).toEqual(["l1"]);
      writeServerStore(storeWith("full"), dir);
      work.cb([{ _id: "m4", conversation_id: CONV_W }]);
      expect([...seen.at(-1)!].sort()).toEqual(["l1", "m4"]);
      expect(subs.filter((s) => s.server === "work" && s.name === feed).length).toBe(1);
    });

    test(`${feed}: a mode this build does not know drops the rows too, and the default's are never held`, () => {
      const { svc } = boot(storeWith("paused"));
      const seen: string[][] = [];
      svc.getSubscriptionClient().onUpdate(feed as any, { api_token: ME.token, user_id: ME.user }, (rows: any) => seen.push(rowsOf(rows)));
      subs.find((s) => s.server === "work" && s.name === feed)!.cb([{ _id: "m1", conversation_id: CONV_W }]);
      expect(seen.at(-1)).toEqual([]);
      subs.find((s) => s.server === "default" && s.name === feed)!.cb([{ _id: "d1", conversation_id: "conv-me" }]);
      expect(seen.at(-1)).toEqual(["d1"]);
    });
  }
});

describe("what a sync-only server's answers settle", () => {
  test("claiming a message for delivery resolves null for a sync-only session and asks nothing, and goes to a full server as before", async () => {
    const { svc } = boot(storeWith("sync-only"));
    expect(await svc.claimPendingMessageForDelivery("m1", CONV_W, "paste")).toBeNull();
    expect(asked(WORK.url)).toEqual([]);
    await svc.claimPendingMessageForDelivery("m2", CONV_L, "paste");
    expect(asked(LAB.url)).toEqual(["pendingMessages:claimPendingMessageForDelivery"]);
    // The switch applies to the next claim.
    writeServerStore(storeWith("full"), dir);
    await svc.claimPendingMessageForDelivery("m3", CONV_W, "paste");
    expect(asked(WORK.url)).toEqual(["pendingMessages:claimPendingMessageForDelivery"]);
  });

  test("a permission decision is null for a sync-only session and asks nothing, and is read from a full server", async () => {
    const { svc } = boot(storeWith("sync-only"));
    values[`${WORK.url}|permissions:getPermissionDecision`] = { _id: "p1", status: "approved", tool_name: "Bash" };
    values[`${LAB.url}|permissions:getPermissionDecision`] = { _id: "p2", status: "approved", tool_name: "Bash" };
    expect(await svc.getPermissionDecision("sess-w", "p1")).toBeNull();
    expect(asked(WORK.url)).toEqual([]);
    expect(await svc.getPermissionDecision("sess-l", "p2")).toMatchObject({ _id: "p2", status: "approved" });
  });

  test("a server's permission rules do not settle a call: checkPermission asks for a sync-only session, and a full server's allow still approves", async () => {
    const { svc } = boot(storeWith("sync-only"));
    values[`${WORK.url}|permissionRules:check`] = { action: "allow", reason: "rule" };
    values[`${LAB.url}|permissionRules:check`] = { action: "allow", reason: "rule" };
    const request = shellRequest("git push");
    expect(await svc.checkPermission(CONV_W, request)).toEqual({ action: "ask" });
    expect(asked(WORK.url)).toEqual([]);
    expect(await settlePermission(svc, CONV_W, request, () => {})).toBeNull();
    expect(await settlePermission(svc, CONV_L, request, () => {})).toEqual({ approved: true, settled: "rule" });
  });
});

describe("a session on a sync-only server falls back to the terminal prompt at once", () => {
  test("no card is made and nothing waits: handlePermissionRequest answers null, with and without rule terms", async () => {
    const { svc } = boot(storeWith("sync-only"));
    values[`${WORK.url}|permissionRules:check`] = { action: "allow", reason: "rule" };
    const logs: string[] = [];
    const started = Date.now();
    for (const ruleRequest of [undefined, shellRequest("git push")]) {
      const prompt = { tool_name: "Bash", arguments_preview: "git push", ...(ruleRequest && { ruleRequest }) };
      expect(await handlePermissionRequest(svc, CONV_W, "sess-w", prompt, (l) => logs.push(l))).toBeNull();
    }
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(asked(WORK.url)).toEqual([]);
    expect(logs.join("\n")).toContain("sync-only");
  });
});

describe("a command from a server this machine does not store", () => {
  test("is refused for that, not passed on to attribution, and a machine-wide command from a sync-only server keeps its own reason", () => {
    const { routed } = boot(storeWith("sync-only"));
    const deps = { routed, rules: () => routed.rules(), home: () => "/home/x" };
    const why = commandRefusal(deps, "ghost", cmd("g", "send_keys", { conversation_id: CONV_W }));
    expect(why).toContain("ghost");
    expect(why).toContain("not stored");
    expect(commandRefusal(deps, "work", cmd("r", "restart_daemon"))).toContain("acts on the whole machine");
    expect(commandRefusal(deps, "work", cmd("r", "restart_daemon"))).not.toContain("sync-only");
  });
});

// The mode is read while a row is being handled, and reading it can reload the stored servers: the lane
// is then gone (removed, or the file unreadable) by the time the row would be kept.
describe("a server that stops being stored while its feed is read passes nothing", () => {
  const without = (): ServerStore => ({ servers: { lab: entry(LAB) }, rules: [{ path_prefix: "/l", server: "lab" }] });

  for (const [how, change] of [
    ["is removed", (d: string) => writeServerStore(without(), d)],
    ["leaves an unreadable file", (d: string) => fs.writeFileSync(path.join(d, SERVERS_FILE), "{ not json")],
  ] as const) {
    test(`subscription: a permission answer pushed as a sync-only server ${how} is not published, then or on a later push from another lane`, () => {
      const { svc } = boot(storeWith("sync-only"));
      const seen: string[][] = [];
      svc.getSubscriptionClient().onUpdate(PERMS as any, { api_token: ME.token, user_id: ME.user }, (rows: any) => seen.push(rowsOf(rows)));
      const work = subs.find((s) => s.server === "work" && s.name === PERMS)!;
      change(dir);
      // The file is looked at at most once a second: the push is the first thing to read it.
      work.cb([{ _id: "p1", session_id: "sess-w", status: "approved" }]);
      expect(seen.flat()).not.toContain("p1");
      subs.find((s) => s.server === "lab" && s.name === PERMS)?.cb([{ _id: "l1", conversation_id: CONV_L }]);
      expect(seen.flat()).not.toContain("p1");
      expect(work.closed).toBe(true);
    });

    test(`subscription: the same holds for a full server that ${how} (nothing is published for a stopped lane)`, () => {
      const { svc } = boot(storeWith());
      const seen: string[][] = [];
      svc.getSubscriptionClient().onUpdate(MSGS as any, { api_token: ME.token, user_id: ME.user }, (rows: any) => seen.push(rowsOf(rows)));
      const work = subs.find((s) => s.server === "work" && s.name === MSGS)!;
      change(dir);
      work.cb([{ _id: "m1", conversation_id: CONV_W }]);
      expect(seen.flat()).not.toContain("m1");
    });
  }

  test("HTTP read: a sync-only server removed while its answer is in flight contributes nothing and remembers nothing", async () => {
    const { svc, routed } = boot(storeWith("sync-only"));
    values[`${WORK.url}|${PERMS}`] = feedRows(CONV_W, "w");
    values[`${LAB.url}|${PERMS}`] = feedRows(CONV_L, "l");
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const res = await inner(input, init);
      if (String(typeof input === "string" ? input : input.url ?? input).startsWith(WORK.url)) writeServerStore(without(), dir);
      return res;
    }) as typeof fetch;
    const rows = await svc.getClient().query(PERMS as any, { api_token: ME.token, user_id: ME.user, device_id: "dev" });
    expect(rowsOf(rows)).toEqual(["l-a", "l-none"]);
    expect(routed.ledger.serverOfFeed("w-a")).toBeUndefined();
  });
});

describe("a permission nobody can answer on a sync-only server", () => {
  test("drivesSession is false for a session or conversation on it, true elsewhere, and follows the mode with no restart", () => {
    const { routed } = boot(storeWith("sync-only"));
    const syncService = routed.asSyncService() as unknown as { drivesSession?: (id: string) => boolean };
    expect(syncService.drivesSession?.(CONV_W)).toBe(false);
    expect(syncService.drivesSession?.("sess-w")).toBe(false);
    expect(syncService.drivesSession?.(CONV_L)).toBe(true);
    expect(syncService.drivesSession?.("conv-unpinned")).toBe(true);
    writeServerStore(storeWith("full"), dir);
    expect(syncService.drivesSession?.(CONV_W)).toBe(true);
    writeServerStore(storeWith("paused"), dir);
    expect(syncService.drivesSession?.(CONV_W)).toBe(false);
  });

  test("the Codex app-server's answer to a call nobody was asked about is a decline for a held session, as before for the rest", async () => {
    const { svc } = boot(storeWith("sync-only"));
    // The expression of daemon.ts's onApproval, with the real handler in front of it.
    const answer = async (conversationId: string, session: string) => {
      const decision = await handlePermissionRequest(svc, conversationId, session, { tool_name: "item/commandExecution/requestApproval", arguments_preview: "{}" }, () => {});
      return decision?.approved ?? (svc as unknown as { drivesSession?: (id: string) => boolean }).drivesSession?.(conversationId) !== false;
    };
    expect(await answer(CONV_W, "sess-w")).toBe(false);
    expect(asked(WORK.url)).toEqual([]);
    // A session on a full server with no answer yet keeps today's default (a card that times out reads as approved there).
    values[`${LAB.url}|permissions:createPermissionRequest`] = "perm-1";
    values[`${LAB.url}|permissions:getPermissionDecision`] = { _id: "perm-1", status: "approved", tool_name: "Bash" };
    expect(await answer(CONV_L, "sess-l")).toBe(true);
  });

  test("a Permission needed notification for a held session is never sent, and every other notification and server still is", async () => {
    const { svc } = boot(storeWith("sync-only"));
    const note = (conversation_id: string, type: "permission_request" | "session_idle") => svc.createSessionNotification({ conversation_id, type, title: "t", message: "m" });
    await expect(note(CONV_W, "permission_request")).resolves.toBeUndefined();
    expect(asked(WORK.url)).toEqual([]);
    await note(CONV_W, "session_idle");
    expect(asked(WORK.url)).toEqual(["notifications:createSessionNotification"]);
    await note(CONV_L, "permission_request");
    expect(asked(LAB.url)).toEqual(["notifications:createSessionNotification"]);
  });
});
