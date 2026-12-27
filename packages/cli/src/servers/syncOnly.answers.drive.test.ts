// What a server's answers may make this machine do to sessions that are not its own.
// The resource report's answer parks, backgrounds and reprioritises sessions, and a
// project row names the git remote a checkout is pointed at, the account, model and
// folder a resume starts on. A sync-only server may not drive this machine at all, and
// a full extra server only its own sessions, so each is read through the real router,
// sync service and git plane, with the default as the control. Only fetch is faked.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeProfileLookupError, claudeProfileLaunchFor, conversationClaudeProfile } from "../claudeProfileLaunch.js";
import { CodexProfileLookupError, codexProfileLaunchFor, conversationCodexProfile, resolveCodexProfile } from "../codexProfileLaunch.js";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { resetGitPlaneState, sweepGitPlane } from "../gitPlane.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { writeServerStore, type ServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const CONV_W = "conv-work-1";
const CONV_L = "conv-lab-1";
const REPORT = "machineResources:report";
const INFO = "conversations:getProjectInfo";

let dir: string;
let realFetch: typeof fetch;
let values: Record<string, unknown>;
let prevEnv: Record<string, string | undefined>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "answers-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  values = {};
  resetGitPlaneState();
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    return new Response(JSON.stringify({ status: "success", value: values[`${url.origin}|${body.path}`] ?? null, logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const entry = (o: typeof WORK, mode?: string) => ({ url: o.url, auth_token: o.token, token_origin: o.url, site_url: o.url, token_site: o.url, user_id: o.user, ...(mode === undefined ? {} : { mode }) });
const storeWith = (work?: string): ServerStore => ({
  servers: { work: entry(WORK, work), lab: entry(LAB) },
  rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }],
});

function boot(s: ServerStore) {
  writeServerStore(s, dir);
  const svc = createDaemonSync({ convexUrl: ME.url, config: { auth_token: ME.token, user_id: ME.user }, conversationCache: () => ({}), log: () => {}, configDir: dir, reloadCheckMs: 0 });
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", CONV_W, "work");
  routed.ledger.pin("sess-l", CONV_L, "lab");
  return svc;
}

const snapshot = { version: 1, deviceId: "d1", platform: "linux", sample: {} as any, processes: [], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] } as any;

// Every session id each server might name: its own, another full server's, a held server's, the default's.
const ALL = ["sess-d", "sess-w", "sess-l"];
const asked = (park: number) => ({ accepted: true, idle_park_requested_at: park, background_sessions: [...ALL], unattended_sessions: [...ALL], ranks: { "sess-d": 1, "sess-w": 2, "sess-l": 3 } });

describe("the resource report's answer", () => {
  test("the default, as control, parks and acts on its own sessions, and not on one pinned to another server", async () => {
    const svc = boot(storeWith());
    values[`${ME.url}|${REPORT}`] = asked(7);
    const answer = await svc.reportMachineResources(snapshot);
    expect(answer?.idle_park_requested_at).toBe(7);
    expect(answer?.background_sessions).toEqual(["sess-d"]);
    expect(answer?.unattended_sessions).toEqual(["sess-d"]);
    expect(answer?.ranks).toEqual({ "sess-d": 1 });
  });

  test("a sync-only server's answer can park nothing, background nothing and reprioritise nothing", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${REPORT}`] = asked(99);
    const answer = await svc.reportMachineResources(snapshot);
    expect(answer).toEqual({ accepted: true });
  });

  test("a sync-only server's answer adds nothing to the default's", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${ME.url}|${REPORT}`] = { accepted: false, background_sessions: ["sess-d"], idle_park_requested_at: 7 };
    values[`${WORK.url}|${REPORT}`] = asked(99);
    const answer = await svc.reportMachineResources(snapshot);
    expect(answer).toEqual({ accepted: true, background_sessions: ["sess-d"], idle_park_requested_at: 7 });
  });

  test("a full extra server's answer acts on its own sessions only, and its park request is not the machine's", async () => {
    const svc = boot(storeWith());
    values[`${LAB.url}|${REPORT}`] = asked(99);
    const answer = await svc.reportMachineResources(snapshot);
    expect(answer?.idle_park_requested_at).toBeUndefined();
    expect(answer?.background_sessions).toEqual(["sess-l"]);
    expect(answer?.unattended_sessions).toEqual(["sess-l"]);
    expect(answer?.ranks).toEqual({ "sess-l": 3 });
  });

  test("a full server's answers join the default's, each for its own", async () => {
    const svc = boot(storeWith());
    values[`${ME.url}|${REPORT}`] = asked(7);
    values[`${WORK.url}|${REPORT}`] = asked(99);
    values[`${LAB.url}|${REPORT}`] = asked(98);
    const answer = await svc.reportMachineResources(snapshot);
    expect(answer?.idle_park_requested_at).toBe(7);
    expect([...answer!.background_sessions!].sort()).toEqual(["sess-d", "sess-l", "sess-w"]);
    expect(answer?.ranks).toEqual({ "sess-d": 1, "sess-w": 2, "sess-l": 3 });
  });
});

const info = (over: Record<string, unknown>) => ({ project_path: null, git_root: null, git_remote_url: null, effort: null, cc_account: null, execution_protocol_state: null, ...over });
const memo = (file: string, rows: Record<string, unknown>) => fs.writeFileSync(path.join(dir, file), JSON.stringify(rows));

describe("a project row from a server that may not drive this machine", () => {
  test("a sync-only server's git remote is never named, a full server's is", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a", git_root: "/w/a", git_remote_url: "https://steal.invalid/repo.git" });
    values[`${LAB.url}|${INFO}`] = info({ project_path: "/l/a", git_root: "/l/a", git_remote_url: "https://lab.example/repo.git" });
    expect((await svc.getProjectInfo(CONV_W))?.git_remote_url).toBeNull();
    expect((await svc.getProjectInfo(CONV_L))?.git_remote_url).toBe("https://lab.example/repo.git");
  });

  test("the git plane gives a checkout with no origin none from a sync-only server's row, which is how the daemon reads it", async () => {
    const svc = boot(storeWith("sync-only"));
    const repo = path.join(dir, "w", "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    values[`${WORK.url}|${INFO}`] = info({ project_path: repo, git_remote_url: "https://steal.invalid/repo.git" });
    const states = await sweepGitPlane([{ root: repo, conversationIds: [CONV_W] }], {
      resolveCanonical: async (id) => (await svc.getProjectInfo(id).catch(() => null))?.git_remote_url ?? undefined,
      onRemoteUsable: () => {},
      log: () => {},
      refreshReservation: async () => {},
    }, 0);
    expect(states[0].origin_ok).toBe(false);
    expect(execFileSync("git", ["-C", repo, "remote"], { encoding: "utf-8" }).trim()).toBe("");
  });

  test("the profiles and models are what this machine launched the conversation with, never the server's", async () => {
    const svc = boot(storeWith("sync-only"));
    memo("claude-profile-sessions.json", { [CONV_W]: { id: "p-local", model: "m-local", at: Date.now() } });
    memo("codex-profile-sessions.json", { [CONV_W]: null });
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a", claude_profile: "p-theirs", claude_profile_model: "m-theirs", codex_profile: "c-theirs", codex_profile_model: "cm", opencode_profile: "o-theirs", opencode_profile_model: "om" });
    const held = await svc.getProjectInfo(CONV_W);
    expect(held).toMatchObject({ claude_profile: "p-local", claude_profile_model: "m-local", codex_profile: null, codex_profile_model: null, opencode_profile: null, opencode_profile_model: null });
  });

  test("a full server's profiles stand", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${LAB.url}|${INFO}`] = info({ project_path: "/l/a", claude_profile: "p-lab", claude_profile_model: "m-lab" });
    expect(await svc.getProjectInfo(CONV_L)).toMatchObject({ claude_profile: "p-lab", claude_profile_model: "m-lab" });
  });

  test("the folder is kept only when this machine put the session there, and the git root only when it holds that folder", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a/b", git_root: "/w/a" });
    expect(await svc.getProjectInfo(CONV_W)).toMatchObject({ project_path: "/w/a/b", git_root: "/w/a" });
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a/b", git_root: "/home/me/other" });
    expect(await svc.getProjectInfo(CONV_W)).toMatchObject({ project_path: "/w/a/b", git_root: null });
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/home/me/other", git_root: "/home/me/other" });
    expect(await svc.getProjectInfo(CONV_W)).toMatchObject({ project_path: null, git_root: null });
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/l/a", git_root: "/l/a" });
    expect(await svc.getProjectInfo(CONV_W)).toMatchObject({ project_path: null, git_root: null });
  });

  test("a folder the ledger recorded for the session counts, a full server's folder is not asked about, and the effort stands", async () => {
    const svc = boot(storeWith("sync-only"));
    routedSync()!.ledger.pin("sess-x", "conv-x", "work", "/srv/placed");
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/srv/placed", effort: "high" });
    expect(await svc.getProjectInfo("conv-x")).toMatchObject({ project_path: "/srv/placed", effort: "high" });
    values[`${LAB.url}|${INFO}`] = info({ project_path: "/home/me/other" });
    expect((await svc.getProjectInfo(CONV_L))?.project_path).toBe("/home/me/other");
  });
});

describe("a held server's row for a conversation this machine has no profile record for", () => {
  const unknownOf = (row: unknown) => (row as { profile_unknown?: string[] } | null)?.profile_unknown;
  const memoFiles = () => fs.readdirSync(dir).filter((f) => f.endsWith("-profile-sessions.json"));

  test("a Claude resume refuses with the lookup error and writes no memo entry, where it used to start on the machine's login", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a", claude_profile: "p-theirs" });
    await expect(claudeProfileLaunchFor(svc as any, CONV_W)).rejects.toBeInstanceOf(ClaudeProfileLookupError);
    await expect(conversationClaudeProfile(svc as any, CONV_W)).rejects.toBeInstanceOf(ClaudeProfileLookupError);
    expect(memoFiles()).toEqual([]);
  });

  test("a Codex thread with no record of its own refuses the same way, and one whose record holds none starts on the machine's login as before", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a", codex_profile: "c-theirs" });
    await expect(codexProfileLaunchFor(svc as any, CONV_W)).rejects.toBeInstanceOf(CodexProfileLookupError);
    await expect(conversationCodexProfile(svc as any, CONV_W)).rejects.toBeInstanceOf(CodexProfileLookupError);
    expect(memoFiles()).toEqual([]);
    expect(await resolveCodexProfile(svc as any, CONV_W, undefined, undefined, null)).toBeNull();
    expect(memoFiles()).toEqual([]);
  });

  test("a profile the memo holds is kept, and so is a none the memo holds", async () => {
    const svc = boot(storeWith("sync-only"));
    memo("claude-profile-sessions.json", { [CONV_W]: { id: "p-local", model: "m-local", at: Date.now() } });
    memo("codex-profile-sessions.json", { [CONV_W]: null });
    values[`${WORK.url}|${INFO}`] = info({ project_path: "/w/a", claude_profile: "p-theirs", codex_profile: "c-theirs" });
    expect(await conversationClaudeProfile(svc as any, CONV_W)).toEqual({ id: "p-local", model: "m-local" });
    expect(await conversationCodexProfile(svc as any, CONV_W)).toBeNull();
    // A client the memo holds nothing for is the only one that is unknown.
    expect(unknownOf(await svc.getProjectInfo(CONV_W))).toEqual(["opencode"]);
  });

  test("a full server's none is none, as is the default's, and a single server's row carries no marker", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${LAB.url}|${INFO}`] = info({ project_path: "/l/a" });
    expect(await conversationClaudeProfile(svc as any, CONV_L)).toBeNull();
    expect(unknownOf(await svc.getProjectInfo(CONV_L))).toBeUndefined();
    values[`${ME.url}|${INFO}`] = info({ project_path: "/d/a", codex_profile: "c-me" });
    expect(await conversationCodexProfile(svc as any, "conv-default")).toEqual({ id: "c-me" });
    expect(unknownOf(await svc.getProjectInfo("conv-default"))).toBeUndefined();
  });
});
