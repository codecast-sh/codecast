// The helpers the daemon calls to keep what it tells the default server to the
// default server's own work, and the boot decisions around them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MANAGED_PREFS_ENV, resetManagedPolicyCache } from "../config/managedPolicy.js";
import { SyncService } from "../syncService.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { createDaemonSync, credsFor, defaultBeat, defaultIds, defaultFolders, defaultOwns, defaultOwnsRun, owns, routedSync, uploadableLogs } from "./boot.js";
import { writeServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_M = "cccccccc-0000-4000-8000-000000000003";

let dir: string;
let prevEnv: Record<string, string | undefined>;
let logs: string[];

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "servers-boot-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  resetManagedPolicyCache();
  logs = [];
});

afterEach(() => {
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  resetManagedPolicyCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const withWork = () => writeServerStore({ servers: { work: { url: WORK.url, auth_token: WORK.token, user_id: WORK.user } }, rules: [{ path_prefix: "/w", server: "work" }] }, dir);
const boot = () => createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir });

describe("a machine with no extra server", () => {
  test("every helper hands back exactly what it was given", async () => {
    expect(boot()).toBeInstanceOf(SyncService);
    expect(routedSync()).toBeNull();
    const beat = { local_project_roots: ["/w/a", "/x"], git_plane: [{ root: "/w/a" }] };
    expect(defaultBeat(beat)).toBe(beat);
    const items = [{ root: "/w/a" }, { root: "/x" }];
    expect(defaultFolders(items)).toBe(items);
    const lines = [{ message: `session ${SESSION_W} in /w/a` }];
    expect(uploadableLogs(lines)).toBe(lines);
    expect(owns("work")).toBeUndefined();
    expect(defaultOwnsRun(SESSION_W, "/w/a")).toBe(true);
    expect(defaultOwns()).toBeUndefined();
    const fallback = { siteUrl: "https://me.site", apiToken: ME.token };
    expect(await credsFor("any-conversation", fallback)).toBe(fallback);
  });
});

describe("a machine with an extra server", () => {
  test("the default server's heartbeat lists only the folders and repositories it owns", () => {
    withWork();
    boot();
    const out = defaultBeat({ local_project_roots: ["/w/a", "/x", "/w"], git_plane: [{ root: "/w/a", branch: "m" }, { root: "/x", branch: "m" }], line_slots: [{ root: "/w/a", runs: 1 }, { root: "/x", runs: 2 }], version: "1" });
    expect(out.line_slots).toEqual([{ root: "/x", runs: 2 }]);
    expect(out.local_project_roots).toEqual(["/x"]);
    expect(out.git_plane).toEqual([{ root: "/x", branch: "m" }]);
    expect(out.version).toBe("1");
  });

  test("checkout reports and logs about another server's work are held back from the default", () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    expect(defaultFolders([{ root: "/w/a" }, { root: "/x" }])).toEqual([{ root: "/x" }]);
    const kept = uploadableLogs([
      { message: `started ${SESSION_W}` },
      { message: "opened /w/app/src/main.ts" },
      { message: `started ${SESSION_M}` },
      { message: "opened /x/app" },
      { message: "no ids at all" },
    ]).map((l) => l.message);
    expect(kept).toEqual([`started ${SESSION_M}`, "opened /x/app", "no ids at all"]);
  });

  test("the default server's heartbeat leaves out harness file changes under another server's folder and never names its sessions", () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    const out = defaultBeat({ harness_changes: [{ file: "/w/app/.claude/agents/a.md", kind: "agent" }, { file: "/x/app/.claude/agents/b.md", kind: "agent" }, { file: "~/.claude/skills/s/SKILL.md", kind: "skill" }] });
    expect(out.harness_changes.map((c) => c.file)).toEqual(["/x/app/.claude/agents/b.md", "~/.claude/skills/s/SKILL.md"]);
    expect(defaultIds([SESSION_W, SESSION_M, "unpinned"])).toEqual([SESSION_M, "unpinned"]);
    expect(defaultIds([SESSION_W, SESSION_M])).not.toContain(SESSION_W);
  });

  test("a conversation synced to an extra server is fetched with that server's site and token", async () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    const fallback = { siteUrl: "https://me.site", apiToken: ME.token };
    expect(await credsFor("conv-w", fallback)).toEqual({ siteUrl: WORK.url, apiToken: WORK.token });
    expect(await credsFor("conv-other", fallback)).toBe(fallback);
  });

  test("what the default and an extra server own is counted apart", () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    expect(owns("work")!("conv-w")).toBe(true);
    expect(defaultOwns()!("conv-w")).toBe(false);
    expect(defaultOwns()!("conv-unknown")).toBe(true);
  });

  test("a workflow run is the default server's only when neither its session nor its folder is another server's", () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    expect(defaultOwnsRun(SESSION_W, "/x")).toBe(false);
    expect(defaultOwnsRun(SESSION_M, "/w/app")).toBe(false);
    expect(defaultOwnsRun(SESSION_M, "/x")).toBe(true);
    expect(defaultOwnsRun(undefined, undefined)).toBe(true);
  });

  test("an organization policy that sets the server turns extra servers off and holds their folders", () => {
    withWork();
    const profile = path.join(dir, "managed.json");
    fs.writeFileSync(profile, JSON.stringify({ ServerURL: "https://convex.acme.test" }));
    process.env[MANAGED_PREFS_ENV] = profile;
    resetManagedPolicyCache();
    boot();
    expect(logs.join("\n")).toContain("policy sets the server");
    expect(routedSync()!.laneNames()).toEqual([]);
    expect(() => routedSync()!.serverForNewSession({ sessionId: SESSION_W, projectPath: "/w/app" })).toThrow(/cannot be applied/);
  });
});
