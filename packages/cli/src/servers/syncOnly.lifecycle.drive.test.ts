// What a sync-only server writes on a session's row (a Kill, Stash or Dismiss in
// its inbox, an account pin) never makes this machine stop, reap, park, refuse to
// resurrect or release anything for it. The daemon reads those rows through the
// router (getConversationLifecycle, getProjectInfo, pinForResume,
// isWorktreeShared) and decides in daemon.ts and hibernation.ts, so the real
// router, sync service and those deciders run here, with a full server as the
// control. Only fetch and the websocket are faked.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MANAGED_PREFS_ENV } from "../config/managedPolicy.js";
import { conversationForbidsResurrection, reapPaneEligibility } from "../daemon.js";
import { hibernationRefusalReason, type HibernationCandidate } from "../hibernation.js";
import { reviveRefusal } from "../midWorkRevive.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { createDaemonSync, routedSync } from "./boot.js";
import { writeServerStore, type ServerStore } from "./store.js";

const ME = { url: "https://me.example", token: "tok-me", user: "u-me" };
const WORK = { url: "https://work.example", token: "tok-work", user: "u-work" };
const LAB = { url: "https://lab.example", token: "tok-lab", user: "u-lab" };
const CONV_W = "conv-work-1";
const CONV_L = "conv-lab-1";
const LIFECYCLE = "conversations:getConversationLifecycle";

let dir: string;
let realFetch: typeof fetch;
let sent: Array<{ origin: string; path: string }>;
let values: Record<string, unknown>;
let prevEnv: Record<string, string | undefined>;

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  sent = [];
  values = {};
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    sent.push({ origin: url.origin, path: body.path ?? url.pathname });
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

const asked = (origin: string) => sent.filter((s) => s.origin === origin).map((s) => s.path);
const row = (over: Record<string, unknown>) => ({ status: "active", inbox_killed_at: null, inbox_stashed_at: null, inbox_dismissed_at: null, inbox_closed_at: null, inbox_pinned_at: null, closed: false, has_pending_messages: false, agent_type: "claude_code", loop_state: null, ...over });
// Every one of the server's inbox gestures, written on both servers' rows alike.
const GESTURES: Array<[string, Record<string, unknown>]> = [
  // A real Kill writes both (convex cleanup.ts): the mark and status completed.
  ["Kill", { inbox_killed_at: 1_700_000_000_000, status: "completed" }],
  ["Stash", { inbox_stashed_at: 1_700_000_000_000 }],
  ["Dismiss", { inbox_dismissed_at: 1_700_000_000_000 }],
  ["Close", { inbox_dismissed_at: 1_700_000_000_000, inbox_closed_at: 1_700_000_000_000, closed: true }],
];
// Nothing else keeps the pane: idle for hours, no work, no message, not just resumed.
const IDLE = { agentStatus: "idle" as const, openBackgroundWork: false, pendingMessages: false, deliveryActive: false, subagentsLive: false, targetLocked: false, resumedAgoMs: Number.MAX_SAFE_INTEGER };

describe("a gesture a sync-only server wrote on a session's row", () => {
  for (const [gesture, fields] of GESTURES) {
    test(`${gesture}: the reaper keeps the pane and the lifecycle reads as unknown, while a full server's ${gesture} reaps`, async () => {
      const svc = boot(storeWith("sync-only"));
      values[`${WORK.url}|${LIFECYCLE}`] = row(fields);
      values[`${LAB.url}|${LIFECYCLE}`] = row(fields);
      const held = await svc.getConversationLifecycle(CONV_W, "sess-w");
      expect(held).toMatchObject({ hideStateKnown: false, inboxKilledAt: null, inboxStashedAt: null, inboxDismissedAt: null, inboxClosedAt: null, closed: false, status: fields.status === "completed" ? null : "active", hasPendingMessages: false });
      expect(reapPaneEligibility("stamped", held, IDLE)).toEqual({ eligible: false, reason: "hide-state-unknown" });
      // The control: the same row on a full server is the reaper's to act on, as before.
      const full = await svc.getConversationLifecycle(CONV_L, "sess-l");
      expect(full).toMatchObject({ hideStateKnown: true, source: "lifecycle" });
      const hidden = !!(fields.inbox_killed_at || fields.inbox_stashed_at || fields.inbox_dismissed_at);
      expect(reapPaneEligibility("stamped", full, IDLE)).toEqual(hidden ? { eligible: true, reason: null } : { eligible: false, reason: "inbox-visible" });
    });

    test(`${gesture}: this machine still resurrects and recovers the session, and a full server's ${gesture} still forbids it`, async () => {
      const svc = boot(storeWith("sync-only"));
      values[`${WORK.url}|${LIFECYCLE}`] = row(fields);
      values[`${LAB.url}|${LIFECYCLE}`] = row(fields);
      const forbids = (conv: string, session: string, trust: boolean) => conversationForbidsResurrection(conv, session, "TEST", { trustStatusFallback: trust }, (c, s) => svc.getConversationLifecycle(c, s));
      for (const trust of [true, false]) expect(await forbids(CONV_W, "sess-w", trust), `held, trust=${trust}`).toBe(false);
      const killed = !!(fields.inbox_killed_at || fields.closed);
      expect(await forbids(CONV_L, "sess-l", true)).toBe(killed);
      // The mid-work revive and the turn-claim pass read the same answer: unknown holds them back, never "retired".
      const lifecycle = await svc.getConversationLifecycle(CONV_W, "sess-w");
      expect(reviveRefusal({ lifecycle, interruptedByUser: false, limitParked: false, turnFailed: false })).toBe("lifecycle-unknown");
    });
  }

  test("a hibernation park reads the held answer as degraded, and a full server's as usable", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${LIFECYCLE}`] = row({});
    values[`${LAB.url}|${LIFECYCLE}`] = row({});
    const refusal = (conv: string, session: string) => hibernationRefusalReason(
      { sessionId: session, tmux: `cc-${session}`, conversationId: conv, status: "idle", awakeIdleMs: 9e9, statusDwellMs: 9e9, attachedClients: 0, sharedPane: false, subagentActiveAgoMs: Infinity, resumedAgoMs: Infinity, messagesInFlight: false } as HibernationCandidate,
      { askSidecarMtimeMs: async () => null, transcriptLastRealMs: async () => null, lifecycle: (c, s) => svc.getConversationLifecycle(c, s), canReapPidTree: () => true, deliveryActive: () => false, now: () => Date.now() },
    );
    expect(await refusal(CONV_W, "sess-w")).toBe("lifecycle-degraded");
    expect(await refusal(CONV_L, "sess-l")).toBeNull();
  });

  test("a crash recovers a session whose pane died after a Kill on a sync-only server, and a full server's Kill row still stops it", async () => {
    const svc = boot(storeWith("sync-only"));
    const kill = row({ inbox_killed_at: 1_700_000_000_000, status: "completed" });
    values[`${WORK.url}|${LIFECYCLE}`] = kill;
    values[`${LAB.url}|${LIFECYCLE}`] = kill;
    // handleDeadSession's own call: the heartbeat-health gate, which trusts the status.
    const crash = (conv: string, session: string) => conversationForbidsResurrection(conv, session, "HEARTBEAT-HEALTH", { trustStatusFallback: true }, (c, s) => svc.getConversationLifecycle(c, s));
    expect(await crash(CONV_W, "sess-w")).toBe(false);
    expect(await crash(CONV_L, "sess-l")).toBe(true);
    // A completed status alone on the held row (no mark) is the same unknown.
    values[`${WORK.url}|${LIFECYCLE}`] = row({ status: "completed" });
    expect(await crash(CONV_W, "sess-w")).toBe(false);
  });

  test("the answer is the server's own row less those marks: what it sent about messages, loop and agent is kept, a completed status reads as unknown, and the call went to that server", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${LIFECYCLE}`] = row({ status: "completed", has_pending_messages: true, agent_type: "codex", inbox_pinned_at: 5, loop_state: { armed: true }, inbox_killed_at: 9 });
    expect(await svc.getConversationLifecycle(CONV_W, "sess-w")).toEqual({ status: null, closed: false, hasPendingMessages: true, agentType: "codex", inboxPinnedAt: 5, loopState: { armed: true }, inboxKilledAt: null, inboxStashedAt: null, inboxDismissedAt: null, inboxClosedAt: null, hideStateKnown: false, source: "status-fallback" } as any);
    expect(asked(WORK.url)).toEqual([LIFECYCLE]);
    expect(asked(ME.url)).toEqual([]);
    // A missing conversation stays missing, not an invented row.
    values[`${WORK.url}|${LIFECYCLE}`] = null;
    expect(await svc.getConversationLifecycle(CONV_W)).toBeNull();
  });

  test("a switch to full and back applies to the next read with no restart", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|${LIFECYCLE}`] = row({ inbox_killed_at: 1 });
    expect((await svc.getConversationLifecycle(CONV_W))?.hideStateKnown).toBe(false);
    writeServerStore(storeWith("full"), dir);
    expect(await svc.getConversationLifecycle(CONV_W)).toMatchObject({ hideStateKnown: true, inboxKilledAt: 1 });
    writeServerStore(storeWith("paused"), dir);
    expect((await svc.getConversationLifecycle(CONV_W))?.hideStateKnown).toBe(false);
  });
});

describe("the other rows a sync-only server writes that this machine acts on", () => {
  test("isWorktreeShared answers shared without asking, so no worktree is released for it, and a full server is still asked", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${LAB.url}|cloud:hostSessionsPage`] = { page: [], isDone: true, continueCursor: null };
    expect(await svc.isWorktreeShared(CONV_W, "/w/tree")).toBe(true);
    expect(asked(WORK.url)).toEqual([]);
    await svc.isWorktreeShared(CONV_L, "/l/tree").catch(() => {});
    expect(asked(LAB.url).length).toBeGreaterThan(0);
  });

  test("a resume's account pin from a sync-only server names no account, and its row's cc_account is dropped, while a full server's stands", async () => {
    const svc = boot(storeWith("sync-only"));
    values[`${WORK.url}|accountSwitch:pinForResume`] = { cc_account: "work-acct", cc_account_auto: true };
    values[`${LAB.url}|accountSwitch:pinForResume`] = { cc_account: "lab-acct", cc_account_auto: true };
    values[`${WORK.url}|conversations:getProjectInfo`] = { project_path: "/w/a", cc_account: "work-acct", cc_account_auto: true, claude_profile: "p" };
    values[`${LAB.url}|conversations:getProjectInfo`] = { project_path: "/l/a", cc_account: "lab-acct", cc_account_auto: true };
    expect(await svc.pinForResume(CONV_W)).toBeNull();
    expect(asked(WORK.url)).toEqual([]);
    expect(await svc.pinForResume(CONV_L)).toEqual({ cc_account: "lab-acct", cc_account_auto: true });
    const held = await svc.getProjectInfo(CONV_W);
    expect(held?.cc_account).toBeNull();
    expect(held?.cc_account_auto).toBeUndefined();
    expect(held?.project_path).toBe("/w/a");
    expect(await svc.getProjectInfo(CONV_L)).toMatchObject({ cc_account: "lab-acct", cc_account_auto: true });
  });
});
