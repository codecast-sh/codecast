// The helpers the daemon calls to keep what it tells the default server to the
// default server's own work, and the boot decisions around them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MANAGED_PREFS_ENV, resetManagedPolicyCache } from "../config/managedPolicy.js";
import { SyncService } from "../syncService.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { KnownValueStore, redactKnownValues, startKnownValueRedaction, stopKnownValueRedaction } from "../knownValueRedaction.js";
import { storedFromBearer } from "../bearerToken.js";
import { scrubAgentEnv } from "../agentEnv.js";
import { workerEnv } from "../workers/invocation.js";
import { createDaemonSync, credsFor, logBelongsToDefault, defaultBeat, defaultIds, defaultFolders, defaultOwns, defaultOwnsRun, owns, routedSync, uploadableLogs } from "./boot.js";
import { writeServerStore } from "./store.js";

// Fake tokens, assembled at run time so no credential-shaped literal sits in the source (secret scanners flag one).
const WORK_TOKEN = ["work", "secret", "0123456789"].join("-");
const LAB_TOKEN = ["lab", "secret", "9876543210"].join("-");
const bearer = (token: string): string => ["Bear", "er"].join("") + " " + token;

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.convex.cloud", token: "tok-work", user: "u-work" };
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

const withWork = () => writeServerStore({ servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, user_id: WORK.user } }, rules: [{ path_prefix: "/w", server: "work" }] }, dir);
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
    expect(await credsFor("conv-w", fallback)).toEqual({ siteUrl: "https://work.convex.site", apiToken: WORK.token });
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

describe("a log line's metadata", () => {
  test("the session it names and the text it holds are read as the message is, so a stack or a path never carries another server's work out", () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    expect(logBelongsToDefault("sync failed", { session_id: SESSION_W, stack: "Error: x" })).toBe(false);
    expect(logBelongsToDefault("sync failed", { stack: `Error: x\n  at ${SESSION_W}` })).toBe(false);
    expect(logBelongsToDefault("sync failed", { nested: { file: "/w/app/src/index.ts" } })).toBe(false);
    expect(logBelongsToDefault("sync failed", { session_id: SESSION_M, stack: "Error: x\n  at /x/app/a.ts" })).toBe(true);
    expect(logBelongsToDefault("sync failed", undefined)).toBe(true);
    const kept = uploadableLogs([
      { message: "plain", metadata: { session_id: SESSION_W } },
      { message: "plain", metadata: { session_id: SESSION_M } },
      { message: "plain" },
    ]).map((l) => l.metadata?.session_id ?? null);
    expect(kept).toEqual([SESSION_M, null]);
  });
});

describe("a log line that names an id the way the daemon prints it", () => {
  const CONVEX_W = "k17abc2def9ghi3jkl4mno5pqr6stu7v";

  test("a shortened id, a Convex id and a tmux name of another server's session keep the line off the default", () => {
    withWork();
    boot();
    routedSync()!.ledger.pin(SESSION_W, CONVEX_W, "work");
    routedSync()!.ledger.pin(SESSION_M, "k17zzz0yyy1xxx2www3vvv4uuu5ttt6s", "default");
    expect(logBelongsToDefault(`updateSessionId failed for ${CONVEX_W.slice(0, 12)} <- ${SESSION_W.slice(0, 8)}: boom; queuing for retry`)).toBe(false);
    expect(logBelongsToDefault(`[DISCOVER] Timed out discovering session for conversation ${CONVEX_W.slice(0, 12)} in tmux cc-x (cwd /x)`)).toBe(false);
    expect(logBelongsToDefault(`[REMOTE] Started fresh session cc-${SESSION_W.slice(0, 8)} for conversation x`)).toBe(false);
    expect(logBelongsToDefault("sync failed", { id: CONVEX_W })).toBe(false);
    expect(logBelongsToDefault(`[REMOTE] ${SESSION_M.slice(0, 8)} and k17zzz0yyy1x are the default's own`)).toBe(true);
    expect(logBelongsToDefault("conversation synchronization heartbeat for 20260101")).toBe(true);
  });

  test("an id added to the ledger after the first line is seen at once", () => {
    withWork();
    boot();
    expect(logBelongsToDefault(`stopped ${SESSION_W.slice(0, 8)}`)).toBe(true);
    routedSync()!.ledger.pin(SESSION_W, undefined, "work");
    expect(logBelongsToDefault(`stopped ${SESSION_W.slice(0, 8)}`)).toBe(false);
  });
});

describe("the extra servers' tokens in a transcript", () => {
  test("the redaction that hides the default token hides each extra server's, in every form it is stored or sent", () => {
    const stored = storedFromBearer(WORK_TOKEN);
    writeServerStore({ servers: { work: { url: WORK.url, auth_token: stored, token_origin: WORK.url, user_id: WORK.user } }, rules: [{ path_prefix: "/w", server: "work" }] }, dir);
    boot();
    const store = new KnownValueStore({ home: dir, configDir: path.join(dir, "nothing"), env: () => ({}) });
    try {
      store.rebuild();
      expect(redactKnownValues(`token ${stored} sent`)).toBe("token [redacted:known:codecast] sent");
      expect(redactKnownValues(`Authorization: ${bearer(WORK_TOKEN)}`)).not.toContain(WORK_TOKEN);
    } finally {
      store.stop();
    }
  });
});

describe("the extra servers' tokens while servers.json has a problem", () => {
  const entry = (token: string) => ({ url: "https://x.example", auth_token: token });
  const tokens = () => routedSync()!.secrets();

  test("a store that cannot take effect (two rules for one folder) still has its tokens redacted", () => {
    const stored = storedFromBearer(WORK_TOKEN);
    fs.writeFileSync(path.join(dir, "servers.json"), JSON.stringify({ servers: { work: { ...entry(stored), url: WORK.url }, lab: { ...entry("enc:lab-token"), url: "https://lab.convex.cloud" } }, rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/w/", server: "lab" }] }));
    boot();
    expect(routedSync()!.laneNames()).toEqual([]);
    expect(tokens()).toEqual(expect.arrayContaining([stored, WORK_TOKEN, "enc:lab-token"]));
  });

  test("so does a file nobody can read as a whole, when its servers still parse", () => {
    fs.writeFileSync(path.join(dir, "servers.json"), JSON.stringify({ servers: { work: { ...entry("enc:work-token"), url: WORK.url } }, Rules: [{ path_prefix: "/w", server: "work" }] }));
    boot();
    expect(routedSync()!.heldAll()).toBe(true);
    expect(tokens()).toContain("enc:work-token");
  });

  test("a sign-in made while the daemon runs is redacted from the next line, not the next minute's rebuild", () => {
    const first = storedFromBearer(WORK_TOKEN);
    const second = storedFromBearer(LAB_TOKEN);
    writeServerStore({ servers: { work: { url: WORK.url, auth_token: first, token_origin: WORK.url } }, rules: [{ path_prefix: "/w", server: "work" }] }, dir);
    createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: (l) => logs.push(l), configDir: dir, reloadCheckMs: 0 });
    startKnownValueRedaction({ home: dir, configDir: path.join(dir, "nothing"), env: () => ({}) });
    try {
      expect(redactKnownValues(bearer(LAB_TOKEN))).toContain(LAB_TOKEN);
      writeServerStore({ servers: { work: { url: WORK.url, auth_token: first, token_origin: WORK.url }, lab: { url: "https://lab.convex.cloud", auth_token: second, token_origin: "https://lab.convex.cloud" } }, rules: [{ path_prefix: "/w", server: "work" }] }, dir);
      routedSync()!.laneNames();
      expect(redactKnownValues(bearer(LAB_TOKEN))).not.toContain(LAB_TOKEN);
    } finally {
      stopKnownValueRedaction();
    }
  });
});

describe("the daemon and its workers", () => {
  test("never inherit a server a `cast --server` call chose", () => {
    const env: Record<string, string | undefined> = { CODECAST_SERVER: "work", PATH: "/bin" };
    expect(scrubAgentEnv(env).CODECAST_SERVER).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(workerEnv({ CODECAST_SERVER: "work", PATH: "/bin" }).CODECAST_SERVER).toBeUndefined();
  });
});
