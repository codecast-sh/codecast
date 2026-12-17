import { describe, expect, test } from "bun:test";
import { __resetInboxPlacementCacheForTests, placeInboxRows, type InboxSession } from "../inboxStore";

// A stash of a lead marks the children it takes as riding that stash
// (shared stashRideLeadOf), never with a stash of their own, so they file with
// the lead while it is stashed and come back under it when it returns. A
// per-child stamp left a returned lead's workers as separate Stashed cards
// (ct-112909).
const NOW = Date.now();
const STASH = NOW - 10 * 60_000;
const ME = "u".repeat(32);
const LEAD = "l".repeat(32);
const MATE = "t".repeat(32);
const WORKER = "w".repeat(32);

const row = (id: string, extra: Record<string, unknown>) =>
  ({ _id: id, session_id: `s-${id}`, title: id, agent_type: "claude_code", agent_status: "stopped", is_idle: true, message_count: 8, updated_at: NOW - 5_000, user_id: ME, thread_state_status: "done", ...extra }) as InboxSession;

// An agent-team teammate, and a worker under the owners model (its own inbox
// row, which no rollup rides): the two kinds the stash cascade marks.
const mate = (extra: Record<string, unknown> = {}) => row(MATE, { spawned_by_conversation_id: LEAD, agent_team_name: "team", agent_name: "mate", ...extra });
const worker = (extra: Record<string, unknown> = {}) => row(WORKER, { parent_conversation_id: LEAD, owners_model: true, implicit_owner: ME, ...extra });

const place = (rows: InboxSession[]) => {
  __resetInboxPlacementCacheForTests();
  return placeInboxRows({
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    sessionsWithQueuedMessages: new Set(), pendingMessages: {}, pendingSessionCreates: {}, blockedReviveRequestedAt: {},
    clientState: { ui: { inbox_show_old: true, inbox_scope: "mine" } }, currentUser: { _id: ME }, currentSessionId: null,
  } as any, { now: NOW });
};
const ids = (rs: InboxSession[]) => rs.map((s) => s._id).sort();

describe("children a lead's stash took down ride it", () => {
  test("lead stashed: its children are stashed with it", () => {
    const placed = place([
      row(LEAD, { inbox_stashed_at: STASH, inbox_stash_hidden: true }),
      mate({ inbox_stash_ride: STASH }),
      worker({ inbox_stash_ride: STASH }),
    ]);
    expect(placed.placements.get(MATE)?.bucket).toBe("stashed");
    expect(placed.placements.get(WORKER)?.bucket).toBe("stashed");
  });

  test("lead back: its children leave Stashed and file under it", () => {
    const placed = place([
      row(LEAD, { agent_status: "permission_blocked", is_idle: false, thread_state_status: "blocked" }),
      mate({ inbox_stash_ride: STASH }),
      worker({ inbox_stash_ride: STASH }),
    ]);
    const lead = placed.placements.get(LEAD)!.bucket;
    expect(lead).not.toBe("stashed");
    expect(ids(placed.stashed)).toEqual([]);
    // The teammate rides its lead; the worker files on its own facts.
    expect(placed.placements.get(MATE)?.bucket).toBe(lead);
    expect(placed.placements.get(WORKER)?.bucket).not.toBe("stashed");
  });

  test("a later stash of the lead is a different stash: the old ride does not hold", () => {
    const placed = place([
      row(LEAD, { inbox_stashed_at: STASH + 60_000, inbox_stash_hidden: true }),
      worker({ inbox_stash_ride: STASH }),
    ]);
    expect(placed.placements.get(WORKER)?.bucket).not.toBe("stashed");
  });

  test("a riding child that asks the person stands on its own", () => {
    const placed = place([
      row(LEAD, { inbox_stashed_at: STASH, inbox_stash_hidden: true }),
      worker({ inbox_stash_ride: STASH, agent_status: "permission_blocked", is_idle: false, thread_state_status: "blocked" }),
    ]);
    expect(placed.placements.get(WORKER)?.bucket).toBe("questions");
  });
});
