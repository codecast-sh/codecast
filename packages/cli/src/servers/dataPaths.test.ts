// Every path that sends folder-derived data to a server: a folder (or a
// session) another server's rule owns never shows up in what the default
// receives. HTTP is a recorder in place of globalThis.fetch, the config dir is
// a temp one, and no real server is named.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "../proc.js";
import { MANAGED_PREFS_ENV, resetManagedPolicyCache } from "../config/managedPolicy.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { homeProjectsOnly } from "../cloud/mirror/runner.js";
import { wakeCloudHost } from "../cloud/prepare.js";
import { runDataSync } from "../dataSync/command.js";
import { mayAnswerLocalRead, type GitRunner } from "../repoMirror.js";
import { buildStableContext, prepareLaunchStableContext, refreshStableCache } from "../stableContext.js";
import { VaultMirror, type VaultMirrorTransport } from "../vault/vaultMirror.js";
import { addVault, setVaultMirroring } from "../vault/vaultRegistry.js";
import { publishWorktrees } from "../worktreeMirror.js";
import { reportCheckouts } from "../land/checkoutReport.js";
import { convexClient } from "../remote/convexClient.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { readAuthConfig } from "../config/readAuthConfig.js";
import { selectServer } from "./select.js";
import { writeServerStore } from "./store.js";

const ME = { url: "https://me.example.cloud", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example.cloud", token: "tok-work", user: "u-work" };

let dir: string;
let ruled: string;
let home: string;
let realFetch: typeof fetch;
let sent: Array<{ url: string; body: string }>;
let prevEnv: Record<string, string | undefined>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, HOME: process.env.HOME, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "data-paths-")));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  resetManagedPolicyCache();
  ruled = path.join(dir, "w");
  home = path.join(dir, "x");
  fs.mkdirSync(ruled, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  sent = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    sent.push({ url: typeof input === "string" ? input : input.url ?? String(input), body: typeof init?.body === "string" ? init.body : "" });
    return new Response(JSON.stringify({ status: "success", value: null, logLines: [], conversations: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  resetManagedPolicyCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The folder `dir/w` goes to server "work", everything else to the default. */
function withWork() {
  writeServerStore({ servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, user_id: WORK.user } }, rules: [{ path_prefix: ruled, server: "work" }] }, dir);
}

const defaultConfig = { auth_token: ME.token, convex_url: ME.url };
const laneConfig = { auth_token: WORK.token, token_origin: WORK.url, convex_url: WORK.url };

describe("stable context", () => {
  const opts = (cwd: string) => ({ mode: "team" as const, global: false, cwd, cacheDir: path.join(dir, "stable-cache") });

  test("a folder another server owns is read from that server only, never the default", async () => {
    withWork();
    expect(await refreshStableCache(defaultConfig, opts(path.join(ruled, "app")))).toBeNull();
    expect(await buildStableContext(defaultConfig, opts(path.join(ruled, "app")))).toBeUndefined();
    await prepareLaunchStableContext(defaultConfig, { ...opts(path.join(ruled, "app")), session: "s1" });
    expect(sent).toEqual([]);
    await buildStableContext(laneConfig, opts(path.join(ruled, "app")));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((s) => s.url.startsWith("https://work.example"))).toBe(true);
  });

  test("a lane config with a stored site reads from that site, not from the address with .cloud replaced", async () => {
    const ACME = { url: "https://acme.cloudfront.net", site: "https://api.acme.example", token: "tok-acme" };
    writeServerStore({ servers: { acme: { url: ACME.url, auth_token: ACME.token, token_origin: ACME.url, site_url: ACME.site, token_site: ACME.site, user_id: "u-acme" } }, rules: [{ path_prefix: ruled, server: "acme" }] }, dir);
    await buildStableContext({ auth_token: ACME.token, convex_url: ACME.url, site_url: ACME.site }, opts(path.join(ruled, "app")));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((s) => s.url.startsWith(ACME.site))).toBe(true);
  });

  test("a folder of the default still reads from the default, and a lane config refuses it", async () => {
    withWork();
    await buildStableContext(defaultConfig, opts(path.join(home, "app")));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((s) => s.url.startsWith("https://me.example"))).toBe(true);
    sent.length = 0;
    expect(await buildStableContext(laneConfig, opts(path.join(home, "app")))).toBeUndefined();
    expect(sent).toEqual([]);
  });
});

describe("vault mirror", () => {
  test("a mirrored vault under another server's folder is neither scanned nor pushed, a home one is", async () => {
    withWork();
    const notes = [path.join(ruled, "notes"), path.join(home, "notes")];
    for (const n of notes) {
      fs.mkdirSync(n, { recursive: true });
      fs.writeFileSync(path.join(n, "a.md"), `# ${path.basename(path.dirname(n))}\n`);
      addVault(dir, n, `Notes ${path.basename(path.dirname(n))}`);
      setVaultMirroring(dir, n, true);
    }
    const registered: Record<string, unknown>[] = [];
    const upserts: any[] = [];
    const transport: VaultMirrorTransport = {
      async register(body) { registered.push(body); return { ok: true }; },
      async upsert(body) { upserts.push(JSON.parse(JSON.stringify(body))); return { upserted: body.notes.length, deleted: 0, sweep_complete: true, sweep_after_path: null, note_count: body.note_count ?? 0 }; },
      async uploadBody() { return "storage-1"; },
    };
    await new VaultMirror({ configDir: dir, deviceId: "dev-1", transport, batchIntervalMs: 0 }).syncAll();
    const text = JSON.stringify([registered, upserts]);
    expect(text).toContain(home);
    expect(text).not.toContain(ruled);
  });
});

describe("data sync", () => {
  test("a repo under another server's folder declares nothing to the default", async () => {
    withWork();
    const make = (root: string) => {
      fs.mkdirSync(path.join(root, ".codecast"), { recursive: true });
      execFileSync("git", ["init", "-q", root]);
      fs.writeFileSync(path.join(root, ".codecast", "workspace.toml"), `[host]\ndata = ["~/.local/share/${path.basename(path.dirname(root))}-data"]\n`);
    };
    const mine = path.join(home, "repo");
    const theirs = path.join(ruled, "repo");
    make(mine);
    make(theirs);
    const declared: Array<{ path: string; declared_by: string }> = [];
    const api = { async declareFolders(d: typeof declared) { declared.push(...d); }, async listFolders() { return []; } } as any;
    await runDataSync({ dirs: [mine, theirs], api, home: path.join(dir, "h"), log: () => {} }).catch(() => {});
    expect(declared.map((d) => d.path)).toEqual([".local/share/x-data"]);
  });
});

describe("worktree publish", () => {
  test("a checkout under another server's folder is not published to the default", async () => {
    withWork();
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: ME.token, convex_url: ME.url, user_id: ME.user }));
    const make = (root: string) => {
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
    };
    make(path.join(ruled, "repo"));
    make(path.join(home, "repo"));
    await publishWorktrees(path.join(ruled, "repo"));
    expect(sent).toEqual([]);
    await publishWorktrees(path.join(home, "repo"));
    expect(sent.length).toBeGreaterThan(0);
  });

  test("out of budget, the git read in flight is ended and nothing is sent", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: ME.token, convex_url: ME.url, user_id: ME.user }));
    const repo = path.join(home, "repo");
    // A git that answers from memory, so the read reaches the worktree's status long before any budget.
    const git = (status: GitRunner): GitRunner => async (cwd, args, signal) => {
      const key = args.join(" ");
      if (key === "rev-parse --path-format=absolute --git-common-dir") return `${repo}/.git\n`;
      if (key === "worktree list --porcelain") return `worktree ${repo}\nHEAD aaaa111\nbranch refs/heads/main\n`;
      if (args[0] === "status") return status(cwd, args, signal);
      throw new Error(`no answer for git ${key}`);
    };
    const quick = git(async () => "");
    await publishWorktrees(repo, 5000, quick);
    const whole = sent.length;
    expect(whole).toBeGreaterThan(0);
    // A read that outlasts any budget, as a patch comparison across thousands of commits does.
    let stalled: AbortSignal | undefined;
    await publishWorktrees(repo, 250, git((_cwd, _args, signal) => {
      stalled = signal;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }));
    expect(stalled?.aborted).toBe(true);
    // The cut read sent nothing, then or later: after one more whole publish, only the two whole ones were sent.
    await publishWorktrees(repo, 5000, quick);
    expect(sent.length).toBe(whole * 2);
  });
});

describe("level sweep checkout report", () => {
  test("a checkout under another server's folder is not looked at or reported to the default", async () => {
    withWork();
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: ME.token, convex_url: ME.url, user_id: ME.user }));
    createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: () => {}, configDir: dir });
    const asked: string[] = [];
    await reportCheckouts([{ root: path.join(ruled, "repo") }, { root: path.join(home, "repo") }] as any, {
      post: async () => ({}), sendBrief: async () => "failed" as const, deviceId: "dev-1", repositoryOf: (root: string) => { asked.push(root); return null; }, stateFile: path.join(dir, "checkout-state.json"),
    });
    expect(asked).toEqual([path.join(home, "repo")]);
  });
});

describe("cloud hosts", () => {
  test("a home mirror skips a project another server owns, and says which server", () => {
    withWork();
    const rows = [{ host: "h1", sourceRoot: path.join(ruled, "app"), targetRoot: "/r/app" }, { host: "h1", sourceRoot: path.join(home, "app"), targetRoot: "/r/app2" }];
    const log: string[] = [];
    const warned = new Set<string>();
    expect(homeProjectsOnly(rows, (l) => log.push(l), warned).map((r) => r.sourceRoot)).toEqual([path.join(home, "app")]);
    expect(log.length).toBe(1);
    expect(log[0]).toContain("server work");
    homeProjectsOnly(rows, (l) => log.push(l), warned);
    expect(log.length).toBe(1);
  });

  test("a home mirror is untouched on a machine with no extra server", () => {
    const rows = [{ host: "h1", sourceRoot: path.join(ruled, "app"), targetRoot: "/r/app" }];
    expect(homeProjectsOnly(rows, () => {})).toBe(rows);
  });

  test("waking a cloud host for a folder another server owns is refused, naming the server", async () => {
    withWork();
    await expect(wakeCloudHost({ repoRoot: path.join(ruled, "app"), seedCwd: path.join(ruled, "app") } as any)).rejects.toThrow(/server work/);
    expect(sent).toEqual([]);
  });
});

describe("repository reads", () => {
  test("a read for a checkout under another server's folder goes unanswered", async () => {
    withWork();
    expect(await mayAnswerLocalRead({ root: path.join(ruled, "app") }, () => true)).toBe(false);
    expect(await mayAnswerLocalRead({ root: path.join(home, "app") }, () => true)).toBe(true);
    expect(await mayAnswerLocalRead({ root: path.join(home, "app") }, () => false)).toBe(false);
  });
});

describe("a call made through a client of its own", () => {
  const writeConfig = () => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: ME.token, convex_url: ME.url, user_id: ME.user }));
  const boot = () => createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: () => {}, configDir: dir });

  test("a session of another server is asked of that server with its token, not the default's", async () => {
    withWork();
    writeConfig();
    boot();
    routedSync()!.ledger.pin("sess-w", "conv-w", "work");
    const forWork = await convexClient({ conversationId: "conv-w" });
    expect(forWork.token).toBe(WORK.token);
    expect((forWork.client as any).address ?? (forWork.client as any)._address).toContain("work.example");
    const forHome = await convexClient({ conversationId: "conv-unpinned" });
    expect(forHome.token).toBe(ME.token);
    expect((forHome.client as any).address ?? (forHome.client as any)._address).toContain("me.example");
  });
});

describe("a cast command that selected a server", () => {
  test("every request goes to that server's address with its token, and the default's token is in none", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: ME.token, convex_url: ME.url, user_id: ME.user }));
    selectServer({ name: "work", url: WORK.url, token: WORK.token, userId: WORK.user, via: "--server" });
    try {
      const { client, token } = await convexClient();
      expect(token).toBe(WORK.token);
      await client.query("conversations:list" as any, { api_token: token });
      // The raw calls commands make straight against the site address read the same config.
      const config = readAuthConfig(dir);
      await fetch(`${config!.convex_url!.replace(".cloud", ".site")}/cli/ping`, { method: "POST", body: JSON.stringify({ api_token: config!.auth_token }) });
    } finally {
      selectServer(null);
    }
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const s of sent) {
      expect(s.url.startsWith("https://work.example.")).toBe(true);
      expect(`${s.url}${s.body}`).not.toContain(ME.token);
      expect(`${s.url}${s.body}`).toContain(WORK.token);
    }
  });
});
