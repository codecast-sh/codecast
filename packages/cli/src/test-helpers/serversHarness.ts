// What the multi-server tests share: a scratch codecast dir, the HTTP layer the
// SyncServices end in (globalThis.fetch) replaced by a recorder, and the
// daemon's own boot function pointed at both. Nothing here opens a socket, names
// a real server or holds a real token.

import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MANAGED_PREFS_ENV, resetManagedPolicyCache } from "../config/managedPolicy.js";
import { createDaemonSync } from "../servers/boot.js";
import { writeServerStore, type ServerStore } from "../servers/store.js";
import type { SyncService } from "../syncService.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./codecastDir.js";

export const ME = { url: "https://me.example", token: "tok-me", user: "u-me", team: "t-me" };
export const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
export const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
export const TOKENS = [ME.token, WORK.token, LAB.token];

export type Seen = { origin: string; path: string; text: string; args: any };

export type ServersHarness = {
  readonly dir: string;
  /** HOME for the test: transcripts under .claude/projects here are the machine's. */
  readonly home: string;
  /** Write a Claude transcript of `sessionId` whose cwd is `cwd`. */
  transcript(sessionId: string, cwd: string): void;
  /** Every request the HTTP layer saw, newest last. */
  seen: Seen[];
  logs: string[];
  /** What each request is answered with. */
  answers: (origin: string, path: string, args: any) => unknown;
  store(over?: Partial<ServerStore>): ServerStore;
  /** The daemon's sync service for this dir: writes `s` as servers.json first (null: leaves the file alone). */
  boot(s?: ServerStore | null, cache?: Record<string, string>, extra?: Partial<Parameters<typeof createDaemonSync>[0]>): SyncService;
  create(svc: SyncService, sessionId: string, projectPath: string): Promise<string>;
  /** The origins and paths of what was sent since the last call. */
  drain(): Array<[string, string]>;
};

/** Register the scratch dir and the recorder for each test of the calling file. */
export function serversHarness(prefix = "servers-"): ServersHarness {
  let prevEnv: Record<string, string | undefined> = {};
  let isolated: IsolatedCodecastDir | undefined;
  let realFetch: typeof fetch;
  const h: { -readonly [K in keyof ServersHarness]: ServersHarness[K] } = {
    dir: "",
    home: "",
    transcript: (sessionId, cwd) => {
      const folder = path.join(h.home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `${sessionId}.jsonl`), `${JSON.stringify({ type: "user", cwd, sessionId, message: { role: "user", content: "hi" } })}\n`);
    },
    seen: [] as Seen[],
    logs: [] as string[],
    answers: (_o: string, p: string) => (p === "conversations:createConversation" ? `conv-${h.seen.length}` : null),
    store: (over = {}) => ({
      servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, site_url: WORK.url, token_site: WORK.url, user_id: WORK.user }, lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url, site_url: LAB.url, token_site: LAB.url, user_id: LAB.user } },
      rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }],
      ...over,
    }),
    boot: (s = h.store(), cache = {}, extra = {}) => {
      if (s) writeServerStore(s, h.dir);
      return createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user, team_id: ME.team }, conversationCache: () => cache, log: (l) => h.logs.push(l), configDir: h.dir, reloadCheckMs: 0, ...extra });
    },
    create: (svc, sessionId, projectPath) => svc.createConversation({ userId: ME.user, teamId: ME.team, sessionId, agentType: "claude_code", projectPath }),
    drain: () => h.seen.splice(0).map((s) => [s.origin, s.path]),
  };
  beforeEach(() => {
    prevEnv = { [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV], HOME: process.env.HOME };
    isolated = isolateCodecastDir(prefix);
    h.dir = isolated.dir;
    // The daemon looks for a session's transcript under HOME: a scratch one, never the person's.
    h.home = path.join(h.dir, "home");
    fs.mkdirSync(h.home, { recursive: true });
    process.env.HOME = h.home;
    process.env[MANAGED_PREFS_ENV] = path.join(h.dir, "no-profile.json");
    resetManagedPolicyCache();
    h.seen = [];
    h.logs = [];
    h.answers = (_o: string, p: string) => (p === "conversations:createConversation" ? `conv-${h.seen.length}` : null);
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
      const text = `${url.href}\n${JSON.stringify(Object.fromEntries(new Headers(init?.headers).entries()))}\n${typeof init?.body === "string" ? init.body : ""}`;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const args = body.args?.[0] ?? body;
      h.seen.push({ origin: url.origin, path: body.path ?? url.pathname, text, args });
      return new Response(JSON.stringify({ status: "success", value: h.answers(url.origin, body.path, args), logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    resetManagedPolicyCache();
    isolated?.restore();
  });
  return h;
}
