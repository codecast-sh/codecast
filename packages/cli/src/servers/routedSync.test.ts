// The router against real SyncServices, with the HTTP layer they share
// (globalThis.fetch, which ConvexHttpClient's transport ends in) replaced by a
// recorder. Nothing here opens a socket or names a real server.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SyncService } from "../syncService.js";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { LEDGER_FILE } from "./ledger.js";
import { readServerStore, serversPath, writeServerStore, type ServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me", team: "t-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const TOKENS = [ME.token, WORK.token, LAB.token];
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_L = "bbbbbbbb-0000-4000-8000-000000000002";
const SESSION_M = "cccccccc-0000-4000-8000-000000000003";

type Seen = { origin: string; path: string; text: string; args: any };

let dir: string;
let seen: Seen[];
let answers: (origin: string, path: string, args: any) => unknown;
let realFetch: typeof fetch;
let logs: string[];
let prevEnv: Record<string, string | undefined>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "routed-sync-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  seen = [];
  logs = [];
  answers = (_o, p) => (p === "conversations:createConversation" ? `conv-${seen.length}` : null);
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const text = `${url.href}\n${JSON.stringify(Object.fromEntries(new Headers(init?.headers).entries()))}\n${typeof init?.body === "string" ? init.body : ""}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const args = body.args?.[0] ?? {};
    seen.push({ origin: url.origin, path: body.path ?? url.pathname, text, args });
    return new Response(JSON.stringify({ status: "success", value: answers(url.origin, body.path, args), logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const store = (over: Partial<ServerStore> = {}): ServerStore => ({
  servers: {
    work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, user_id: WORK.user },
    lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url, user_id: LAB.user },
  },
  rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }],
  ...over,
});

function boot(s: ServerStore | null = store(), cache: Record<string, string> = {}): SyncService {
  if (s) writeServerStore(s, dir);
  return createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user, team_id: ME.team }, conversationCache: () => cache, log: (l) => logs.push(l), configDir: dir });
}

const create = (svc: SyncService, sessionId: string, projectPath: string) =>
  svc.createConversation({ userId: ME.user, teamId: ME.team, sessionId, agentType: "claude_code", projectPath });

describe("which server a new session goes to", () => {
  test("a folder a rule covers syncs to that rule's server, with that server's token and user, and to no other", async () => {
    const svc = boot();
    await create(svc, SESSION_W, "/w/app");
    expect(seen).toHaveLength(1);
    expect(seen[0].origin).toBe(WORK.url);
    expect(seen[0].args.api_token).toBe(WORK.token);
    expect(seen[0].args.user_id).toBe(WORK.user);
    expect(seen[0].args.team_id).toBeUndefined();
    expect(seen[0].text).not.toContain(ME.token);
    expect(seen[0].text).not.toContain(ME.user);
  });

  test("a folder no rule covers goes to the default server, as before", async () => {
    const svc = boot();
    await create(svc, SESSION_M, "/home/me/play");
    expect(seen).toHaveLength(1);
    expect(seen[0].origin).toBe(ME.url);
    expect(seen[0].args).toMatchObject({ api_token: ME.token, user_id: ME.user, team_id: ME.team });
  });

  test("a server this machine is not signed in to holds the session back and sends it nowhere else", async () => {
    const svc = boot(store({ servers: { work: { url: WORK.url }, lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url } } }));
    await expect(create(svc, SESSION_W, "/w/app")).rejects.toThrow(/not signed in to server work: run cast server login work/);
    expect(seen).toHaveLength(0);
  });

  test("a rule set that cannot take effect holds back the folders it covers and leaves the rest on the default", async () => {
    writeServerStore(store(), dir);
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: store().servers, rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/w/", server: "lab" }] }));
    const svc = boot(null);
    await expect(create(svc, SESSION_W, "/w/app")).rejects.toThrow(/server rules cannot be applied/);
    expect(seen).toHaveLength(0);
    await create(svc, SESSION_M, "/home/me/play");
    expect(seen.map((s) => s.origin)).toEqual([ME.url]);
  });
});

describe("one session, one server", () => {
  test("moving a folder's rule later leaves the session where it first synced, and copies nothing across", async () => {
    answers = (_o, p, args) => (p === "conversations:createConversation" ? `conv-of-${args.session_id}` : null);
    await create(boot(), SESSION_W, "/w/app");
    seen.length = 0;

    // The person moves /w to the lab server, and the daemon restarts on the new rules.
    const moved = boot(store({ rules: [{ path_prefix: "/w", server: "lab" }, { path_prefix: "/l", server: "lab" }] }));
    // The first attempt's retry, and every later call about the session, still go to work.
    await create(moved, SESSION_W, "/w/app");
    await moved.updateTitle(`conv-of-${SESSION_W}`, "renamed");
    await moved.updateSessionAgentStatus(`conv-of-${SESSION_W}`, "idle");
    expect(seen.map((s) => s.origin)).toEqual([WORK.url, WORK.url, WORK.url]);

    // A new session in the moved folder goes to the new server.
    await create(moved, SESSION_L, "/w/other");
    expect(seen.at(-1)!.origin).toBe(LAB.url);
    // Nothing about the first session ever reached the lab server.
    expect(seen.filter((s) => s.origin === LAB.url).map((s) => s.text).join("\n")).not.toContain(SESSION_W);
    expect(seen.filter((s) => s.origin === LAB.url).map((s) => s.text).join("\n")).not.toContain(`conv-of-${SESSION_W}`);
  });

  test("a session synced before any server was added stays on the default when a rule later covers its folder", async () => {
    // The daemon's own conversation cache is the record of sessions synced before.
    const svc = boot(store(), { [SESSION_M]: "conv-old" });
    await svc.updateTitle("conv-old", "still mine");
    expect(seen.map((s) => s.origin)).toEqual([ME.url]);
    await create(svc, SESSION_M, "/w/app");
    expect(seen.at(-1)!.origin).toBe(ME.url);
  });

  test("a call that names sessions of two servers is refused before anything is sent", async () => {
    answers = (_o, p, args) => (p === "conversations:createConversation" ? `conv-of-${args.session_id}` : null);
    const svc = boot();
    await create(svc, SESSION_W, "/w/a");
    await create(svc, SESSION_L, "/l/b");
    seen.length = 0;
    await expect(svc.linkSessions(`conv-of-${SESSION_W}`, `conv-of-${SESSION_L}`)).rejects.toThrow(/one session syncs to one server/);
    expect(seen).toHaveLength(0);
  });

  test("a child session follows its parent's server, whatever its own folder says", async () => {
    answers = (_o, p, args) => (p === "conversations:createConversation" ? `conv-of-${args.session_id}` : null);
    const svc = boot();
    await create(svc, SESSION_W, "/w/a");
    seen.length = 0;
    await svc.createConversation({ userId: ME.user, sessionId: SESSION_M, agentType: "claude_code", projectPath: "/home/me/play", parentConversationId: `conv-of-${SESSION_W}` });
    expect(seen.map((s) => s.origin)).toEqual([WORK.url]);
  });
});

describe("tokens stay with their own server", () => {
  test("no request to a server carries another server's token, across the calls this test makes (a creation, titles and statuses, a query, a feed, an answer, a heartbeat, a resource report; methods.guard.test.ts routes every method)", async () => {
    answers = (o, p, args) => {
      if (p === "conversations:createConversation") return `conv-of-${args.session_id}`;
      if (p === "pendingMessages:getPendingMessagesForDaemon") return [{ _id: `msg-${o}`, conversation_id: `conv-of-${o === WORK.url ? SESSION_W : SESSION_M}`, content: "hi" }];
      return null;
    };
    const svc = boot();
    await create(svc, SESSION_W, "/w/a");
    await create(svc, SESSION_L, "/l/b");
    await create(svc, SESSION_M, "/home/me/c");
    await svc.updateTitle(`conv-of-${SESSION_W}`, "t");
    await svc.updateSessionAgentStatus(`conv-of-${SESSION_L}`, "idle");
    await svc.getClient().query("conversations:get" as any, { api_token: ME.token, conversation_id: `conv-of-${SESSION_W}` });
    await svc.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, { api_token: ME.token, device_id: "d1" });
    await svc.updateMessageStatus({ messageId: `msg-${WORK.url}`, status: "injected" } as any);
    await svc.heartbeatManagedSessionsBatch([{ session_id: SESSION_W }, { session_id: SESSION_L }, { session_id: SESSION_M }]);
    await svc.reportMachineResources({ version: 1, deviceId: "d1", platform: "linux", sample: {} as any, processes: [], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] });

    const owner: Record<string, string> = { [ME.url]: ME.token, [WORK.url]: WORK.token, [LAB.url]: LAB.token };
    expect(new Set(seen.map((s) => s.origin))).toEqual(new Set([ME.url, WORK.url, LAB.url]));
    for (const s of seen) {
      for (const token of TOKENS) {
        if (token !== owner[s.origin]) expect(s.text, `a request to ${s.origin} (${s.path}) carried ${token}`).not.toContain(token);
      }
    }
    // And every one of them did carry its own server's token.
    for (const s of seen) expect(s.text).toContain(owner[s.origin]);
  });

  test("the feeds are read from every server, each with its own token, and the answer goes back to the server that sent the message", async () => {
    answers = (o, p) => (p === "pendingMessages:getPendingMessagesForDaemon" ? [{ _id: `msg-${o}`, conversation_id: `c-${o}`, content: "x", spread_next: "s" }] : null);
    const svc = boot();
    routedSync()!.ledger.pin(undefined, `c-${WORK.url}`, "work");
    routedSync()!.ledger.pin(undefined, `c-${LAB.url}`, "lab");
    const rows = (await svc.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, { api_token: ME.token, device_id: "d1", spread_after: "cursor" })) as any[];
    expect(rows.map((r) => r._id).sort()).toEqual([`msg-${LAB.url}`, `msg-${ME.url}`, `msg-${WORK.url}`].sort());
    expect(rows.filter((r) => r.spread_next).map((r) => r._id)).toEqual([`msg-${ME.url}`]);
    const lane = seen.filter((s) => s.origin !== ME.url);
    expect(lane.every((s) => !("spread_after" in s.args))).toBe(true);
    seen.length = 0;
    await svc.updateMessageStatus({ messageId: `msg-${LAB.url}`, status: "injected" } as any);
    expect(seen.map((s) => [s.origin, s.args.api_token])).toEqual([[LAB.url, LAB.token]]);
  });

  test("an image a lane's message carries is fetched from that lane, and an upload for its conversation goes there too", async () => {
    answers = (o, p) => (p === "pendingMessages:getPendingMessagesForDaemon" && o === LAB.url ? [{ _id: "m-lab", conversation_id: "conv-lab", content: "x", image_storage_ids: ["st-lab"] }] : null);
    const svc = boot();
    routedSync()!.ledger.pin(undefined, "conv-lab", "lab");
    await svc.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, { api_token: ME.token, device_id: "d1" });
    seen.length = 0;
    await svc.getImageUrl("st-lab");
    expect(seen.map((s) => [s.origin, s.args.api_token])).toEqual([[LAB.url, LAB.token]]);
    seen.length = 0;
    await expect(svc.getImageUrl("st-unseen")).rejects.toThrow(/server is not known/);
    expect(seen).toHaveLength(0);
    await svc.getImageUrl("st-unseen", "conv-not-pinned");
    expect(seen.map((s) => s.origin)).toEqual([ME.url]);
    seen.length = 0;
    await svc.offloadImages([{ images: [{ mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==" }] }], "conv-lab");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.origin === LAB.url && !s.text.includes(ME.token) && !s.text.includes(WORK.token))).toBe(true);
  });
});

describe("what a server sees of the machine", () => {
  test("each server gets only its own sessions' processes, groups and waiting asks", async () => {
    answers = (_o, p, args) => (p === "conversations:createConversation" ? `conv-of-${args.session_id}` : null);
    const svc = boot();
    await create(svc, SESSION_W, "/w/a");
    await create(svc, SESSION_L, "/l/b");
    await create(svc, SESSION_M, "/home/me/c");
    seen.length = 0;
    const proc = (pid: number, sessionId?: string, kind: "agent" | "system" = "agent") => ({ pid, ppid: 1, name: `p${pid}`, kind, cpu: 10, rss: 100, ...(sessionId ? { sessionId } : {}) });
    await svc.reportMachineResources({
      version: 1, deviceId: "d1", platform: "linux", sample: { at: 1 } as any,
      processes: [proc(1, SESSION_W), proc(2, SESSION_L), proc(3, SESSION_M), proc(4, undefined, "system")],
      groups: [{ kind: "agent", cpu: 30, rss: 300, processCount: 3 }], omittedProcessCount: 5, collectionDurationMs: 1, limitations: [],
      waitingJobs: [{ kind: "typecheck", project: "web", conversationId: `conv-of-${SESSION_W}`, at: 1 }, { kind: "typecheck", project: "cli", at: 2 }],
    });
    const byOrigin = new Map(seen.map((s) => [s.origin, s.args.snapshot]));
    expect(byOrigin.get(WORK.url).processes.map((p: any) => p.pid)).toEqual([1]);
    expect(byOrigin.get(LAB.url).processes.map((p: any) => p.pid)).toEqual([2]);
    expect(byOrigin.get(ME.url).processes.map((p: any) => p.pid)).toEqual([3, 4]);
    expect(byOrigin.get(WORK.url).groups).toEqual([{ kind: "agent", cpu: 10, rss: 100, processCount: 1 }]);
    expect(byOrigin.get(WORK.url).waitingJobs.map((j: any) => j.project)).toEqual(["web"]);
    expect(byOrigin.get(LAB.url).waitingJobs).toBeUndefined();
    expect(byOrigin.get(ME.url).waitingJobs.map((j: any) => j.project)).toEqual(["cli"]);
    for (const [origin, other] of [[WORK.url, SESSION_L], [WORK.url, SESSION_M], [LAB.url, SESSION_W], [ME.url, SESSION_W], [ME.url, SESSION_L]] as const) {
      expect(seen.find((s) => s.origin === origin)!.text).not.toContain(other);
    }
  });

  test("the managed-session heartbeat is split by owner, and each server hears about its own sessions only", async () => {
    answers = (_o, p, args) => (p === "conversations:createConversation" ? `conv-of-${args.session_id}` : p === "managedSessions:heartbeatBatch" ? { updated: args.sessions.length } : null);
    const svc = boot();
    await create(svc, SESSION_W, "/w/a");
    await create(svc, SESSION_M, "/home/me/c");
    seen.length = 0;
    const out = await svc.heartbeatManagedSessionsBatch([{ session_id: SESSION_W }, { session_id: SESSION_M }]);
    expect(out).toEqual({ updated: 2 });
    expect(seen.map((s) => [s.origin, s.args.sessions.map((x: any) => x.session_id)])).toEqual([[WORK.url, [SESSION_W]], [ME.url, [SESSION_M]]]);
  });

  test("git activity read off a checkout goes to the server that owns the checkout's folder, and only there", async () => {
    const svc = boot();
    seen.length = 0;
    for (const root of ["/w/a", "/l/b", "/home/me/c"]) await svc.recordGitActivity({ root, repository: `repo-${path.basename(root)}`, events: [{ kind: "commit", sha: `sha-of-${path.basename(root)}` }] });
    expect(seen.map((s) => [s.origin, s.args.root])).toEqual([[WORK.url, "/w/a"], [LAB.url, "/l/b"], [ME.url, "/home/me/c"]]);
    expect(seen.find((s) => s.origin === ME.url)!.text).not.toContain("sha-of-a");
  });

  test("a browser-tab report reaches every server, an empty one for a server with no tabs, so its stale rows clear", async () => {
    const svc = boot();
    await svc.reportBrowserTabs([]);
    expect(seen.map((s) => s.origin).sort()).toEqual([LAB.url, ME.url, WORK.url].sort());
  });
});

describe("a machine with no extra server", () => {
  test("gets the plain SyncService, writes nothing, and sends the very request it always did", async () => {
    answers = () => "conv-1";
    const params = { userId: ME.user, teamId: ME.team, sessionId: SESSION_M, agentType: "claude_code" as const, projectPath: "/home/me/play", startedAt: 5 };
    const plain = new SyncService({ convexUrl: ME.url, authToken: ME.token, userId: ME.user });
    await plain.createConversation(params);
    const direct = seen.splice(0);

    const svc = boot(null);
    expect(svc).toBeInstanceOf(SyncService);
    expect(routedSync()).toBeNull();
    await svc.createConversation(params);
    expect(seen).toEqual(direct);
    expect(fs.existsSync(serversPath(dir))).toBe(false);
    expect(fs.existsSync(path.join(dir, LEDGER_FILE))).toBe(false);
  });

  test("a servers.json that holds nothing is the same as none", () => {
    expect(boot({ servers: {}, rules: [] })).toBeInstanceOf(SyncService);
    expect(readServerStore(dir).problems).toEqual([]);
  });
});
