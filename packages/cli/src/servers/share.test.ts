// `cast server share`, the share field of servers.json, and the allowlists a shared category is rebuilt through
// (shareOut.ts). The lane heartbeat that carries them is driven in share.drive.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { runAdd, runLogin, runLs, runShare, runMode, type ServersCliDeps } from "./command.js";
import { DEFAULT_SHARE, SHARE_CATEGORIES, sharedCategories } from "./share.js";
import { shareCapabilities, shareModels, shareProfiles, shareResources, shareSettings } from "./shareOut.js";
import { readServerStore, serversPath, updateStoredServer, writeServerStore } from "./store.js";

let dir: string;
let out: string[];
let prevDir: string | undefined;

const deps = (): ServersCliDeps => ({
  configDir: () => dir,
  defaultServer: () => ({ url: "https://me.example", locked: false }),
  cwd: () => "/home/me",
  log: (l) => out.push(l),
  readStdin: () => "",
  login: () => ({ fetch: async () => ({ ok: true, status: 200, statusText: "x", json: async () => ({ auth_token: "bearer-work", user_id: "u-work" }) }), deviceId: () => "dev-1", browser: async () => ({ apiToken: "b", userId: "u" }) }),
});

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-share-"));
  pointCodecastDir(dir);
  out = [];
});

afterEach(() => {
  if (prevDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prevDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = () => readServerStore(dir, "https://me.example");
const raw = (share: unknown) => fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { work: { url: "https://work.convex.cloud", share } }, rules: [] }));

describe("the share field", () => {
  test("absent is resources, an empty list is nothing, a list is kept as written with names this build does not know", () => {
    expect([...sharedCategories(undefined)]).toEqual(["resources"]);
    expect(DEFAULT_SHARE).toEqual(["resources"]);
    expect([...sharedCategories([])]).toEqual([]);
    expect([...sharedCategories(["profiles", "future-thing", "models"])].sort()).toEqual(["models", "profiles"]);
    raw(["profiles", "future-thing"]);
    expect(read().problems).toEqual([]);
    expect(read().servers.work.share).toEqual(["profiles", "future-thing"]);
  });

  test("a share that is not a list of text makes the file unreadable, like every other field", () => {
    for (const bad of ["profiles", { profiles: true }, [1], ["profiles", null], 7, null]) {
      raw(bad);
      const r = read();
      expect(r.unreadable, JSON.stringify(bad)).toBe(true);
      expect(r.problems.join(" ")).toContain("share is not a list of text");
    }
  });

  test("the daemon's writer drops share (and mode), so a server cannot widen what it is shared", () => {
    writeServerStore({ servers: { work: { url: "https://work.convex.cloud", share: ["resources"], mode: "sync-only" } }, rules: [] }, dir, "https://me.example");
    expect(updateStoredServer("work", { team_id: "t1", share: ["profiles", "models", "capabilities", "settings", "resources"], mode: "full" } as never, dir, "https://me.example")).toBe(true);
    expect(read().servers.work).toEqual({ url: "https://work.convex.cloud", share: ["resources"], mode: "sync-only", team_id: "t1" });
  });

  test("no writer in the daemon's reach takes a share: the only writes are the cast server verbs", () => {
    const writers = ["lanes.ts", "boot.ts", "routedSync.ts", "mux.ts"].map((f) => fs.readFileSync(path.join(import.meta.dir, f), "utf-8"));
    for (const src of writers) expect(src).not.toMatch(/writeServerStore\(/);
    expect(fs.readFileSync(path.join(import.meta.dir, "lanes.ts"), "utf-8")).not.toMatch(/updateStoredServer\([^)]*share/);
  });
});

describe("cast server share", () => {
  const add = async () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    runAdd("lab", "https://lab.convex.cloud", {}, deps());
    await runLogin("work", "setup-1", deps());
    out = [];
  };

  test("sets the list exactly, in the order of the categories, replacing what was there, and keeps the rest of the entry", async () => {
    await add();
    const before = read().servers.work;
    runShare("work", ["resources", "profiles", "profiles"], deps());
    expect(read().servers.work).toEqual({ ...before, share: ["profiles", "resources"] });
    expect(out.join("\n")).toContain("Server work is shared profiles, resources");
    expect(out.join("\n")).toContain("not cleared");
    runShare("work", ["models"], deps());
    expect(read().servers.work.share).toEqual(["models"]);
    expect(read().servers.lab.share).toBeUndefined();
  });

  test("none shares nothing, all five can be named, and with no category it only shows the list", async () => {
    await add();
    runShare("work", ["none"], deps());
    expect(read().servers.work.share).toEqual([]);
    runShare("work", ["settings", "capabilities", "models", "profiles", "resources"], deps());
    expect(read().servers.work.share).toEqual([...SHARE_CATEGORIES]);
    const stamp = fs.readFileSync(serversPath(dir), "utf-8");
    out = [];
    runShare("work", [], deps());
    runShare("lab", [], deps());
    expect(out[0]).toContain("is shared profiles, models, capabilities, settings, resources");
    expect(out[1]).toContain("is shared resources (the default)");
    expect(fs.readFileSync(serversPath(dir), "utf-8")).toBe(stamp);
  });

  test("the default server, an unknown server, an unknown category and none beside another are refused, and nothing is written", async () => {
    await add();
    const before = fs.readFileSync(serversPath(dir), "utf-8");
    expect(() => runShare("default", ["profiles"], deps())).toThrow(/default server is shared everything/);
    expect(() => runShare("default", [], deps())).toThrow(/default server is shared everything/);
    expect(() => runShare("nope", ["profiles"], deps())).toThrow(/no server named nope/);
    expect(() => runShare("nope", [], deps())).toThrow(/no server named nope/);
    expect(() => runShare("work", ["profile"], deps())).toThrow(/unknown category profile: the categories are profiles, models, capabilities, settings, resources, or none/);
    expect(() => runShare("work", ["profiles", "everything", "Models"], deps())).toThrow(/unknown categories everything, Models/);
    expect(() => runShare("work", ["none", "profiles"], deps())).toThrow(/none shares nothing/);
    expect(fs.readFileSync(serversPath(dir), "utf-8")).toBe(before);
  });

  test("ls says what each extra server is shared, resources included when it is on by default, flags a name it does not know, and --json carries share", async () => {
    await add();
    runShare("work", ["profiles", "models"], deps());
    out = [];
    runLs({}, deps());
    expect(out.find((l) => l.startsWith("work "))).toBe("work  https://work.convex.cloud  signed in  full  shares profiles,models");
    expect(out.find((l) => l.startsWith("lab "))).toBe("lab  https://lab.convex.cloud  not signed in  full  shares resources");
    expect(out.find((l) => l.startsWith("default "))).not.toContain("shares");
    runShare("lab", ["none"], deps());
    out = [];
    runLs({}, deps());
    expect(out.find((l) => l.startsWith("lab "))).toContain("shares nothing");
    out = [];
    runLs({ json: true }, deps());
    expect(JSON.parse(out[0]).servers.map((s: { name: string; share?: string[] }) => [s.name, s.share])).toEqual([["default", undefined], ["lab", []], ["work", ["profiles", "models"]]]);
    raw(["profiles", "future-thing"]);
    out = [];
    runLs({}, deps());
    expect(out.find((l) => l.startsWith("work "))).toContain("shares profiles,future-thing (future-thing unknown here, never sent)");
  });

  test("share and mode are written by their own verbs and neither touches the other", async () => {
    await add();
    runMode("work", "sync-only", deps());
    runShare("work", ["profiles"], deps());
    expect(read().servers.work).toMatchObject({ mode: "sync-only", share: ["profiles"] });
    runMode("work", "full", deps());
    expect(read().servers.work).toMatchObject({ mode: "full", share: ["profiles"] });
  });
});

// Sensitive-looking values are built at run time, so no literal in this file looks like a credential.
const SECRET = ["sk", "live", "0123"].join("_");
const HOME_DIR = ["", "home", "me", ".claude-go"].join("/");
const URLISH = ["https:", "", "api.example", "v1"].join("/");

describe("the allowlists", () => {
  test("models: ids per client only, no path, address or other key", () => {
    const out = shareModels({ hash: "old", collected_at: 5, secret_path: HOME_DIR, clients: { opencode: ["openai/gpt-x", "a/b", URLISH, `${HOME_DIR}/m`, "../up", "openai/gpt-x", 7], "../bad": ["x/y"], pi: [], agy: ["gem-3"] } });
    expect(out).toEqual({ hash: expect.any(String), collected_at: 5, clients: { opencode: ["openai/gpt-x", "a/b"], agy: ["gem-3"] } });
    expect(JSON.stringify(out)).not.toContain(HOME_DIR);
    expect(shareModels({ clients: {} })).toBeUndefined();
    expect(shareModels(null)).toBeUndefined();
  });

  test("profiles: id, models' id and label, can_launch and live_profile only", () => {
    const report = {
      hash: "h", collected_at: 9, can_launch: true, live_profile: true, config_dir: HOME_DIR, api_key: SECRET,
      profiles: [{ id: "claude-go", dir: HOME_DIR, email: "me@example.com", account_id: "acct-1", base_url: URLISH, models: [{ id: "glm-5", name: "GLM 5", aliases: ["opus"], key: SECRET, path: HOME_DIR }, { id: URLISH }] }, { id: "../../etc", models: [] }, { id: "Upper", models: [] }],
    };
    const out = shareProfiles("claude", report)!;
    expect(out).toEqual({ hash: expect.any(String), collected_at: 9, can_launch: true, live_profile: true, profiles: [{ id: "claude-go", models: [{ id: "glm-5", name: "GLM 5" }] }] });
    const text = JSON.stringify(out);
    for (const leak of [HOME_DIR, SECRET, "me@example.com", "acct-1", URLISH]) expect(text).not.toContain(leak);
    // A report that holds no profile list is not a report, an empty one is (it clears what the server holds).
    expect(shareProfiles("codex", { hash: "x" })).toBeUndefined();
    expect(shareProfiles("opencode", { collected_at: 1, profiles: [] })?.profiles).toEqual([]);
    expect(shareProfiles("codex", { collected_at: 1, profiles: [{ id: "work", home: HOME_DIR, models: [{ id: "gpt-6" }] }] })?.profiles).toEqual([{ id: "work", models: [{ id: "gpt-6" }] }]);
    // The hash follows what is sent, not what the collector held.
    expect(shareProfiles("claude", { ...report, config_dir: "/other" })!.hash).toBe(out.hash);
  });

  test("capabilities: user-scope items by kind, name, slug, description, scope, enabled, installed and client, never source, meta, body or marketplaces", () => {
    const item = (over: object) => ({ kind: "skill", name: "review", slug: "builtin/review", description: "Reviews a diff", scope: "user", enabled: true, source: `${HOME_DIR}/skills/review/SKILL.md`, body: "# secret body", meta: { command: SECRET, marketplace: URLISH }, client: "claude", ...over });
    const out = shareCapabilities({ hash: "h", collected_at: 3, items: [item({}), item({ name: "proj", scope: "project" }), item({ name: "loc", scope: "local" }), item({ name: `${HOME_DIR}/x` }), item({ name: "plug@market", kind: "plugin", installed: true, enabled: false, slug: undefined, description: undefined })], marketplaces: [{ name: "m", repo: URLISH, scope: "user" }] })!;
    expect(out.items).toEqual([
      { kind: "skill", name: "review", slug: "builtin/review", description: "Reviews a diff", scope: "user", enabled: true, client: "claude" },
      { kind: "plugin", name: "plug@market", scope: "user", enabled: false, installed: true, client: "claude" },
    ]);
    expect(out.marketplaces).toEqual([]);
    expect(out.collected_at).toBe(3);
    const text = JSON.stringify(out);
    for (const leak of [HOME_DIR, SECRET, URLISH, "secret body"]) expect(text).not.toContain(leak);
    expect(shareCapabilities({})).toBeUndefined();
  });

  test("settings: hooks_enabled and subagents_per_machine only", () => {
    expect(shareSettings({ hooks_enabled: false, subagents_per_machine: 4, snippets: { a: true }, stable_mode: "solo", stable_global: true, codex_reset_credit_auto: true, auto_update: true, session_trailer: true })).toEqual({ hooks_enabled: false, subagents_per_machine: 4 });
    expect(shareSettings({ snippets: {} })).toBeUndefined();
    expect(shareSettings("x")).toBeUndefined();
  });

  test("resources: the report whole, with the folder a process's data lives in left empty", () => {
    const snap = { version: 1 as const, deviceId: "d", platform: "linux", sample: { at: 1 } as never, processes: [{ pid: 1, ppid: 0, name: "n", kind: "agent" as const, cpu: 1, rss: 2, localData: { bytes: 9, files: 2, root: HOME_DIR } }, { pid: 2, ppid: 0, name: "m", kind: "tool" as const, cpu: 1, rss: 2 }], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] };
    const out = shareResources(snap);
    expect(out.processes[0].localData).toEqual({ bytes: 9, files: 2, root: "" });
    expect(out.processes[1]).toEqual(snap.processes[1]);
    expect(JSON.stringify(out)).not.toContain(HOME_DIR);
    const bare = { ...snap, processes: [snap.processes[1]] };
    expect(shareResources(bare)).toBe(bare);
  });
});
