import { describe, expect, test } from "bun:test";
import { deriveLiveAt } from "@codecast/shared/contracts";
import { placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";
import { genProjectableRows, GEN_HOUR } from "@codecast/shared/contracts/__fixtures__/inboxProjectionGen";
import { heartbeatBatch, reapStaleManagedSessions } from "../managedSessions";
import { makeFakeDb } from "../testDb";
import { isFinishedSession, PARK_RETIRE_MS } from "./parkedRetirement";

const NOW = Date.now();
const DONE = { thread_state_status: "done", last_message_role: "assistant" };

function world(conv: Record<string, unknown>, row: Record<string, unknown> = {}, messages: Record<string, unknown>[] = []) {
  const db = makeFakeDb({
    users: [{ _id: "owner" }],
    authSessions: [{ _id: "auth-session", userId: "owner", expirationTime: Date.now() + 60_000 }],
    conversations: [{ _id: "conv", user_id: "owner", session_id: "s", status: "active", ...conv }],
    managed_sessions: [{
      _id: "managed", user_id: "owner", conversation_id: "conv", session_id: "s", agent_status: "hibernated",
      agent_status_updated_at: NOW - 2 * PARK_RETIRE_MS, hibernated_at: NOW - 2 * PARK_RETIRE_MS, last_heartbeat: NOW - 90_000, ...row,
    }],
    messages: messages.map((m, i) => ({ _id: `m${i}`, conversation_id: "conv", timestamp: i, ...m })),
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner|auth-session" }) }, scheduler: { runAfter: async () => {} } };
  return {
    beat: (agent_status = "hibernated") => (heartbeatBatch as any)._handler(ctx, { sessions: [{ session_id: "s", agent_status, client_ts: Date.now() }] }),
    reap: () => (reapStaleManagedSessions as any)._handler(ctx, {}),
    rows: () => db._tables.managed_sessions.length,
  };
}

describe("a parked session's row", () => {
  test.each([
    ["pinned done", DONE],
    ["killed", { inbox_killed_at: 5, inbox_dismissed_at: 5, has_pending_messages: true }],
    ["closed", { inbox_closed_at: 5, inbox_dismissed_at: 5 }],
  ])("goes on its next beat once the session is %s, and the daemon is told", async (_, conv) => {
    const w = world(conv);
    expect(await w.beat()).toEqual({ updated: 0, unknown: ["s"] });
    expect(w.rows()).toBe(0);
  });

  test.each([
    ["waits on a run", { ...DONE, parked_wake_kind: "run" }],
    ["is dormant", { ...DONE, thread_state_status: "dormant" }],
    ["is blocked", { ...DONE, thread_state_status: "blocked" }],
    ["never said where it stands", { last_message_role: "assistant" }],
    ["has a message on the way", { ...DONE, has_pending_messages: true }],
    ["has an unanswered message", { ...DONE, last_message_role: "user" }],
    ["stopped on an API error", { ...DONE, pending_api_error: true }],
    ["failed", { ...DONE, session_error: "no such folder" }],
  ])("keeps beating while the session %s", async (_, conv) => {
    const w = world(conv);
    expect(await w.beat()).toEqual({ updated: 1, unknown: [] });
    expect(w.rows()).toBe(1);
  });

  test("keeps beating while a question is open", async () => {
    const w = world(DONE, {}, [{ role: "assistant", tool_calls: [{ name: "AskUserQuestion" }] }]);
    expect((await w.beat()).unknown).toEqual([]);
  });

  test("stays for its first hour, and a running or waking session's row is never taken", async () => {
    expect((await world(DONE, { hibernated_at: NOW - PARK_RETIRE_MS / 2 }).beat()).unknown).toEqual([]);
    expect((await world(DONE, { agent_status: "idle" }).beat("idle")).unknown).toEqual([]);
    expect((await world(DONE).beat("connected")).unknown).toEqual([]);
  });

  test("goes with the dead rows when its machine is quiet, unless it still waits", async () => {
    const quiet = { last_heartbeat: NOW - 2 * GEN_HOUR };
    expect(await world(DONE, quiet).reap()).toEqual({ deleted: 1, more: false });
    expect(await world({ ...DONE, parked_wake_kind: "run" }, quiet).reap()).toEqual({ deleted: 0, more: false });
  });

  // Losing the row must not move a session to another section of the inbox.
  test("a finished session files the same with and without its row", () => {
    const epoch = NOW;
    let finished = 0;
    for (const generated of genProjectableRows(41, 6_000, epoch)) {
      const conv = { ...generated, thread_state_status: "done", last_message_role: "assistant" } as any;
      conv.updated_at = Math.min(conv.updated_at, epoch - PARK_RETIRE_MS);
      if (!isFinishedSession(conv)) continue;
      finished++;
      const place = (live: Record<string, unknown>) => {
        const base = { ...conv, last_role_is_user: false, auq_open: false, awaiting_input: false, daemon_alive_until: null, last_heartbeat: undefined, agent_status: undefined, agent_status_updated_at: undefined, ...live };
        const { daemon_alive: _d, ...facts } = deriveLiveAt(base, epoch);
        return placeProjectableRow({ ...base, ...facts } as any, false, epoch);
      };
      const parked = { agent_status: "hibernated", agent_status_updated_at: conv.updated_at };
      // Its machine is up (the beat takes the row), then quiet (the reaper does).
      const up = { daemon_alive_until: epoch + 60_000 };
      expect(place(up)).toEqual(place({ ...parked, ...up, last_heartbeat: epoch - 5_000 }));
      expect(place({})).toEqual(place({ ...parked, last_heartbeat: epoch - 2 * GEN_HOUR }));
    }
    expect(finished).toBeGreaterThan(1_000);
  });
});
