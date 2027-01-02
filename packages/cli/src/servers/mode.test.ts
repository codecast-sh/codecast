// A server in sync-only mode (servers.json, `cast server mode`): its lane keeps
// its beat and its sessions' sync and refuses every command it sends but
// `version`, answered at the server's site with the reason. HTTP is the same
// recorder the lane tests use, and the daemon's command executor is a fake.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Config } from "../config/types.js";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { commandRefusal, LANE_COMMANDS, startServerLanes, type LaneCommand } from "./lanes.js";
import { readServerStore, serversPath, updateStoredServer, writeServerStore, type ServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const CONV_W = "conv-work-1";

let dir: string;
let realFetch: typeof fetch;
let sent: Array<{ origin: string; path: string; body: any }>;
let commandsFor: Record<string, LaneCommand[]>;
let teamFor: Record<string, string | null>;
let logs: string[];
let prevEnv: Record<string, string | undefined>;
let stop: (() => void) | undefined;
let pushed: Record<string, (cmds: LaneCommand[]) => void>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mode-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  sent = [];
  logs = [];
  commandsFor = {};
  teamFor = {};
  pushed = {};
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    sent.push({ origin: url.origin, path: url.pathname, body });
    if (url.pathname === "/cli/heartbeat") return new Response(JSON.stringify({ commands: commandsFor[url.origin] ?? [], team_id: teamFor[url.origin] ?? null }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ status: "success", value: body.path === "conversations:createConversation" ? "conv-new" : null, logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  stop?.();
  stop = undefined;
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
  const svc = createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir, reloadCheckMs: 0 });
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", CONV_W, "work");
  return { routed, svc };
}

const cmd = (id: string, command: string, args: object = {}): LaneCommand => ({ id, command, args: JSON.stringify(args) });
const deps = (routed: NonNullable<ReturnType<typeof routedSync>>) => ({ routed, rules: () => routed.rules(), home: () => "/home/x" });
// A lane answers over a heartbeat round trip and a subscription, so a test waits for what it then reads; settle() is
// only the short grace before asserting that nothing more happened.
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); };
const results = () => sent.filter((s) => s.path === "/cli/command-result");
const answered = (id: string) => results().some((r) => r.body.command_id === id);

/** One command of each kind a lane may run, each shaped to pass admission for `work` when its mode lets it. */
const EVERY_KIND: LaneCommand[] = [
  cmd("k-start", "start_session", { project_path: "/w/app", agent_type: "claude_code" }),
  cmd("k-resume", "resume_session", { conversation_id: CONV_W, project_path: "/w/app" }),
  cmd("k-fork", "fork_session", { conversation_id: CONV_W, project_path: "/w/app" }),
  cmd("k-keys", "send_keys", { conversation_id: CONV_W }),
  cmd("k-kill", "kill_session", { conversation_id: CONV_W }),
  cmd("k-escape", "escape", { conversation_id: CONV_W }),
  cmd("k-rewind", "rewind", { conversation_id: CONV_W }),
  cmd("k-rewind-files", "rewind_files", { conversation_id: CONV_W }),
  cmd("k-hibernate", "hibernate_session", { conversation_id: CONV_W }),
  cmd("k-perm", "set_permission_mode", { conversation_id: CONV_W }),
  cmd("k-backend", "switch_claude_backend", { conversation_id: CONV_W }),
  cmd("k-quiesce", "quiesce_session", { conversation_id: CONV_W }),
  cmd("k-release", "release_session", { conversation_id: CONV_W }),
  cmd("k-drop", "drop_start", { conversation_id: CONV_W, ids: [] }),
  cmd("k-retire", "retire_on_live", { conversation_id: CONV_W }),
  cmd("k-restart", "restart_daemon"),
  cmd("k-export", "export_folder", { path: "/w/x" }),
];

describe("what a sync-only server's commands are held to", () => {
  test("the fixture holds every kind a lane may run but version, and each passes admission while the server is full", () => {
    expect([...LANE_COMMANDS].filter((c) => c !== "version").sort()).toEqual(EVERY_KIND.map((c) => c.command).filter((c) => LANE_COMMANDS.has(c)).sort());
    const { routed } = boot(storeWith());
    for (const c of EVERY_KIND.filter((k) => LANE_COMMANDS.has(k.command))) expect(commandRefusal(deps(routed), "work", c), c.command).toBeNull();
  });

  test("every command but version is refused with the mode as the reason, and version passes", () => {
    const { routed } = boot(storeWith("sync-only"));
    for (const c of EVERY_KIND) expect(commandRefusal(deps(routed), "work", c), c.command).toBeString();
    for (const c of EVERY_KIND.filter((k) => LANE_COMMANDS.has(k.command))) expect(commandRefusal(deps(routed), "work", c), c.command).toContain("sync-only");
    expect(commandRefusal(deps(routed), "work", cmd("v", "version"))).toBeNull();
    // Only the server whose entry says so: another server's commands run as before.
    expect(commandRefusal(deps(routed), "lab", cmd("l", "send_keys", { conversation_id: "conv-lab" }))).toBeNull();
  });

  test("an absent mode and full run commands; a mode this build does not know holds them", () => {
    for (const [mode, held] of [[undefined, false], ["full", false], ["read-only", true], ["", true], ["Sync-Only", true]] as const) {
      writeServerStore(storeWith(mode), dir);
      const { routed } = boot(storeWith(mode));
      const why = commandRefusal(deps(routed), "work", cmd("1", "send_keys", { conversation_id: CONV_W }));
      expect(why === null, `mode ${JSON.stringify(mode)}`).toBe(!held);
      if (held) expect(why).toContain("does not know");
      expect(commandRefusal(deps(routed), "work", cmd("2", "version"))).toBeNull();
    }
  });
});

describe("a sync-only lane", () => {
  const start = (routed: NonNullable<ReturnType<typeof routedSync>>, executed: Array<{ cmds: LaneCommand[]; config: Config }>) => {
    // The command subscription is a websocket in production: a recorder stands in, and keeps what a server pushes.
    const real = routed.service.bind(routed);
    (routed as any).service = (name: string) => {
      const service = real(name);
      (service as any).getSubscriptionClient = () => ({ onUpdate: (_q: string, _a: any, cb: (c: LaneCommand[]) => void) => { pushed[name] = cb; return () => {}; } });
      return service;
    };
    stop = startServerLanes({
      routed,
      machine: async () => ({ version: "9.9.9", device_id: "dev-1", boot_id: "boot-1" }),
      defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token, user_id: ME.user } as Config),
      execute: async (cmds, config) => { executed.push({ cmds, config }); },
      rules: () => routed.rules(),
      home: () => "/home/x",
      defaultUrl: () => ME.url,
      log: (l) => logs.push(l),
    });
  };

  test("every kind is refused at the server's site and never executed, version runs, and the beat and the sync still go to it", async () => {
    const { routed, svc } = boot(storeWith("sync-only"));
    commandsFor[WORK.url] = [...EVERY_KIND, cmd("k-version", "version")];
    const executed: Array<{ cmds: LaneCommand[]; config: Config }> = [];
    start(routed, executed);
    await pollUntil(() => executed.length > 0 && results().length >= EVERY_KIND.length && !!pushed.work, "the lane's first beat to be answered");
    await settle();
    expect(executed.map((e) => e.cmds.map((c) => c.id))).toEqual([["k-version"]]);
    const first = results();
    expect(first.map((r) => r.body.command_id).sort()).toEqual(EVERY_KIND.map((c) => c.id).sort());
    for (const r of first) {
      expect([r.origin, r.body.api_token]).toEqual([WORK.url, WORK.token]);
      expect(r.body.error).toContain(LANE_COMMANDS.has(EVERY_KIND.find((c) => c.id === r.body.command_id)!.command) ? "sync-only" : "");
    }
    expect(logs.filter((l) => l.includes("[SERVERS] work:") && l.includes("sync-only")).length).toBe(EVERY_KIND.filter((c) => LANE_COMMANDS.has(c.command)).length);
    // Pushed again by the subscription, the same ids are not answered or logged twice.
    pushed.work(EVERY_KIND);
    await settle();
    expect(results().length).toBe(first.length);
    // The machine is still registered there, and a session in its folder still syncs to it.
    expect(sent.some((s) => s.origin === WORK.url && s.path === "/cli/heartbeat" && s.body.api_token === WORK.token)).toBe(true);
    sent.length = 0;
    await svc.createConversation({ userId: ME.user, sessionId: "sess-new", agentType: "claude_code", projectPath: "/w/app" });
    expect(sent.map((s) => [s.origin, s.body.path])).toEqual([[WORK.url, "conversations:createConversation"]]);
  });

  test("switching the mode in servers.json changes the next command with no restart", async () => {
    const { routed } = boot(storeWith("sync-only"));
    const executed: Array<{ cmds: LaneCommand[]; config: Config }> = [];
    start(routed, executed);
    await pollUntil(() => !!pushed.work && sent.some((s) => s.path === "/cli/heartbeat"), "the lane to beat and subscribe");
    await settle();
    const beats = sent.filter((s) => s.path === "/cli/heartbeat").length;
    pushed.work([cmd("a", "send_keys", { conversation_id: CONV_W })]);
    await pollUntil(() => answered("a"), "a to be refused");
    expect(executed).toEqual([]);

    writeServerStore(storeWith("full"), dir);
    pushed.work([cmd("b", "send_keys", { conversation_id: CONV_W })]);
    await pollUntil(() => executed.length === 1, "b to run");
    expect(executed.map((e) => e.cmds.map((c) => c.id))).toEqual([["b"]]);

    writeServerStore(storeWith("sync-only"), dir);
    pushed.work([cmd("c", "send_keys", { conversation_id: CONV_W })]);
    await pollUntil(() => answered("c"), "c to be refused");
    expect(executed.length).toBe(1);

    // An entry with no mode field is full again.
    writeServerStore(storeWith(), dir);
    pushed.work([cmd("d", "send_keys", { conversation_id: CONV_W })]);
    await pollUntil(() => executed.length === 2, "d to run");
    await settle();
    expect(executed.map((e) => e.cmds.map((c) => c.id))).toEqual([["b"], ["d"]]);
    expect(results().map((s) => s.body.command_id)).toEqual(["a", "c"]);
    // The lane was never restarted: the same subscription, no second beat.
    expect(sent.filter((s) => s.path === "/cli/heartbeat").length).toBe(beats);
    expect(logs.join("\n")).not.toContain("lane stopped");
  });

  test("a mode this build does not know holds the commands, and says so at the server's site", async () => {
    const { routed } = boot(storeWith("paused"));
    const executed: Array<{ cmds: LaneCommand[]; config: Config }> = [];
    commandsFor[WORK.url] = [cmd("u1", "send_keys", { conversation_id: CONV_W }), cmd("u2", "version")];
    start(routed, executed);
    await pollUntil(() => executed.length > 0 && answered("u1"), "the lane's first beat to be answered");
    await settle();
    expect(executed.map((e) => e.cmds.map((c) => c.id))).toEqual([["u2"]]);
    expect(sent.find((s) => s.path === "/cli/command-result")?.body.error).toContain("does not know");
  });
});

describe("a server never changes its own mode", () => {
  test("nothing a server sends or answers reaches the stored mode: the file is the same after every command and a team id", async () => {
    const { routed } = boot(storeWith("sync-only"));
    const before = fs.readFileSync(serversPath(dir), "utf-8");
    commandsFor[WORK.url] = [...EVERY_KIND, cmd("k-version", "version")];
    teamFor[WORK.url] = "t-new";
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    stop = startServerLanes({
      routed, machine: async () => ({ device_id: "dev-1", boot_id: "boot-1" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token } as Config),
      execute: async () => {}, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => logs.push(l),
    });
    await pollUntil(() => readServerStore(dir, ME.url).servers.work?.team_id === "t-new" && results().length >= EVERY_KIND.length, "the lane's first beat to be answered");
    await settle();
    const after = readServerStore(dir, ME.url);
    // The one thing a heartbeat answer writes is the team id.
    expect(after.servers.work).toEqual({ ...storeWith("sync-only").servers.work, team_id: "t-new" });
    expect(after.servers.work.mode).toBe("sync-only");
    expect(fs.readFileSync(serversPath(dir), "utf-8")).not.toBe(before);
    expect(JSON.parse(fs.readFileSync(serversPath(dir), "utf-8")).servers.work.mode).toBe("sync-only");
  });

  test("the daemon's writer drops a mode it is handed, whatever the type says", () => {
    boot(storeWith("sync-only"));
    expect(updateStoredServer("work", { team_id: "t-1", mode: "full" } as any, dir, ME.url)).toBe(true);
    expect(readServerStore(dir, ME.url).servers.work).toMatchObject({ team_id: "t-1", mode: "sync-only" });
  });

  test("only servers/command.ts writes the store, and the writers the daemon calls name no mode", () => {
    const src = path.resolve(import.meta.dir, "..");
    const files: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { if (!/^(fixtures|test-helpers|node_modules)$/.test(e.name)) walk(f); } else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) files.push(f); } };
    walk(src);
    const callers = (needle: RegExp) => files.filter((f) => needle.test(fs.readFileSync(f, "utf-8"))).map((f) => path.relative(src, f)).sort();
    expect(callers(/\bwriteServerStore\(/)).toEqual(["servers/command.ts", "servers/store.ts"]);
    expect(callers(/\bupdateStoredServer\(/)).toEqual(["serverSelectBoot.ts", "servers/lanes.ts", "servers/store.ts"]);
    for (const f of ["serverSelectBoot.ts", "servers/lanes.ts"]) {
      for (const line of fs.readFileSync(path.join(src, f), "utf-8").split("\n")) if (line.includes("updateStoredServer(")) expect(line, f).not.toMatch(/\bmode\b/);
    }
  }, 120_000);
});

describe("what the store holds", () => {
  test("a mode round-trips, and one that is not text makes the file unreadable rather than full", () => {
    writeServerStore(storeWith("sync-only"), dir);
    expect(readServerStore(dir, ME.url).servers.work.mode).toBe("sync-only");
    expect(readServerStore(dir, ME.url).servers.lab.mode).toBeUndefined();
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { work: { url: WORK.url, mode: true } }, rules: [] }));
    const bad = readServerStore(dir, ME.url);
    expect(bad.unreadable).toBe(true);
    expect(bad.problems[0]).toContain("mode is not text");
  });
});
