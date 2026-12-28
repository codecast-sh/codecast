import { describe, expect, test } from "bun:test";
import { visualOrderSessions, type InboxSession } from "../inboxStore";
import { placeSections } from "./placeTestHarness";
import type { PriorityStanding } from "../priorityOrder";

// Priority and Created keep the order the person chose. Recent still groups
// by the act, and the keyboard walk follows the drawn order.

const NOW = 1_700_000_000_000;
const repliedId = "replied000000000000000000000000";
const blockedId = "blocked000000000000000000000000";
const row = (id: string, extra: Record<string, unknown>): InboxSession => ({
  _id: id,
  user_id: "users_me",
  title: id,
  agent_type: "claude_code",
  agent_status: "idle",
  is_idle: true,
  has_pending: false,
  message_count: 4,
  updated_at: NOW - 120_000,
  agent_status_updated_at: NOW - 120_000,
  ...extra,
} as InboxSession);

const placed = () => placeSections({
  [repliedId]: row(repliedId, { started_at: NOW - 1_000 }),
  [blockedId]: row(blockedId, { started_at: NOW - 80_000, thread_state_status: "blocked", thread_state_at: NOW - 30_000, last_turn_at: NOW - 90_000 }),
}, new Set(), new Set(), { now: NOW, currentUser: { _id: "users_me" } });

const ids = (rows: InboxSession[]) => rows.map((s) => s._id);
const placeOf = (s: InboxSession): PriorityStanding => ({
  rank: s._id === repliedId ? 1 : 5,
  workspace: null,
  shortId: s._id.slice(0, 7),
  title: s.title ?? "",
  own: true,
});

describe("Needs You keeps Priority and Created", () => {
  test("priority draws the higher rank first, and the walk matches", () => {
    const p = placed();
    expect(ids(p.needsInput).sort()).toEqual([blockedId, repliedId].sort());
    const opts = { arrange: { sort: "priority" as const, oldestFirst: false }, priorityPlaceOf: placeOf, now: NOW };
    const drawn = ids(visualOrderSessions(p, undefined, opts));
    const walked = ids(visualOrderSessions(p, undefined, { ...opts, walk: "needsYou" }));
    expect(drawn).toEqual([repliedId, blockedId]);
    expect(walked).toEqual(drawn);
  });

  test("created, newest first, draws the newer row first, and the walk matches", () => {
    const p = placed();
    const opts = { arrange: { sort: "created" as const, oldestFirst: false }, now: NOW };
    const drawn = ids(visualOrderSessions(p, undefined, opts));
    const walked = ids(visualOrderSessions(p, undefined, { ...opts, walk: "needsYou" }));
    expect(drawn).toEqual([repliedId, blockedId]);
    expect(walked).toEqual(drawn);
  });

  test("recent still groups a block ahead of a reply", () => {
    const p = placed();
    const drawn = ids(visualOrderSessions(p, undefined, { arrange: { sort: "recent", oldestFirst: false }, now: NOW }));
    expect(drawn).toEqual([blockedId, repliedId]);
  });
});
