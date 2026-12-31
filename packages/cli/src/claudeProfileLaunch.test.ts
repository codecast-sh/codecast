// Launching and resuming Claude Code under a machine-local provider profile.
// Sentinels stand in for the profile's endpoint and token, and the dir's name
// for its path: none of them may reach a command line or the server.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  ClaudeProfileLookupError, ClaudeProfileUnavailableError, FIXED_PROFILE_GONE,
  claudeProfileLaunchFor,
  claudeProfileModelArgs,
  carriedClaudeProfile,
  claudeProfileProblem,
  claudeProfileProjectsDir,
  claudeProfileRefused,
  claudeTranscriptAt,
  conversationClaudeProfile,
  requestedClaudeProfile,
  resolveClaudeProfile,
  type ClaudeProfileServer,
} from "./claudeProfileLaunch.js";
import { redactClaudeProfileDirs, rememberClaudeProfileDir, resetClaudeConfigDirsCache } from "./claudeConfigDirs.js";
import { foregroundClaudeProfile } from "./claudeProfileCli.js";
import { unsentHarnessChanges } from "./harness.js";
import { postCommandResult } from "./commandResult.js";
import { UndeliverableMessageError } from "./terminalHold.js";
import { buildClaudeResumeCommand, resetSessionFileIndexForTests, setSyncServiceForTests } from "./daemon.js";
import { claudeProjectDirName } from "./projectPathResolver.js";
import { SessionWatcher } from "./sessionWatcher.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";

const URL_SENTINEL = "https://sentinel-endpoint.invalid/v1";
const TOKEN_SENTINEL = "sentinel-token-" + "0123456789";
const SESSION = "11111111-2222-3333-4444-555555555555";

const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODECAST_HARNESS_LEDGER: process.env.CODECAST_HARNESS_LEDGER };
let home: string;
let profileDir: string;
let cwd: string;

function addProfile(name: string): string {
  const dir = path.join(home, `.${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude.json"), "{}");
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: URL_SENTINEL, ANTHROPIC_AUTH_TOKEN: TOKEN_SENTINEL } }));
  return dir;
}

beforeEach(() => {
  // A quote in the path, so the sourced file has to quote it.
  home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-profile-o'brien-"));
  process.env.HOME = home;
  process.env.CODECAST_DIR = path.join(home, ".codecast");
  // Its own ledger: in a parallel run other files fill the shared one past what one beat sends.
  process.env.CODECAST_HARNESS_LEDGER = path.join(home, ".codecast", "harness-changes.jsonl");
  delete process.env.CLAUDE_CONFIG_DIR;
  cwd = path.join(home, "app");
  fs.mkdirSync(cwd);
  profileDir = addProfile("claude-go");
  resetClaudeConfigDirsCache();
  resetSessionFileIndexForTests();
});

afterEach(() => {
  setSyncServiceForTests(null);
  fs.rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetClaudeConfigDirsCache();
  resetSessionFileIndexForTests();
});

/** A server that records what it is told. */
function server(row: { claude_profile?: string; claude_profile_model?: string } | null) {
  const sent: unknown[] = [];
  let reads = 0;
  return {
    sent,
    reads: () => reads,
    getProjectInfo: async () => { reads++; return row; },
    setSessionError: async (...args: unknown[]) => { sent.push(args); },
    pinForResume: async () => ({ cc_account: null }),
  };
}

/** Run `command` behind the launch prefix, as the pane's shell would. */
function run(prefix: string, command: string, shell = "/bin/sh") {
  return spawnSync(shell, ["-c", `${prefix}${command}`], {
    encoding: "utf8",
    env: { ...process.env, ANTHROPIC_API_KEY: "inherited", CLAUDE_CODE_OAUTH_TOKEN: "inherited", CODECAST_CC_ACCOUNT: "work" },
  });
}

function expectNothingLocal(...values: unknown[]): void {
  const text = JSON.stringify(values);
  for (const secret of [URL_SENTINEL, TOKEN_SENTINEL, ".claude-go", "o'brien"]) expect(text).not.toContain(secret);
}

describe("a profile launch", () => {
  test("sets CLAUDE_CONFIG_DIR to the profile's dir and drops inherited Claude credentials", async () => {
    const launch = (await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go" }))!;
    for (const shell of ["/bin/sh", "/bin/bash"]) {
      const out = run(launch.prefix, `env`, shell);
      expect(out.status).toBe(0);
      expect(out.stdout.split("\n")).toContain(`CLAUDE_CONFIG_DIR=${profileDir}`);
      expect(out.stdout).not.toMatch(/^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|CODECAST_CC_ACCOUNT)=/m);
    }
    expect(launch.projectsDir).toBe(path.join(profileDir, "projects"));
    expect(launch.account).toBe("+fleet");
  });

  test("starts nothing when the config dir cannot be set", async () => {
    const launch = (await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go" }))!;
    fs.rmSync(path.join(home, ".codecast", "claude-profile-claude-go.sh"));
    const out = run(launch.prefix, "echo launched");
    expect(out.status).not.toBe(0);
    expect(out.stdout).not.toContain("launched");
  });

  test("keeps the path, endpoint and token out of the command line, the memo and the server", async () => {
    const svc = server(null);
    const launch = (await claudeProfileLaunchFor(svc, "conv1", { id: "claude-go" }))!;
    // The temp home carries the apostrophe: the line names only codecast's own env file, under it.
    expect(launch.prefix).not.toContain(".claude-go");
    expect(launch.prefix).not.toContain(TOKEN_SENTINEL);
    expect(launch.prefix).not.toContain(URL_SENTINEL);
    expectNothingLocal(fs.readFileSync(path.join(home, ".codecast", "claude-profile-sessions.json"), "utf8"), svc.sent);
    const envFile = path.join(home, ".codecast", "claude-profile-claude-go.sh");
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(envFile, "utf8")).not.toContain(TOKEN_SENTINEL);
  });

  test("a log line or an error that names the profile's dir leaves without it", async () => {
    await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go" });
    const file = path.join(profileDir, "projects", "slug", "s.jsonl");
    const text = redactClaudeProfileDirs(`EACCES: permission denied, open '${file}'`);
    expect(text).toBe("EACCES: permission denied, open '<claude-profile:claude-go>/projects/slug/s.jsonl'");
    expectNothingLocal(text);
    const daemon = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    for (const sink of ["enqueueRemoteLog", "log"]) {
      expect(functionBlock(daemon, sink).text).toContain("redactClaudeProfileDirs(");
    }
  });

  test("a vanished profile fails, says why on the session, and names no path", async () => {
    fs.rmSync(profileDir, { recursive: true });
    const svc = server({ claude_profile: "claude-go" });
    await expect(claudeProfileLaunchFor(svc, "conv1")).rejects.toThrow(ClaudeProfileUnavailableError);
    const message = 'Claude provider profile "claude-go" is not on this machine. Restore it, or start a new session.';
    expect(svc.sent).toEqual([["conv1", message]]);
    expect(await claudeProfileProblem(svc, "conv1")).toBe(message);
    expectNothingLocal(svc.sent);
    expect(claudeProfileRefused(new ClaudeProfileUnavailableError("claude-go"), () => {})).toBe(false);
    expect(() => claudeProfileRefused(new Error("tmux died"), () => {})).toThrow("tmux died");
  });

  test("a vanished profile a trigger pinned says so on the session without its id, from the row or the start's own args", async () => {
    fs.rmSync(profileDir, { recursive: true });
    const svc = server({ claude_profile: "claude-go", cc_pin_fixed: true } as never);
    for (const [requested, known] of [[undefined, { claude_profile: "claude-go", cc_pin_fixed: true }], [{ id: "claude-go" }, { cc_pin_fixed: true }]] as const) await expect(claudeProfileLaunchFor(svc, "conv1", requested, known)).rejects.toThrow(ClaudeProfileUnavailableError);
    expect(svc.sent).toEqual([["conv1", FIXED_PROFILE_GONE], ["conv1", FIXED_PROFILE_GONE]]);
  });

  test("a profile added a moment ago is found, without waiting out the discovery cache", async () => {
    await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go" });
    addProfile("claude-new");
    expect(await claudeProfileLaunchFor(server(null), "conv2", { id: "claude-new" })).not.toBeNull();
  });
});

describe("a profile's transcripts", () => {
  test("sync from a config dir made after the watcher started", async () => {
    const watcher = new SessionWatcher();
    const seen: string[] = [];
    watcher.on("session", (event: { filePath: string }) => seen.push(event.filePath));
    try {
      await watcher.start();
      const late = addProfile("claude-late");
      await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-late" });
      await watcher.whenPrimed();
      const file = path.join(late, "projects", "-Users-me-app", `${SESSION}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}\n");
      await pollUntil(() => seen.includes(file), "the late profile's transcript");
    } finally {
      watcher.stop();
    }
  });
});

describe("which profile a conversation has", () => {
  const memoFile = () => path.join(home, ".codecast", "claude-profile-sessions.json");

  test("none: nothing is launched or reported, and the answer is remembered", async () => {
    const svc = server({});
    expect(await claudeProfileLaunchFor(svc, "conv1")).toBeNull();
    expect(await claudeProfileProblem(svc, "conv1")).toBeUndefined();
    expect(fs.existsSync(path.join(home, ".codecast", "claude-profile-claude-go.sh"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(memoFile(), "utf8"))).toEqual({ conv1: null });
    expect(svc.sent).toEqual([]);
  });

  test("a session known to have none resumes when the row cannot be read, even after a restart", async () => {
    await conversationClaudeProfile(server({}), "conv1");
    const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };
    // A new daemon: nothing cached in memory, only the memo.
    expect(await conversationClaudeProfile(down, "conv1")).toBeNull();
    const expired = new Error("expired");
    expired.name = "AuthExpiredError";
    expect(await conversationClaudeProfile({ getProjectInfo: async () => { throw expired; } }, "conv1")).toBeNull();
    // The in-memory answer holds too, with no memo at all.
    const asked = server({});
    await conversationClaudeProfile(asked, "conv2");
    fs.rmSync(memoFile());
    expect(await conversationClaudeProfile(asked, "conv2")).toBeNull();
    expect(asked.reads()).toBe(2); // each launch asks the server first
  });

  test("a later answer from the server replaces the remembered one", async () => {
    await conversationClaudeProfile(server({}), "conv1");
    expect(await conversationClaudeProfile(server({ claude_profile: "claude-go" }), "conv1", { claude_profile: "claude-go" })).toEqual({ id: "claude-go", model: undefined });
    expect(JSON.parse(fs.readFileSync(memoFile(), "utf8"))).toEqual({ conv1: { id: "claude-go", at: expect.any(Number) } });
  });

  test("the memo keeps the newest 500 answers, and drops a profile answer nothing confirmed for 90 days", async () => {
    const day = 24 * 60 * 60 * 1000;
    const full: Record<string, unknown> = {
      stale: { id: "claude-go", at: Date.now() - 100 * day },
      recent: { id: "claude-go", at: Date.now() - 80 * day },
      legacy: { id: "claude-go" }, // written before answers were stamped
    };
    for (let i = 0; i < 497; i++) full[`none-${i}`] = null;
    fs.mkdirSync(path.dirname(memoFile()), { recursive: true });
    fs.writeFileSync(memoFile(), JSON.stringify(full));
    await claudeProfileLaunchFor(server({}), "newest", null);
    const entries = JSON.parse(fs.readFileSync(memoFile(), "utf8"));
    expect(entries.stale).toBeUndefined(); // aged out
    expect(entries.recent).toEqual({ id: "claude-go", at: full.recent && (full.recent as { at: number }).at }); // used within 90 days: kept as it was
    expect(entries.legacy).toEqual({ id: "claude-go", at: expect.any(Number) }); // counts from now
    expect(Object.keys(entries)).toHaveLength(500); // 3 profile + 496 none + newest, after the aged one left
    expect(entries["none-0"]).toBeNull();
    // Past the cap the oldest go first, profile answers too (as this memo always did).
    await claudeProfileLaunchFor(server({}), "newer", null);
    await claudeProfileLaunchFor(server({}), "newest-2", null);
    const trimmed = JSON.parse(fs.readFileSync(memoFile(), "utf8"));
    expect(Object.keys(trimmed)).toHaveLength(500);
    expect(trimmed.stale).toBeUndefined();
    expect(trimmed.recent).toBeUndefined();
    expect(trimmed["newest-2"]).toBeNull();
  });

  test("an answer the server confirms again is stamped again once a day, so a conversation in use is kept", async () => {
    const day = 24 * 60 * 60 * 1000;
    fs.mkdirSync(path.dirname(memoFile()), { recursive: true });
    fs.writeFileSync(memoFile(), JSON.stringify({ conv1: { id: "claude-go", at: Date.now() - 89 * day } }));
    await conversationClaudeProfile(server({ claude_profile: "claude-go" }), "conv1", { claude_profile: "claude-go" });
    const touched = JSON.parse(fs.readFileSync(memoFile(), "utf8")).conv1.at;
    expect(Date.now() - touched).toBeLessThan(60_000);
    // Confirmed again at once: nothing is written.
    const written = fs.statSync(memoFile()).ino;
    await conversationClaudeProfile(server({ claude_profile: "claude-go" }), "conv1", { claude_profile: "claude-go" });
    expect(fs.statSync(memoFile()).ino).toBe(written);
  });

  test("a start command that names none does not ask the server", async () => {
    const svc = server({ claude_profile: "claude-go" });
    expect(await claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ model: "opus" }))).toBeNull();
    expect(svc.reads()).toBe(0);
    expect(requestedClaudeProfile({ claude_profile: "claude-go", model: "glm-5.4" })).toEqual({ id: "claude-go", model: "glm-5.4" });
  });

  test("a server read that fails does not drop it", async () => {
    await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go", model: "glm-5.4" });
    const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };
    expect(await conversationClaudeProfile(down, "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
  });

  test("a server read that fails with no memory of the session throws a retryable error", async () => {
    const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };
    const err = await conversationClaudeProfile(down, "other").catch((e) => e);
    expect(err).toBeInstanceOf(ClaudeProfileLookupError);
    expect(err).not.toBeInstanceOf(UndeliverableMessageError);
    expect(err).not.toBeInstanceOf(ClaudeProfileUnavailableError);
    // A check and a launch both stop there, so a resume never runs on the default account.
    await expect(claudeProfileProblem(down, "other")).rejects.toBeInstanceOf(ClaudeProfileLookupError);
    await expect(claudeProfileLaunchFor(down, "other")).rejects.toBeInstanceOf(ClaudeProfileLookupError);
  });

  test("an expired login is a failed read: the memo answers, else it is retryable", async () => {
    const expired = new Error("expired");
    expired.name = "AuthExpiredError";
    const down: ClaudeProfileServer = { getProjectInfo: async () => { throw expired; } };
    await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go" });
    expect(await conversationClaudeProfile(down, "conv1")).toEqual({ id: "claude-go" });
    await expect(conversationClaudeProfile(down, "other")).rejects.toBeInstanceOf(ClaudeProfileLookupError);
  });

  test("the lookup error tells the person to try again, and never says it retries", () => {
    expect(new ClaudeProfileLookupError().message).toContain("try again");
    expect(new ClaudeProfileLookupError().message).not.toContain("Retrying");
  });

  test("the server's read is strict, so a failure reaches the lookup", async () => {
    const asked: unknown[] = [];
    const svc: ClaudeProfileServer = { getProjectInfo: async (_id, opts) => { asked.push(opts); return {}; } };
    await conversationClaudeProfile(svc, "conv1");
    expect(asked).toEqual([{ strict: true }]);
  });

  test("a row that carries a profile is remembered by the launch, for a later failed read", async () => {
    const svc = server({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    expect((await claudeProfileLaunchFor(svc, "conv1"))?.model).toBe("glm-5.4");
    const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };
    expect(await conversationClaudeProfile(down, "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
  });

  test("a row that answers without a profile wins over what this machine remembered", async () => {
    await claudeProfileLaunchFor(server(null), "conv1", { id: "claude-go" });
    expect(await conversationClaudeProfile(server({}), "conv1")).toBeNull();
  });

  const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };

  test("a blank session that picks a profile after its first launch resumes under it", async () => {
    const svc = server({});
    // The blank session launches: the server says it has none.
    expect(await claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ model: "opus" }))).toBeNull();
    expect(await conversationClaudeProfile(svc, "conv1")).toBeNull();
    // The person picks a profile: the next start_session carries it.
    const launch = await claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ claude_profile: "claude-go", model: "glm-5.4" }));
    expect(launch?.id).toBe("claude-go");
    // The server's row now says so too. A resume on this machine, with the same server object (in process)...
    Object.assign(svc, { getProjectInfo: async () => ({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" }) });
    expect(await conversationClaudeProfile(svc, "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
    expect((await claudeProfileLaunchFor(svc, "conv1"))?.id).toBe("claude-go");
    // ...and with the row read failing.
    const sameServerDown = Object.assign(svc, { getProjectInfo: down.getProjectInfo });
    expect(await conversationClaudeProfile(sameServerDown, "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
  });

  test("a profile session set back to none resumes on none, even when the row cannot be read", async () => {
    const svc = server({ claude_profile: "claude-go" });
    expect((await claudeProfileLaunchFor(svc, "conv1"))?.id).toBe("claude-go");
    // The person picks Default: start_session carries no profile.
    expect(await claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ model: "opus" }))).toBeNull();
    expect(JSON.parse(fs.readFileSync(memoFile(), "utf8"))).toEqual({ conv1: null });
    const sameServerDown = Object.assign(svc, { getProjectInfo: down.getProjectInfo });
    expect(await conversationClaudeProfile(sameServerDown, "conv1")).toBeNull();
    // A new daemon holds only the memo, which says none too.
    expect(await conversationClaudeProfile(down, "conv1")).toBeNull();
  });

  test("a start that names a profile this machine lacks still records it, so a later launch does not fall back to the default account", async () => {
    const svc = server({});
    expect(await claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ model: "opus" }))).toBeNull();
    await expect(claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ claude_profile: "gone" }))).rejects.toBeInstanceOf(ClaudeProfileUnavailableError);
    // The next message, with no pane: the lookup says "gone" and the launch refuses.
    expect(await conversationClaudeProfile(down, "conv1")).toEqual({ id: "gone" });
    Object.assign(svc, { getProjectInfo: async () => ({ claude_profile: "gone" }) });
    await expect(claudeProfileLaunchFor(svc, "conv1")).rejects.toBeInstanceOf(ClaudeProfileUnavailableError);
  });

  test("a caller that holds the row uses it, whatever this machine heard before", async () => {
    const svc = server({});
    await claudeProfileLaunchFor(svc, "conv1", requestedClaudeProfile({ model: "opus" })); // memo none, and none in process
    const row = { claude_profile: "claude-go", claude_profile_model: "glm-5.4" };
    expect(await conversationClaudeProfile(svc, "conv1", row)).toEqual({ id: "claude-go", model: "glm-5.4" });
    // The row answered, so the next plain lookup reads the server again (and finds the same).
    expect(await conversationClaudeProfile(Object.assign(svc, { getProjectInfo: async () => row }), "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
  });

  test("a resume or move that carries the profile is the server's answer too, in process and after a restart", async () => {
    // Machine A launched the blank session with no profile, then it went to B (which heard the profile) and came back.
    const a = server({});
    await claudeProfileLaunchFor(a, "conv1", requestedClaudeProfile({ model: "opus" }));
    expect(carriedClaudeProfile({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" })).toEqual({ id: "claude-go", model: "glm-5.4" });
    expect(carriedClaudeProfile({ claude_profile: null })).toBeNull();
    expect(carriedClaudeProfile({ model: "opus" })).toBeUndefined();
    expect(await claudeProfileProblem(a, "conv1", carriedClaudeProfile({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" }))).toBeUndefined();
    expect(await conversationClaudeProfile(Object.assign(a, { getProjectInfo: down.getProjectInfo }), "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
    // A daemon restart: the memo alone.
    expect(await conversationClaudeProfile(down, "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
    // And back to none.
    await claudeProfileProblem(a, "conv1", carriedClaudeProfile({ claude_profile: null }));
    expect(await conversationClaudeProfile(a, "conv1")).toBeNull();
    expect(await conversationClaudeProfile(down, "conv1")).toBeNull();
  });

  test("a carried profile this machine lacks is a refused resume, not the default account", async () => {
    const svc = server({});
    expect(await claudeProfileProblem(svc, "conv1", carriedClaudeProfile({ claude_profile: "gone" }))).toContain("not on this machine");
    expect(await conversationClaudeProfile(down, "conv1")).toEqual({ id: "gone" });
  });

  test("a launch asks the server every time: a session without a profile is not trusted to stay without", async () => {
    const svc = server({});
    for (let i = 0; i < 3; i++) expect(await claudeProfileLaunchFor(svc, "conv1")).toBeNull();
    expect(svc.reads()).toBe(3);
    // A failed read is asked again.
    const unread = server(null);
    await claudeProfileLaunchFor(unread, "conv2");
    await claudeProfileLaunchFor(unread, "conv2");
    expect(unread.reads()).toBe(2);
  });

  test("a blank session that gained a profile while this machine was asleep launches under it (the start_session expired)", async () => {
    const a = server({});
    // Launched blank on A: A remembers none, in process and in the memo.
    expect(await claudeProfileLaunchFor(a, "conv1", requestedClaudeProfile({ model: "opus" }))).toBeNull();
    // The person picks a profile while A sleeps; its start_session never arrives. The next message launches blank again.
    Object.assign(a, { getProjectInfo: async () => ({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" }) });
    const launch = await claudeProfileLaunchFor(a, "conv1");
    expect(launch?.id).toBe("claude-go");
    expect(launch?.model).toBe("glm-5.4");
    // After a daemon restart (memo only), too.
    expect(await conversationClaudeProfile({ getProjectInfo: a.getProjectInfo }, "conv1")).toEqual({ id: "claude-go", model: "glm-5.4" });
  });

  test("a session that dropped its profile elsewhere launches without it, whatever this machine remembered", async () => {
    await claudeProfileLaunchFor(server({ claude_profile: "claude-go" }), "conv1");
    expect(await claudeProfileLaunchFor(server({}), "conv1")).toBeNull();
    expect(await conversationClaudeProfile(down, "conv1")).toBeNull();
  });

  test("a failed read still falls back to what this machine last heard, and throws with none", async () => {
    const a = server({});
    await claudeProfileLaunchFor(a, "conv1");
    expect(await conversationClaudeProfile(Object.assign(a, { getProjectInfo: down.getProjectInfo }), "conv1")).toBeNull();
    await expect(conversationClaudeProfile(down, "never-heard")).rejects.toBeInstanceOf(ClaudeProfileLookupError);
  });

  test("cast resume on a machine that last heard none runs under the profile the session has now (A -> B(P) -> A)", async () => {
    const a = server({});
    await claudeProfileLaunchFor(a, "conv1", requestedClaudeProfile({ model: "opus" }));
    Object.assign(a, { getProjectInfo: async () => ({ claude_profile: "claude-go" }) });
    const profile = await foregroundClaudeProfile(null, SESSION, "conv1", a);
    expect(profile?.prefix).toContain("claude-profile-claude-go.sh");
  });
});

describe("what leaves the machine", () => {
  const daemon = () => fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");

  test("a symlinked profile dir is redacted by its resolved path too", () => {
    const real = path.join(fs.realpathSync(home), "kept-elsewhere");
    fs.mkdirSync(real);
    const link = path.join(home, ".claude-link");
    fs.symlinkSync(real, link);
    rememberClaudeProfileDir(link, "claude-link");
    expect(redactClaudeProfileDirs(`${real}/projects/x and ${link}/y`))
      .toBe("<claude-profile:claude-link>/projects/x and <claude-profile:claude-link>/y");
  });

  test("the daemon learns the profile dirs before it starts", () => {
    const main = functionBlock(daemon(), "main").text;
    const discovery = main.indexOf("await collectClaudeProviderProfileDirs()");
    expect(discovery).toBeGreaterThan(0);
    expect(discovery).toBeLessThan(main.indexOf("new SessionWatcher()"));
  });

  test("a command's result and error are reported without the profile's dir", async () => {
    rememberClaudeProfileDir(profileDir, "claude-go");
    const realFetch = globalThis.fetch;
    let body = "";
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { body = String(init?.body); return new Response("{}"); }) as typeof fetch;
    try {
      await postCommandResult("https://convex.invalid", "api", "cmd1", `read ${profileDir}/a`, `lost ${profileDir}/b`);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(JSON.parse(body)).toMatchObject({ command_id: "cmd1", result: "read <claude-profile:claude-go>/a", error: "lost <claude-profile:claude-go>/b" });
    expectNothingLocal(body);
  });
});

describe("the harness changes a profile launch uploads", () => {
  test("name neither the profile's dir nor its home-relative form", async () => {
    await claudeProfileLaunchFor(undefined, undefined, { id: "claude-go" });
    const changes = unsentHarnessChanges();
    expect(changes.some((c) => c.what.length > 0)).toBe(true);
    const text = JSON.stringify(changes);
    expect(text).not.toContain(profileDir);
    expect(text).not.toContain("~/.claude-go");
    expect(text).toContain("<claude-profile:claude-go>/settings.json");
  });
});

describe("a check that starts nothing", () => {
  const settingsBefore = () => fs.readFileSync(path.join(profileDir, "settings.json"), "utf8");

  test("writes no env file or hooks, and the memo only when the answer changed", async () => {
    const before = settingsBefore();
    const memo = path.join(home, ".codecast", "claude-profile-sessions.json");
    const svc = server({ claude_profile: "claude-go" });
    expect(await claudeProfileProblem(svc, "conv1")).toBeUndefined();
    // What a restart whose build then cannot read the row relies on.
    expect(JSON.parse(fs.readFileSync(memo, "utf8"))).toEqual({ conv1: { id: "claude-go", at: expect.any(Number) } });
    const written = fs.statSync(memo).ino;
    expect(await claudeProfileProjectsDir(svc, "conv1")).toBe(path.join(profileDir, "projects"));
    expect((await resolveClaudeProfile(svc, "conv1"))?.dir).toBe(profileDir);
    expect(fs.statSync(memo).ino).toBe(written);
    expect(fs.readdirSync(path.join(home, ".codecast")).filter((f) => f.endsWith(".sh"))).toEqual([]);
    expect(settingsBefore()).toBe(before);
  });

  test("a restart's check lets the build run on the memo when the row cannot be read", async () => {
    await claudeProfileProblem(server({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" }), "conv1");
    const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };
    expect((await claudeProfileLaunchFor(down, "conv1"))?.model).toBe("glm-5.4");
  });

  test("a launch still writes them", async () => {
    await claudeProfileLaunchFor(server({ claude_profile: "claude-go" }), "conv1");
    expect(fs.existsSync(path.join(home, ".codecast", "claude-profile-claude-go.sh"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".codecast", "claude-profile-sessions.json"))).toBe(true);
    expect(JSON.parse(settingsBefore()).hooks).toBeDefined();
  });
});

describe("a message for a profile that is gone", () => {
  test("is cancelled, not retried", async () => {
    fs.rmSync(profileDir, { recursive: true });
    await expect(claudeProfileLaunchFor(undefined, undefined, { id: "claude-go" })).rejects.toBeInstanceOf(UndeliverableMessageError);
    const daemon = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const deliver = functionBlock(daemon, "deliverMessageIntoSession").text;
    const check = deliver.indexOf('=== "claude") await resolveClaudeProfile(syncService, conversationId)');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(deliver.indexOf("markInjectedBestEffort(syncService, messageId, undefined, { conversationId });\n  const outcome"));
  });
});

describe("codecast's hooks in a profile's config dir", () => {
  const settings = () => JSON.parse(fs.readFileSync(path.join(profileDir, "settings.json"), "utf8"));

  test("are added before the first launch, beside the profile's own settings", async () => {
    expect(settings().hooks).toBeUndefined();
    await claudeProfileLaunchFor(undefined, undefined, { id: "claude-go" });
    expect(Object.keys(settings().hooks)).toEqual(expect.arrayContaining(["PermissionRequest", "Stop", "UserPromptSubmit"]));
    expect(settings().env).toEqual({ ANTHROPIC_BASE_URL: URL_SENTINEL, ANTHROPIC_AUTH_TOKEN: TOKEN_SENTINEL });
  });

  test("are left out on a messaging-only machine", async () => {
    fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ messaging_only: true }));
    await claudeProfileLaunchFor(undefined, undefined, { id: "claude-go" });
    expect(settings().hooks).toBeUndefined();
  });
});

describe("cast resume and cast fork --resume", () => {
  test("run claude under the session's profile, with its model", async () => {
    const profile = await foregroundClaudeProfile(null, SESSION, "conv1", server({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" }));
    expect(run(profile!.prefix, "printenv CLAUDE_CONFIG_DIR").stdout.trim()).toBe(profileDir);
    expect(profile!.projectsDir).toBe(path.join(profileDir, "projects"));
    expect(profile!.modelFlag(path.join(cwd, "none.jsonl"), "")).toBe(" --model glm-5.4");
    expect(profile!.modelFlag(path.join(cwd, "none.jsonl"), "--model opus")).toBe("");
  });

  test("find the conversation of a session this machine mapped", async () => {
    fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codecast", "conversations.json"), JSON.stringify({ [SESSION]: "conv1" }));
    expect(await foregroundClaudeProfile(null, SESSION, undefined, server({ claude_profile: "claude-go" }))).not.toBeNull();
    expect(await foregroundClaudeProfile(null, "unmapped", undefined, server({ claude_profile: "claude-go" }))).toBeNull();
  });

  test("stop with a one-line error when the server cannot be read and nothing is remembered", async () => {
    const exit = process.exit;
    const error = console.error;
    const said: string[] = [];
    process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as never;
    console.error = (line: string) => { said.push(line); };
    try {
      const down: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };
      await expect(foregroundClaudeProfile(null, SESSION, "conv9", down)).rejects.toThrow("exit 1");
    } finally {
      process.exit = exit;
      console.error = error;
    }
    expect(said).toEqual([new ClaudeProfileLookupError().message]);
  });

  test("stop, rather than use the default account, when the profile is gone", async () => {
    fs.rmSync(profileDir, { recursive: true });
    const exit = process.exit;
    const error = console.error;
    const said: string[] = [];
    process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as never;
    console.error = (line: string) => { said.push(line); };
    try {
      await expect(foregroundClaudeProfile(null, SESSION, "conv1", server({ claude_profile: "claude-go" }))).rejects.toThrow("exit 1");
    } finally {
      process.exit = exit;
      console.error = error;
    }
    expect(said.join()).toContain('"claude-go" is not on this machine');
    expect(said.join()).not.toContain(home);
  });

  test("every foreground claude launch asks for it", () => {
    const index = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
    for (const name of ["launchSession", "convertAndLaunch"]) {
      const body = functionBlock(index, name).text;
      expect(body).toContain("foregroundClaudeProfile(");
      expect(body).toMatch(/launchClaude\([^\n]*, profile\)/);
    }
    expect(functionBlock(index, "launchClaude").text).toContain("spawn(`${profile?.prefix ?? \"\"}claude`");
    const fork = index.slice(index.indexOf("Cannot open forked session"));
    expect(fork.slice(0, fork.indexOf("openInNewTab(launchCmd"))).toContain("foregroundClaudeProfile(");
    expect(fork).toContain("`${profile?.prefix ?? \"\"}claude --resume ");
  });
});

describe("the model of a profile resume", () => {
  const transcript = (lines: string[]) => {
    const file = path.join(cwd, "t.jsonl");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    return file;
  };
  const answered = JSON.stringify({ message: { model: "claude-sonnet-5-5" } });
  const switched = (to: string) => JSON.stringify({ content: `<local-command-stdout>Set model to ${to}</local-command-stdout>` });

  test("is the one picked at create, whatever the provider calls its answers", () => {
    expect(claudeProfileModelArgs(transcript([answered]), "glm-5.4")).toEqual(["--model", "glm-5.4"]);
    expect(claudeProfileModelArgs(transcript([answered]), undefined)).toEqual([]);
  });

  test("is never a value that could run as shell", async () => {
    expect(claudeProfileModelArgs(transcript([answered]), "glm; touch pwned")).toEqual([]);
    expect((await claudeProfileLaunchFor(undefined, undefined, { id: "claude-go", model: "$(touch pwned)" }))?.model).toBeUndefined();
  });

  test("follows an in-session /model switch", () => {
    expect(claudeProfileModelArgs(transcript([switched("opus"), answered]), "glm-5.4")).toEqual(["--model", "opus"]);
    expect(claudeProfileModelArgs(transcript([switched("opus"), switched("default")]), "glm-5.4")).toEqual([]);
  });

  test("follows a switch to one of the provider's own models", () => {
    const after = (to: string) => claudeProfileModelArgs(transcript([switched(to), answered]), "glm-5.4")[1];
    expect(after("kimi-k3.1-pro")).toBe("kimi-k3.1-pro");
    expect(after("\u001b[1mkimi-k3.1-pro\u001b[22m and saved as your default for new sessions")).toBe("kimi-k3.1-pro");
    expect(after("claude-opus-4-1")).toBe("claude-opus-4-1");
    expect(after("Opus 4.6")).toBe("opus");
    // A display name's word is no id, so the model stays.
    expect(after("Kimi K3")).toBe("glm-5.4");
  });
});

describe("resuming", () => {
  function write(projectsDir: string, lines: object[] = [{ type: "user", cwd }]): string {
    const file = path.join(projectsDir, claudeProjectDirName(cwd), `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return file;
  }
  const resume = (jsonlPath: string, extra: { keychain?: boolean } = {}) =>
    buildClaudeResumeCommand({ sessionId: SESSION, cwd, jsonlPath, jsonlContent: "", config: null, conversationId: "conv1", ...extra });

  test("relaunches under the profile's dir, with its model, from the transcript there", async () => {
    const file = write(path.join(profileDir, "projects"));
    setSyncServiceForTests(server({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" }) as never);
    const built = await resume(file);
    expect(built.resumeCmd).toContain(`--resume ${SESSION} --model glm-5.4`);
    expect(run(built.resumeAccountPrefix, "printenv CLAUDE_CONFIG_DIR").stdout.trim()).toBe(profileDir);
    expect(built.resumeAccount).toBe("+fleet");
    // No second copy in the default dir, which the transcript index would prefer.
    expect(fs.existsSync(path.join(home, ".claude", "projects"))).toBe(false);
    expect(claudeTranscriptAt(claudeProjectDirName(cwd), SESSION)).toBe(file);
    expectNothingLocal(built.resumeCmd);

    // A herdr pane runs on the keychain login, but never a profile session.
    const herdr = await resume(file, { keychain: true });
    expect(herdr.resumeAccountPrefix).toBe(built.resumeAccountPrefix);
    expect(herdr.displacedAccount).toBeUndefined();
  });

  test("a stale copy elsewhere does not overwrite the profile's transcript", async () => {
    const stale = write(path.join(home, ".claude", "projects"), [{ type: "user", cwd, text: "stale" }]);
    fs.utimesSync(stale, new Date(0), new Date(0));
    const file = write(path.join(profileDir, "projects"), [{ type: "user", cwd, text: "live" }]);
    setSyncServiceForTests(server({ claude_profile: "claude-go" }) as never);
    expect((await resume(stale)).resumeJsonlPath).toBe(file);
    expect(fs.readFileSync(file, "utf8")).toContain("live");
  });

  test("a vanished profile builds no command", async () => {
    const file = write(path.join(home, ".claude", "projects"));
    fs.rmSync(profileDir, { recursive: true });
    const svc = server({ claude_profile: "claude-go" });
    setSyncServiceForTests(svc as never);
    await expect(resume(file)).rejects.toThrow(ClaudeProfileUnavailableError);
    expect(svc.sent).toHaveLength(1);
  });

  test("reads the conversation row once, for the profile, the effort and the account", async () => {
    const file = write(path.join(home, ".claude", "projects"));
    const svc = server({});
    setSyncServiceForTests(svc as never);
    await resume(file);
    expect(svc.reads()).toBe(1);
    // The row a profile session reads is that same one.
    const profiled = server({ claude_profile: "claude-go" });
    setSyncServiceForTests(profiled as never);
    await resume(write(path.join(profileDir, "projects")));
    expect(profiled.reads()).toBe(1);
  });

  test("a failed read of the row is asked again for the profile, not taken for none", async () => {
    const file = write(path.join(home, ".claude", "projects"));
    let reads = 0;
    const svc = { ...server({}), getProjectInfo: async () => { reads++; throw new Error("offline"); } };
    setSyncServiceForTests(svc as never);
    await expect(resume(file)).rejects.toThrow(ClaudeProfileLookupError);
    expect(reads).toBe(2);
  });

  test("a session without a profile gets no config dir", async () => {
    const file = write(path.join(home, ".claude", "projects"));
    setSyncServiceForTests(server({}) as never);
    const built = await resume(file);
    expect(built.resumeAccountPrefix).not.toContain("claude-profile");
    expect(run(built.resumeAccountPrefix, 'echo "dir=$CLAUDE_CONFIG_DIR"').stdout.trim()).toBe("dir=");
    expect(fs.existsSync(path.join(home, ".codecast", "claude-profile-launch.sh"))).toBe(false);
  });

  test("a profile-less session resumes when the row cannot be read and it is known to have none", async () => {
    const file = write(path.join(home, ".claude", "projects"));
    setSyncServiceForTests(server({}) as never);
    await resume(file);
    // A new daemon: the memo only.
    let reads = 0;
    setSyncServiceForTests({ ...server({}), getProjectInfo: async () => { reads++; throw new Error("offline"); } } as never);
    expect((await resume(file)).resumeAccountPrefix).not.toContain("claude-profile");
    expect(reads).toBe(2); // the resume's own read, then the lookup asks once more before it falls back
  });
});

// The handlers below run inside the daemon's command loop, which no test can
// drive: these hold each Claude launch site to the resolver.
describe("every daemon launch site goes through the profile", () => {
  const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");

  test("start_session resolves it before tearing anything down, and launches both backends with it", () => {
    const start = source.slice(source.indexOf('case "start_session": {'), source.indexOf('case "start_session": {') + 40_000);
    const resolve = start.indexOf("claudeProfileLaunchFor(syncServiceRef, conversationId, requestedClaudeProfile(parsed), parsed)");
    expect(resolve).toBeGreaterThan(0);
    expect(resolve).toBeLessThan(start.indexOf("teardownConversationBackendsLive(conversationId"));
    expect(start).toContain("claudeProfile ?? await launchAccountOf(conversationId, requestedAccount, log, {");
    expect(start).toContain("claudeProfile: claudeProfile ?? undefined,");
  });

  test("a spawn's required account refuses before the profile, the teardown, the worktree and the launch", () => {
    const start = source.slice(source.indexOf('case "start_session": {'), source.indexOf('case "start_session": {') + 40_000);
    const check = start.indexOf(".refuseAccountStart(commandId, parsed, conversationId, syncServiceRef, log))) break;");
    expect(check).toBeGreaterThan(0);
    for (const step of ["claudeProfileLaunchFor(", "teardownConversationBackendsLive(", "isolatedWorktree("]) {
      expect(start.indexOf(step)).toBeGreaterThan(check);
    }
  });

  test("a resume refuses before it marks, clears or tears anything down", () => {
    const start = source.indexOf('case "resume_session": {');
    const resume = source.slice(start, start + 40_000);
    const check = resume.indexOf("claudeProfileProblem(syncServiceRef, conversationId, carriedClaudeProfile(parsed))");
    expect(check).toBeGreaterThan(0);
    for (const step of ["markLaunched(", "clearConversationDeliveryAndResumeState(", "claudeSdkBackend.ensure(", "teardownConversationBackendsLive("]) {
      expect(resume.indexOf(step)).toBeGreaterThan(check);
    }
  });

  test("a backend switch refuses before it stops the old backend, and carries the profile across", () => {
    const fn = functionBlock(source, "switchConversationBackend").text;
    expect(fn.indexOf("claudeProfileProblem(syncServiceRef, conversationId)")).toBeGreaterThan(0);
    expect(fn.indexOf("claudeProfileProblem(syncServiceRef, conversationId)")).toBeLessThan(fn.indexOf("await switchClaudeBackend("));
    expect(fn).toContain("resumeClaudeInSdk("); // it hands the profile to the start (claudeSdk/forkHost.test.ts)
  });

  test("blank launches and every transcript the daemon writes use it", () => {
    const blank = functionBlock(source, "blankLaunchAccount").text;
    // The row is read once, strictly, before anything: it is the profile's answer (known) and the pin's fallback.
    expect(blank.match(/getProjectInfo\(/g)).toHaveLength(1);
    expect(blank.indexOf("getProjectInfo(")).toBeLessThan(blank.indexOf("claudeProfileLaunchFor("));
    expect(blank).toContain("claudeProfileLaunchFor(syncServiceRef, conversationId, undefined, info)");
    expect(blank).toContain("blankLaunchPin(syncServiceRef, conversationId, info)");
    const writes = source.split("\n").filter((line) => line.includes("writeClaudeCodeSession("));
    expect(writes.length).toBeGreaterThan(0);
    // Looked up on the line itself, or just before a last look for a stop.
    for (const line of writes) expect(line).toMatch(/claudeProfileProjectsDir\(syncServiceRef, |, projectsDir[,)]/);
    const lookups = source.match(/const projectsDir = await .*/g) ?? [];
    expect(lookups.length).toBeGreaterThan(0);
    for (const lookup of lookups) expect(lookup).toContain("claudeProfileProjectsDir(syncServiceRef, ");
  });
});
