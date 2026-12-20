// What an extra server is shared, driven through the real lane: the daemon's own boot function, the router, the lane's
// heartbeat and its command admission. Only fetch (the HTTP layer) and the subscription socket are faked, and the
// collectors' state is a fixture that holds sensitive-looking extras in every category, which must never leave.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Config } from "../config/types.js";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { startServerLanes, type LaneCommand, type LanesHandle } from "./lanes.js";
import { PROFILE_WAIT_MS, type ShareSources } from "./shareOut.js";
import { writeServerStore, type ServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const CONV_W = "conv-work-1";

const SECRET = ["sk", "live", "0123"].join("_");
const HOME_DIR = ["", "home", "me", ".claude-go"].join("/");
const URLISH = ["https:", "", "api.example", "v1"].join("/");
const LEAKS = [SECRET, HOME_DIR, URLISH, "me@example.com", "acct-77", "secret body", "snippet-flag"];

let dir: string;
let realFetch: typeof fetch;
let sent: Array<{ origin: string; path: string; body: any }>;
let commandsFor: Record<string, LaneCommand[]>;
let heartbeatStatus: Record<string, number>;
let logs: string[];
let prevEnv: Record<string, string | undefined>;
let stop: LanesHandle | undefined;
let executed: LaneCommand[];

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-drive-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  sent = [];
  logs = [];
  commandsFor = {};
  heartbeatStatus = {};
  executed = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    sent.push({ origin: url.origin, path: url.pathname, body: structuredClone(body) });
    if (url.pathname === "/cli/heartbeat") return new Response(JSON.stringify({ commands: commandsFor[url.origin] ?? [], team_id: null }), { status: heartbeatStatus[url.origin] ?? 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ status: "success", value: null, logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  stop?.();
  stop = undefined;
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const entry = (o: typeof WORK, share?: string[]) => ({ url: o.url, auth_token: o.token, token_origin: o.url, site_url: o.url, token_site: o.url, user_id: o.user, ...(share ? { share } : {}) });
const storeOf = (workShare?: string[], labShare?: string[]): ServerStore => ({ servers: { work: entry(WORK, workShare), lab: entry(LAB, labShare) }, rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }] });
const setShare = (workShare?: string[], labShare?: string[]) => writeServerStore(storeOf(workShare, labShare), dir);

/** What the collectors hold: every category carries fields that must not leave the machine. */
function fixture(): ShareSources & { state: { models: any; profiles: any; capabilities: any; settings: any; failProfiles?: boolean } } {
  const state = {
    models: { hash: "m1", collected_at: 11, secret: SECRET, clients: { opencode: ["openai/gpt-x", URLISH], pi: ["a/b"] } },
    profiles: {
      claude: { hash: "c1", collected_at: 12, can_launch: true, live_profile: true, config_dir: HOME_DIR, profiles: [{ id: "claude-go", dir: HOME_DIR, email: "me@example.com", models: [{ id: "glm-5", name: "GLM 5", aliases: ["opus"], api_key: SECRET }] }] },
      codex: { hash: "x1", collected_at: 13, can_launch: true, profiles: [{ id: "codex-work", account_id: "acct-77", home: HOME_DIR, models: [{ id: "gpt-6" }] }] },
      opencode: { hash: "o1", collected_at: 14, profiles: [{ id: "oc-one", models: [{ id: "openai/gpt-x" }] }] },
    },
    capabilities: { hash: "k1", collected_at: 15, items: [{ kind: "skill", name: "review", scope: "user", enabled: true, source: `${HOME_DIR}/SKILL.md`, body: "secret body", meta: { token: SECRET } }, { kind: "skill", name: "proj", scope: "project", enabled: true, source: "/w/x" }], marketplaces: [{ name: "m", repo: URLISH }] },
    settings: { hooks_enabled: true, subagents_per_machine: 3, snippets: { "snippet-flag": true }, stable_mode: "solo", auto_update: true, session_trailer: true, codex_reset_credit_auto: true } as any,
    failProfiles: false,
  };
  return {
    state,
    models: () => state.models,
    profiles: async () => { if (state.failProfiles) throw new Error("scan failed"); return state.profiles; },
    capabilities: () => state.capabilities,
    settings: () => state.settings,
  };
}

function boot(share: ServerStore) {
  writeServerStore(share, dir);
  createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir, reloadCheckMs: 0 });
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", CONV_W, "work");
  return routed;
}

function start(routed: ReturnType<typeof boot>, share: ShareSources, now?: () => number) {
  (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
  stop = startServerLanes({
    routed, share, now,
    machine: async () => ({ version: "9.9.9", device_id: "dev-1", boot_id: "boot-1" }),
    defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token, user_id: ME.user } as Config),
    execute: async (cmds) => { executed.push(...cmds); },
    rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => logs.push(l),
  });
  return stop;
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); };
const beats = (origin: string) => sent.filter((s) => s.origin === origin && s.path === "/cli/heartbeat").map((s) => s.body);
/** One more heartbeat of a lane, and the body it sent. */
async function beatAgain(origin: string, name: string): Promise<any> {
  const before = beats(origin).length;
  await stop!.beatNow(name);
  return beats(origin).slice(before)[0];
}
const SHARED_FIELDS = ["model_inventory", "claude_profiles", "codex_profiles", "opencode_profiles", "capability_state", "settings"];
const present = (body: any) => SHARED_FIELDS.filter((f) => f in body);

const EXPECT = {
  models: { model_inventory: { hash: expect.any(String), collected_at: 11, clients: { opencode: ["openai/gpt-x"], pi: ["a/b"] } } },
  profiles: {
    claude_profiles: { hash: expect.any(String), collected_at: 12, can_launch: true, live_profile: true, profiles: [{ id: "claude-go", models: [{ id: "glm-5", name: "GLM 5" }] }] },
    codex_profiles: { hash: expect.any(String), collected_at: 13, can_launch: true, profiles: [{ id: "codex-work", models: [{ id: "gpt-6" }] }] },
    opencode_profiles: { hash: expect.any(String), collected_at: 14, profiles: [{ id: "oc-one", models: [{ id: "openai/gpt-x" }] }] },
  },
  capabilities: { capability_state: { hash: expect.any(String), collected_at: 15, items: [{ kind: "skill", name: "review", scope: "user", enabled: true }], marketplaces: [] } },
  settings: { settings: { hooks_enabled: true, subagents_per_machine: 3 } },
} as const;

describe("what the lane's heartbeat carries of each category", () => {
  test("a server with no share field gets the machine's identity and none of the four heartbeat categories", async () => {
    start(boot(storeOf()), fixture());
    await settle();
    const [first] = beats(WORK.url);
    expect(first).toMatchObject({ api_token: WORK.token, device_id: "dev-1", version: "9.9.9" });
    expect(present(first)).toEqual([]);
    expect(present(beats(LAB.url)[0])).toEqual([]);
  });

  for (const category of ["models", "profiles", "capabilities", "settings"] as const) {
    test(`${category}: shared alone it rides the beat with exactly its allowlisted fields, and no other category does`, async () => {
      start(boot(storeOf([category])), fixture());
      await settle();
      const [first] = beats(WORK.url);
      const fields = Object.fromEntries(Object.entries(first).filter(([k]) => SHARED_FIELDS.includes(k)));
      expect(fields).toEqual(EXPECT[category]);
      expect(present(first)).toEqual(Object.keys(EXPECT[category]));
      for (const leak of LEAKS) expect(JSON.stringify(first), leak).not.toContain(leak);
      // The other server, shared nothing of this kind, hears none of it.
      expect(present(beats(LAB.url)[0])).toEqual([]);
    });

    test(`${category}: not shared, it is absent from every beat even when the others are shared`, async () => {
      const others = (["models", "profiles", "capabilities", "settings", "resources"] as const).filter((c) => c !== category);
      start(boot(storeOf(others)), fixture());
      await settle();
      const [first] = beats(WORK.url);
      for (const name of Object.keys(EXPECT[category])) expect(name in first, name).toBe(false);
      for (const other of others.filter((c) => c !== "resources")) for (const name of Object.keys(EXPECT[other])) expect(name in first, name).toBe(true);
    });
  }

  test("resources is not a heartbeat field: it stays on the resource report, and a name this build does not know sends nothing", async () => {
    start(boot(storeOf(["resources", "future-thing"])), fixture());
    await settle();
    expect(present(beats(WORK.url)[0])).toEqual([]);
    expect(JSON.stringify(beats(WORK.url)[0])).not.toContain("future-thing");
  });

  test("all four shared: every field is there, each rebuilt from its allowlist, and nothing sensitive appears anywhere in the beat", async () => {
    start(boot(storeOf(["profiles", "models", "capabilities", "settings", "resources"])), fixture());
    await settle();
    const [first] = beats(WORK.url);
    expect(present(first)).toEqual(SHARED_FIELDS);
    const text = JSON.stringify(first);
    for (const leak of LEAKS) expect(text, leak).not.toContain(leak);
  });
});

describe("removing a category, and what a beat repeats", () => {
  test("a category removed from the stored list is absent from the next beat, and added again is sent whole, with no restart", async () => {
    const sources = fixture();
    start(boot(storeOf(["profiles", "models", "capabilities", "settings"])), sources);
    await settle();
    expect(present(beats(WORK.url)[0])).toEqual(SHARED_FIELDS);
    // Nothing changed: nothing repeats.
    expect(present(await beatAgain(WORK.url, "work"))).toEqual([]);
    setShare(["models", "capabilities"]);
    sources.state.models = { ...sources.state.models, hash: "m2", clients: { opencode: ["openai/gpt-y"] } };
    const next = await beatAgain(WORK.url, "work");
    // Profiles were sent and are no longer shared: the server is told once that there are none, so its apps stop offering them.
    expect(present(next)).toEqual(["model_inventory", "claude_profiles", "codex_profiles", "opencode_profiles"]);
    for (const f of ["claude_profiles", "codex_profiles", "opencode_profiles"]) expect(next[f]).toEqual({ hash: expect.any(String), collected_at: expect.any(Number), profiles: [], can_launch: false });
    expect(next.model_inventory.clients).toEqual({ opencode: ["openai/gpt-y"] });
    sources.state.settings = { ...sources.state.settings, subagents_per_machine: 9 };
    sources.state.profiles.claude = { ...sources.state.profiles.claude, profiles: [{ id: "other", models: [] }] };
    expect(present(await beatAgain(WORK.url, "work"))).toEqual([]);
    setShare([]);
    expect(present(await beatAgain(WORK.url, "work"))).toEqual([]);
    setShare(["profiles", "settings"]);
    const back = await beatAgain(WORK.url, "work");
    expect(present(back)).toEqual(["claude_profiles", "codex_profiles", "opencode_profiles", "settings"]);
    expect(back.settings).toEqual({ hooks_enabled: true, subagents_per_machine: 9 });
    expect(back.claude_profiles.profiles).toEqual([{ id: "other", models: [] }]);
    expect(beats(WORK.url).length).toBe(6);
  });

  test("a changed report rides again, an unchanged one does not, and a beat the server did not take is sent again", async () => {
    const sources = fixture();
    start(boot(storeOf(["capabilities"])), sources);
    await settle();
    expect(present(beats(WORK.url)[0])).toEqual(["capability_state"]);
    sources.state.capabilities = { ...sources.state.capabilities, items: [...sources.state.capabilities.items, { kind: "skill", name: "ship", scope: "user", enabled: false }] };
    heartbeatStatus[WORK.url] = 500;
    expect(present(await beatAgain(WORK.url, "work"))).toEqual(["capability_state"]);
    heartbeatStatus[WORK.url] = 200;
    const retried = await beatAgain(WORK.url, "work");
    expect(retried.capability_state.items.map((i: any) => i.name)).toEqual(["review", "ship"]);
    expect(present(await beatAgain(WORK.url, "work"))).toEqual([]);
  });

  test("a collector that fails leaves its category out of that beat, and the beat, the other categories and the next beat go on", async () => {
    const sources = fixture();
    sources.state.failProfiles = true;
    start(boot(storeOf(["profiles", "models"])), sources);
    await settle();
    const [first] = beats(WORK.url);
    expect(first.device_id).toBe("dev-1");
    expect(present(first)).toEqual(["model_inventory"]);
    sources.state.failProfiles = false;
    expect(present(await beatAgain(WORK.url, "work"))).toEqual(["claude_profiles", "codex_profiles", "opencode_profiles"]);
  });

  test("each lane keeps its own record: sharing one server a category sends nothing to the other, and sharing both sends each its own copy", async () => {
    start(boot(storeOf(["models"], ["models"])), fixture());
    await settle();
    expect(present(beats(WORK.url)[0])).toEqual(["model_inventory"]);
    expect(present(beats(LAB.url)[0])).toEqual(["model_inventory"]);
    setShare(["models"], []);
    expect(present(await beatAgain(LAB.url, "lab"))).toEqual([]);
    expect(present(await beatAgain(WORK.url, "work"))).toEqual([]);
    expect(sent.every((s) => s.origin !== ME.url)).toBe(true);
  });

  test("a sync-only server is still shared what its list names: sharing is about what it sees", async () => {
    const store = storeOf(["models"]);
    store.servers.work.mode = "sync-only";
    start(boot(store), fixture());
    await settle();
    expect(present(beats(WORK.url)[0])).toEqual(["model_inventory"]);
  });
});

const cmd = (id: string, command: string, args: object): LaneCommand => ({ id, command, args: JSON.stringify(args) });
const own = { conversation_id: CONV_W, session_id: "sess-w", project_path: "/w/app" };
const ofKind: Record<string, (args: object) => LaneCommand> = {
  start_session: (a) => cmd("c-start", "start_session", { ...own, ...a }),
  resume_session: (a) => cmd("c-resume", "resume_session", { ...own, ...a }),
  fork_session: (a) => cmd("c-fork", "fork_session", { ...own, parent_session_id: "sess-w", ...a }),
};
const results = () => sent.filter((s) => s.origin === WORK.url && s.path === "/cli/command-result").map((s) => s.body);

async function deliver(command: LaneCommand, share?: string[], sources = fixture()): Promise<void> {
  const routed = boot(storeOf(share));
  commandsFor[WORK.url] = [command];
  start(routed, sources);
  await settle();
}

describe("a command that names a profile", () => {
  const AGENTS = [["claude_profile", "claude-go"], ["codex_profile", "codex-work"], ["opencode_profile", "oc-one"]] as const;

  for (const command of Object.keys(ofKind)) {
    for (const [arg, id] of AGENTS) {
      test(`${command} naming ${arg} ${id}: refused when profiles are not shared, answered at the server with the reason, and never run`, async () => {
        await deliver(ofKind[command]({ [arg]: id }), ["models", "resources"]);
        expect(executed).toEqual([]);
        expect(results()).toHaveLength(1);
        expect(results()[0]).toMatchObject({ api_token: WORK.token, command_id: ofKind[command]({}).id });
        expect(results()[0].error).toContain(`${command} is not run`);
        expect(results()[0].error).toContain("profiles are not shared with server work");
        expect(results()[0].error).toContain("cast server share work profiles");
        expect(logs.join("\n")).toContain("refused");
      });

      test(`${command} naming ${arg} ${id}: runs when profiles are shared and it is among them`, async () => {
        await deliver(ofKind[command]({ [arg]: id }), ["profiles"]);
        expect(executed.map((c) => c.id)).toEqual([ofKind[command]({}).id]);
        expect(results()).toEqual([]);
      });

      test(`${command} naming ${arg} that was not shared: refused though profiles are shared`, async () => {
        await deliver(ofKind[command]({ [arg]: "private-one" }), ["profiles"]);
        expect(executed).toEqual([]);
        expect(results()[0].error).toContain("not among the");
        expect(results()[0].error).toContain("profiles this machine shares with server work");
      });
    }
  }

  test("a profile id of another agent is not the profile of this one: claude-go is no codex profile", async () => {
    await deliver(ofKind.start_session({ codex_profile: "claude-go" }), ["profiles"]);
    expect(executed).toEqual([]);
    expect(results()[0].error).toContain("codex profiles");
  });

  test("a profile the collector found but the allowlist rejects is not in the shared inventory", async () => {
    const sources = fixture();
    sources.state.profiles.claude = { ...sources.state.profiles.claude, profiles: [{ id: "Bad/Id", models: [] }, { id: "claude-go", models: [] }] };
    await deliver(ofKind.start_session({ claude_profile: "Bad/Id" }), ["profiles"], sources);
    expect(executed).toEqual([]);
  });

  test("a command that names no profile runs on the machine's own login, shared or not, and so does one that says it has none", async () => {
    for (const [i, args] of [{}, { claude_profile: null, codex_profile: null, opencode_profile: null }, { model: "opus" }].entries()) {
      for (const share of [undefined, [], ["profiles"]]) {
        executed = [];
        sent = [];
        stop?.();
        await deliver({ ...ofKind.start_session(args), id: `none-${i}` }, share);
        expect(executed.map((c) => c.id), JSON.stringify([args, share])).toEqual([`none-${i}`]);
        expect(results()).toEqual([]);
      }
    }
  });

  test("only a start, a resume and a fork are read for a profile: another command's arguments are not", async () => {
    await deliver(cmd("c-keys", "send_keys", { conversation_id: CONV_W, claude_profile: "claude-go" }), []);
    expect(executed.map((c) => c.id)).toEqual(["c-keys"]);
  });

  test("the share list is read as it is when the command arrives: shared, then removed, then refused with no restart", async () => {
    const routed = boot(storeOf(["profiles"]));
    start(routed, fixture());
    await settle();
    commandsFor[WORK.url] = [{ ...ofKind.start_session({ claude_profile: "claude-go" }), id: "first" }];
    await stop!.beatNow("work");
    setShare([]);
    commandsFor[WORK.url] = [{ ...ofKind.start_session({ claude_profile: "claude-go" }), id: "second" }];
    await stop!.beatNow("work");
    expect(executed.map((c) => c.id)).toEqual(["first"]);
    expect(results().map((r) => r.command_id)).toEqual(["second"]);
  });
});

describe("a command that names a saved Claude account", () => {
  const NAMED = [["start_session", { cc_account: "work" }], ["resume_session", { cc_account: "work" }], ["fork_session", { cc_account: "work" }]] as const;
  const make = (command: string, args: object): LaneCommand => ofKind[command](args);

  for (const [command, args] of NAMED) {
    for (const share of [[], ["profiles"], ["profiles", "models", "capabilities", "settings", "resources"]]) {
      test(`${command} naming ${Object.keys(args)[0]}: refused whatever is shared (${share.join(",") || "nothing"}), answered with one reason, never run`, async () => {
        await deliver(make(command, args), share);
        expect(executed).toEqual([]);
        expect(results()).toHaveLength(1);
        expect(results()[0].error).toBe(`${command} is not run: it names a saved account of this machine, and saved accounts are not shared with server work`);
      });
    }
  }

  test("the reason is the same for an account that exists and one that does not, so a refusal tells nothing about the machine's accounts", async () => {
    const errors: string[] = [];
    for (const name of ["acct-alpha", "acct-beta", "acct-missing"]) {
      sent = [];
      stop?.();
      await deliver(ofKind.start_session({ cc_account: name }), ["profiles"]);
      expect(results()[0].error).not.toContain(name);
      errors.push(results()[0].error);
    }
    expect(new Set(errors).size).toBe(1);
  });

  test("a command that carries no account, or says it has none, runs", async () => {
    for (const [i, args] of [{}, { cc_account: null }, { cc_account: "" }, { cc_account_auto: true }].entries()) {
      executed = [];
      sent = [];
      stop?.();
      await deliver({ ...ofKind.start_session(args), id: `acct-none-${i}` }, []);
      expect(executed.map((c) => c.id), JSON.stringify(args)).toEqual([`acct-none-${i}`]);
      expect(results()).toEqual([]);
    }
  });

  test("the other commands that name an account are no lane command: only the default server runs them, so nothing here is read for them", async () => {
    for (const [command, args] of [["switch_account", { profile: "work" }], ["switch_account", { save_as: "work" }], ["start_login", { profile: "work" }]] as const) {
      sent = [];
      stop?.();
      await deliver(cmd(`c-${command}`, command, args), ["profiles"]);
      expect(executed).toEqual([]);
      expect(results()[0].error).toContain("acts on the whole machine, which only the default server runs");
    }
    sent = [];
    stop?.();
    await deliver(cmd("c-keys", "send_keys", { conversation_id: CONV_W, profile: "work", cc_account: "work" }), []);
    expect(executed.map((c) => c.id)).toEqual(["c-keys"]);
  });
});

describe("a profile inventory the machine has not collected yet", () => {
  test("a command waits: it is neither run nor refused, and runs once the inventory is there, by the next beat", async () => {
    const sources = fixture();
    const held = sources.state.profiles;
    sources.state.profiles = {};
    const routed = boot(storeOf(["profiles"]));
    commandsFor[WORK.url] = [ofKind.start_session({ codex_profile: "codex-work" })];
    start(routed, sources);
    await settle();
    expect(executed).toEqual([]);
    expect(results()).toEqual([]);
    expect(logs.filter((l) => l.includes("waits"))).toHaveLength(1);
    sources.state.profiles = held;
    await stop!.beatNow("work");
    expect(executed.map((c) => c.id)).toEqual(["c-start"]);
    expect(results()).toEqual([]);
  });

  test("a command held past the wait is refused with the unreadable inventory named, not held for ever", async () => {
    const sources = fixture();
    sources.state.profiles = {};
    const routed = boot(storeOf(["profiles"]));
    commandsFor[WORK.url] = [ofKind.start_session({ codex_profile: "codex-work" })];
    let clock = 1_000;
    start(routed, sources, () => clock);
    await settle();
    expect(executed).toEqual([]);
    expect(results()).toEqual([]);
    clock += PROFILE_WAIT_MS - 1;
    await stop!.beatNow("work");
    expect(results()).toEqual([]);
    clock += 1;
    await stop!.beatNow("work");
    expect(executed).toEqual([]);
    expect(results()).toHaveLength(1);
    expect(results()[0].error).toContain("the codex profiles of this machine could not be read");
    expect(results()[0].error).toContain("server work");
    // Answered once: a further beat does not answer it again.
    await stop!.beatNow("work");
    expect(results()).toHaveLength(1);
  });

  test("an inventory that was collected and holds nothing is an answer: the profile is refused", async () => {
    const sources = fixture();
    sources.state.profiles = { codex: { collected_at: 1, profiles: [] } };
    await deliver(ofKind.start_session({ codex_profile: "codex-work" }), ["profiles"], sources);
    expect(executed).toEqual([]);
    expect(results()[0].error).toContain("not among the codex profiles");
  });
});
