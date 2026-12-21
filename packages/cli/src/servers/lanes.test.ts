// The extra servers' lanes: what a lane's heartbeat says, what commands it
// takes, and what it refuses. HTTP is the same recorder the router tests use
// (globalThis.fetch replaced), and the daemon's command executor is a fake.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Config } from "../config/types.js";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { admitCommands, commandConfig, createDaemonSync, holdClaim, releaseHeldLaneClaims, routedSync } from "./boot.js";
import { CLAIM_LEASE_MS, MAX_REFUSED_COMMANDS, holdLaneClaim, isLaneConfig, commandRefusal, releaseLaneClaims, startServerLanes, type LaneCommand, type LanesHandle } from "./lanes.js";
import { writeServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const CONV_W = "conv-work-1";
const CONV_L = "conv-lab-1";

let dir: string;
let realFetch: typeof fetch;
let sent: Array<{ origin: string; path: string; body: any }>;
let commandsFor: Record<string, LaneCommand[]>;
let logs: string[];
let prevEnv: Record<string, string | undefined>;
let stop: (() => void) | undefined;
let subscribed: Array<{ name: string; q: string; args: any }>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lanes-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  sent = [];
  subscribed = [];
  logs = [];
  commandsFor = {};
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    sent.push({ origin: url.origin, path: url.pathname, body });
    const payload = url.pathname === "/cli/heartbeat" ? { commands: commandsFor[url.origin] ?? [], team_id: null } : {};
    return new Response(JSON.stringify(url.pathname === "/cli/heartbeat" ? payload : { status: "success", value: null, logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  stop?.();
  stop = undefined;
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

function boot() {
  writeServerStore({
    servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, site_url: WORK.url, token_site: WORK.url, user_id: WORK.user }, lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url, site_url: LAB.url, token_site: LAB.url, user_id: LAB.user } },
    rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }],
  }, dir);
  createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir });
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", CONV_W, "work");
  routed.ledger.pin("sess-l", CONV_L, "lab");
  return routed;
}

const cmd = (id: string, command: string, args: object = {}): LaneCommand => ({ id, command, args: JSON.stringify(args) });
const deps = (routed: ReturnType<typeof boot>) => ({ routed, rules: () => routed.rules(), home: () => "/home/x" });

describe("what a lane refuses", () => {
  test("a machine-wide command from an extra server is refused, a per-session one is not", () => {
    const routed = boot();
    expect(commandRefusal(deps(routed), "work", cmd("1", "restart_daemon"))).toContain("whole machine");
    expect(commandRefusal(deps(routed), "work", cmd("2", "export_folder", { path: "/w/x" }))).toContain("whole machine");
    expect(commandRefusal(deps(routed), "work", cmd("3", "send_keys", { conversation_id: CONV_W }))).toBeNull();
  });

  test("a command for a conversation that syncs to another server is refused", () => {
    const routed = boot();
    const why = commandRefusal(deps(routed), "work", cmd("1", "kill_session", { conversation_id: CONV_L }));
    expect(why).toContain("one session, one server");
    expect(why).toContain("lab");
  });

  test("a session start is allowed in a folder its server owns, and refused in another server's or the default's", () => {
    const routed = boot();
    expect(commandRefusal(deps(routed), "work", cmd("1", "start_session", { project_path: "/w/app" }))).toBeNull();
    expect(commandRefusal(deps(routed), "work", cmd("2", "start_session", { project_path: "/l/app" }))).toContain("server lab");
    const home = commandRefusal(deps(routed), "work", cmd("3", "start_session", { project_path: "/elsewhere" }));
    expect(home).toContain("the default server");
    expect(home).toContain("cast server rule add");
  });
});

describe("what the default server's commands are held to", () => {
  test("the same two checks as a lane's: the pinned owner first, then the folder's rule", () => {
    const routed = boot();
    expect(commandRefusal(deps(routed), "default", cmd("1", "kill_session", { conversation_id: CONV_W }))).toContain("syncs to server work, not default");
    expect(commandRefusal(deps(routed), "default", cmd("2", "start_session", { project_path: "/w/app" }))).toContain("/w/app is set to server work");
    expect(commandRefusal(deps(routed), "default", cmd("3", "start_session", { project_path: "/elsewhere" }))).toBeNull();
    expect(commandRefusal(deps(routed), "default", cmd("4", "restart_daemon"))).toBeNull();
    routed.ledger.pin(undefined, "conv-d", "default", "/w/app");
    // A pinned conversation resumes in the folder it was placed in (given as its recorded folder), not in another server's.
    expect(commandRefusal(deps(routed), "default", cmd("5", "resume_session", { conversation_id: "conv-d", project_path: "/w/app" }), undefined, ["/w/app"])).toBeNull();
    expect(commandRefusal(deps(routed), "default", cmd("5b", "resume_session", { conversation_id: "conv-d", project_path: "/w/app" }))).toContain("/w/app is set to server work");
  });
});

describe("a lane's heartbeat and commands", () => {
  const start = (routed: ReturnType<typeof boot>, executed: Array<{ cmds: LaneCommand[]; config: Config }>, defaultConfig: Config = { convex_url: ME.url, auth_token: ME.token, user_id: ME.user } as Config) => {
    // The command subscription is a websocket in production: a recorder stands in, so nothing connects anywhere.
    (routed as any).service = (name: string) => ({ getSubscriptionClient: () => ({ onUpdate: (q: string, args: any) => { subscribed.push({ name, q, args }); return () => {}; } }) });
    stop = startServerLanes({
      routed,
      machine: async (server) => ({ version: "9.9.9", device_id: "dev-1", boot_id: "boot-1", pending_syncs: routed.ledger.countOn(server) }),
      defaultConfig: () => defaultConfig,
      execute: async (cmds, config) => { executed.push({ cmds, config }); },
      rules: () => routed.rules(),
      home: () => "/home/x",
      defaultUrl: () => ME.url,
      log: (l) => logs.push(l),
    });
  };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); };

  test("each extra server hears from this machine with its own token and nothing of another server's work", async () => {
    const routed = boot();
    start(routed, []);
    await settle();
    const beats = sent.filter((s) => s.path === "/cli/heartbeat");
    expect(beats.map((b) => b.origin).sort()).toEqual([LAB.url, WORK.url]);
    for (const b of beats) {
      const mine = b.origin === WORK.url ? WORK : LAB;
      const other = b.origin === WORK.url ? LAB : WORK;
      expect(b.body.api_token).toBe(mine.token);
      expect(b.body.device_id).toBe("dev-1");
      const text = JSON.stringify(b.body);
      const theirs = b.origin === WORK.url ? ["sess-l", CONV_L] : ["sess-w", CONV_W];
      for (const forbidden of [ME.token, other.token, other.user, ME.user, ...theirs]) expect(text).not.toContain(forbidden);
    }
    expect(sent.every((s) => s.origin !== ME.url)).toBe(true);
    expect(subscribed.map((s) => [s.name, s.q, s.args.api_token]).sort()).toEqual([["lab", "users:getMyPendingCommands", LAB.token], ["work", "users:getMyPendingCommands", WORK.token]]);
  });

  test("a command is run with the lane's server and token, a refused one is reported to that server and not run", async () => {
    const routed = boot();
    commandsFor[WORK.url] = [cmd("ok-1", "send_keys", { conversation_id: CONV_W }), cmd("bad-1", "kill_session", { conversation_id: CONV_L }), cmd("bad-2", "restart_daemon")];
    const executed: Array<{ cmds: LaneCommand[]; config: Config }> = [];
    start(routed, executed);
    await settle();
    expect(executed.length).toBe(1);
    expect(executed[0].cmds.map((c) => c.id)).toEqual(["ok-1"]);
    expect(executed[0].config).toMatchObject({ convex_url: WORK.url, site_url: WORK.url, auth_token: WORK.token, user_id: WORK.user });
    expect(isLaneConfig(executed[0].config)).toBe(true);
    expect(isLaneConfig({ convex_url: ME.url })).toBe(false);
    const results = sent.filter((s) => s.path === "/cli/command-result");
    expect(results.map((r) => [r.origin, r.body.command_id, r.body.api_token]).sort()).toEqual([[WORK.url, "bad-1", WORK.token], [WORK.url, "bad-2", WORK.token]]);
    expect(results.every((r) => typeof r.body.error === "string" && r.body.error.length > 0)).toBe(true);
  });

  test("a refusal is reported once, and the commands it remembers are bounded: the oldest is reported again if it is still pending", async () => {
    const routed = boot();
    start(routed, []);
    await settle();
    const beat = async (ids: string[]) => {
      commandsFor[WORK.url] = ids.map((id) => cmd(id, "restart_daemon"));
      await (stop as LanesHandle).beatNow("work");
    };
    const reported = (id: string) => sent.filter((s) => s.path === "/cli/command-result" && s.body.command_id === id).length;
    const ids = Array.from({ length: MAX_REFUSED_COMMANDS + 1 }, (_, i) => `bad-${i}`);
    await beat(ids);
    expect(sent.filter((s) => s.path === "/cli/command-result").length).toBe(ids.length);
    // Still pending, still remembered: not reported twice.
    await beat([ids[ids.length - 1], ids[1]]);
    expect([reported(ids[ids.length - 1]), reported(ids[1])]).toEqual([1, 1]);
    // The first one was dropped to keep the memory bounded, so it is answered again rather than held for ever.
    await beat([ids[0]]);
    expect(reported(ids[0])).toBe(2);
  });
});

describe("a lane whose site is not what `.cloud` to `.site` gives", () => {
  test("its commands run with the stored site on the config, so the executor answers there and no derived host is reached", async () => {
    const ACME = { url: "https://acme.cloudfront.net", site: "https://api.acme.example", token: "tok-acme" };
    writeServerStore({
      servers: { acme: { url: ACME.url, auth_token: ACME.token, token_origin: ACME.url, site_url: ACME.site, token_site: ACME.site, user_id: "u-acme" } },
      rules: [{ path_prefix: "/a", server: "acme" }],
    }, dir);
    createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir });
    const routed = routedSync()!;
    routed.ledger.pin("sess-acme", "conv-acme", "acme");
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    commandsFor[ACME.site] = [cmd("a-1", "send_keys", { conversation_id: "conv-acme" })];
    const executed: Array<{ cmds: LaneCommand[]; config: Config }> = [];
    stop = startServerLanes({
      routed, machine: async () => ({ device_id: "dev-1", boot_id: "boot-1" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token, site_url: "https://stray.example" } as Config),
      execute: async (cmds, config) => { executed.push({ cmds, config }); }, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => logs.push(l),
    });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(executed.map((e) => e.cmds.map((c) => c.id))).toEqual([["a-1"]]);
    // The site is the lane's own, whatever the default's config carries.
    expect(executed[0].config).toMatchObject({ convex_url: ACME.url, auth_token: ACME.token, site_url: ACME.site });
    expect(sent.filter((s) => s.path === "/cli/command-result")).toEqual([]);
    expect(sent.every((s) => s.origin === ACME.site || s.origin === ME.url)).toBe(true);
    expect(logs.join("\n")).not.toContain("refused");
  });
});

describe("a lane's config and what it may run", () => {
  test("status is the default's: its counts are the machine's, so a lane is refused it", () => {
    const routed = boot();
    expect(commandRefusal(deps(routed), "work", cmd("s1", "status"))).toContain("whole machine");
    expect(commandRefusal(deps(routed), "default", cmd("s2", "status"))).toBeNull();
  });

  test("a lane's command config carries the lane's own web address, or none, never the default's", async () => {
    writeServerStore({
      servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, site_url: WORK.url, token_site: WORK.url, user_id: WORK.user, web_url: "https://web.work.example" }, lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url, site_url: LAB.url, token_site: LAB.url, user_id: LAB.user } },
      rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }],
    }, dir);
    createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir });
    const routed = routedSync()!;
    routed.ledger.pin("sess-w", CONV_W, "work");
    routed.ledger.pin("sess-l", CONV_L, "lab");
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    commandsFor[WORK.url] = [cmd("w1", "send_keys", { conversation_id: CONV_W })];
    commandsFor[LAB.url] = [cmd("l1", "send_keys", { conversation_id: CONV_L })];
    const executed: Array<{ config: Config }> = [];
    stop = startServerLanes({
      routed, machine: async () => ({ version: "9", device_id: "dev-1", boot_id: "boot-1" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token, user_id: ME.user, web_url: "https://web.me.example" } as Config),
      execute: async (_c, config) => { executed.push({ config }); }, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => logs.push(l),
    });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    const of = (url: string) => executed.find((e) => e.config.convex_url === url)!.config;
    expect(of(WORK.url).web_url).toBe("https://web.work.example");
    expect("web_url" in of(LAB.url)).toBe(false);
  });
});

describe("everything this machine sends while two servers run", () => {
  test("no request to one server carries a token that belongs to another, whichever path made it", async () => {
    const routed = boot();
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    commandsFor[WORK.url] = [cmd("ok-w", "send_keys", { conversation_id: CONV_W }), cmd("bad-w", "kill_session", { conversation_id: CONV_L })];
    commandsFor[LAB.url] = [cmd("ok-l", "send_keys", { conversation_id: CONV_L })];
    const executed: Array<{ config: Config }> = [];
    const off = startServerLanes({
      routed, machine: async () => ({ version: "9", device_id: "dev-1", boot_id: "boot-1" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token, user_id: ME.user } as Config),
      execute: async (_c, config) => { executed.push({ config }); }, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => logs.push(l),
    });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    off();
    for (const e of executed) holdClaim(e.config, `lease-${e.config.convex_url}`, () => {});
    // The default's own refusal and the lanes' leases handed back.
    await admitCommands([cmd("bad-d", "kill_session", { conversation_id: CONV_W })], { convex_url: "https://me.convex.cloud", auth_token: ME.token } as Config, () => {});
    await releaseHeldLaneClaims();
    expect(sent.length).toBeGreaterThan(5);
    const tokenOf: Record<string, string> = { [WORK.url]: WORK.token, [LAB.url]: LAB.token };
    for (const s of sent) {
      const text = JSON.stringify(s.body);
      const own = tokenOf[s.origin] ?? (s.origin.startsWith("https://me.") ? ME.token : undefined);
      expect(own).toBeDefined();
      for (const token of [ME.token, WORK.token, LAB.token]) if (token !== own) expect(text).not.toContain(token);
    }
    // And a command the lane ran asks for its settings with the lane's own config.
    const laneConfig = executed.find((e) => e.config.convex_url === WORK.url)!.config;
    const live = { convex_url: ME.url, auth_token: ME.token } as Config;
    expect(commandConfig(laneConfig, live)).toBe(laneConfig);
    const batch = [cmd("again", "send_keys", { conversation_id: CONV_W })];
    expect(await admitCommands(batch, laneConfig, () => {})).toBe(batch);
  });
});

describe("command leases a lane took", () => {
  const laneCfg = async (routed: ReturnType<typeof boot>, server: "work" | "lab") => {
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    commandsFor[server === "work" ? WORK.url : LAB.url] = [cmd(`c-${server}`, "send_keys", { conversation_id: server === "work" ? CONV_W : CONV_L })];
    const executed: Array<{ config: Config }> = [];
    const off = startServerLanes({
      routed, machine: async () => ({ version: "9", device_id: "dev-1", boot_id: "boot-1", pending_syncs: 0 }),
      defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token, user_id: ME.user } as Config),
      execute: async (_c, config) => { executed.push({ config }); }, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => logs.push(l),
    });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    off();
    return executed[0].config;
  };

  test("a graceful stop hands each lease back to the server that granted it, with that server's token, and never to the default", async () => {
    const routed = boot();
    const work = await laneCfg(routed, "work");
    const lab = await laneCfg(routed, "lab");
    const defaultReleased: string[] = [];
    holdClaim(work, "lease-w", (id) => defaultReleased.push(id));
    holdClaim(lab, "lease-l", (id) => defaultReleased.push(id));
    holdClaim({ convex_url: ME.url }, "lease-m", (id) => defaultReleased.push(id));
    expect(defaultReleased).toEqual(["lease-m"]);
    sent.length = 0;
    await releaseHeldLaneClaims();
    const posts = sent.filter((s) => s.path === "/cli/command-claim").map((s) => [s.origin, s.body.command_id, s.body.api_token, s.body.release]);
    expect(posts.sort()).toEqual([[LAB.url, "lease-l", LAB.token, true], [WORK.url, "lease-w", WORK.token, true]]);
    expect(sent.some((s) => s.origin === ME.url)).toBe(false);
    sent.length = 0;
    await releaseHeldLaneClaims();
    expect(sent).toEqual([]);
  });

  test("a lease older than the server's own grace window is not worth a request", async () => {
    const routed = boot();
    const work = await laneCfg(routed, "work");
    const t0 = 1_000_000;
    holdLaneClaim(work, "stale", t0);
    holdLaneClaim(work, "fresh", t0 + CLAIM_LEASE_MS - 1);
    sent.length = 0;
    await releaseLaneClaims(routed, { deviceId: "dev-1", bootId: "boot-1" }, 500, t0 + CLAIM_LEASE_MS);
    expect(sent.filter((s) => s.path === "/cli/command-claim").map((s) => s.body.command_id)).toEqual(["fresh"]);
  });
});
