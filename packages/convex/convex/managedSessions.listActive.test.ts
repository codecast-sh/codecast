import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { DETAILED_ROWS, NAMED_ROWS, performListActiveSessions } from "./managedSessionsList";

// The /sessions page is the PROCESS/TMUX view, not the inbox. It used to drop
// every killed row, so killing a session from that page made it vanish
// instantly — and a teardown that didn't take left the session invisible on the
// one surface built to catch that, while its tmux and process kept heartbeating.
// The investigation behind this page started at "why are there 41 tmux sessions
// but only ~10 in my sidebar?", so hiding rows here defeats its purpose.

const USER = "u".repeat(31) + "a";
const OTHER = "u".repeat(31) + "b";

function fixtures(convs: Array<Record<string, any>>) {
  const now = Date.now();
  return makeFakeDb({
    managed_sessions: convs.map((c, i) => ({
      _id: `ms${i}`,
      session_id: `sess${i}`,
      conversation_id: c._id,
      user_id: USER,
      pid: 100 + i,
      started_at: now - 60_000,
      last_heartbeat: now,
    })),
    conversations: convs,
    session_metrics: [],
    session_insights: [],
  });
}

describe("listActiveSessions surfaces killed rows", () => {
  test("a killed session is LISTED, not dropped", async () => {
    const db = fixtures([
      { _id: "conv_killed", user_id: USER, title: "Retired", inbox_killed_at: 111 },
    ]);
    const rows = await performListActiveSessions({ db } as any, USER as any);
    expect(rows).toHaveLength(1);
    expect(rows[0].conversation_title).toBe("Retired");
  });

  // The page cannot get this from its listInboxSessions join: computeInbox
  // Sessions applies shouldShowInInbox unconditionally, which drops a
  // killed-and-unpinned row — precisely the rows revealed here. So the marker
  // has to ride the projection or the badge can never render.
  test("the row carries is_killed so the page needs no join", async () => {
    const db = fixtures([
      { _id: "conv_killed", user_id: USER, title: "Retired", inbox_killed_at: 111 },
    ]);
    const rows = await performListActiveSessions({ db } as any, USER as any);
    expect(rows[0].is_killed).toBe(true);
  });

  test("a live session reports is_killed false, not undefined", async () => {
    const db = fixtures([{ _id: "conv_live", user_id: USER, title: "Working" }]);
    const rows = await performListActiveSessions({ db } as any, USER as any);
    expect(rows[0].is_killed).toBe(false);
  });

  // Conversation-less tmux-only rows are listed too; they must not read as killed.
  test("a session with no conversation reports is_killed false", async () => {
    const db = makeFakeDb({
      managed_sessions: [{
        _id: "ms_bare", session_id: "sess_bare", user_id: USER,
        pid: 1, started_at: Date.now(), last_heartbeat: Date.now(),
      }],
      conversations: [], session_metrics: [], session_insights: [],
    });
    const rows = await performListActiveSessions({ db } as any, USER as any);
    expect(rows).toHaveLength(1);
    expect(rows[0].is_killed).toBe(false);
  });

  test("killed and live sessions are listed side by side", async () => {
    const db = fixtures([
      { _id: "conv_killed", user_id: USER, title: "Retired", inbox_killed_at: 111 },
      { _id: "conv_live", user_id: USER, title: "Working" },
    ]);
    const rows = await performListActiveSessions({ db } as any, USER as any);
    expect(rows).toHaveLength(2);
    expect(rows.map((r: any) => r.is_killed).sort()).toEqual([false, true]);
  });

  // The 24h last_heartbeat cutoff stays the ONLY bound on the reveal: a session
  // whose teardown succeeded stops beating and ages out on its own, so killed
  // rows cannot accumulate indefinitely. (The fake db treats .gte as a no-op, so
  // this pins the user scope rather than the cutoff arithmetic.)
  test("the scan stays scoped to the calling user", async () => {
    const db = fixtures([
      { _id: "conv_killed", user_id: USER, title: "Retired", inbox_killed_at: 111 },
    ]);
    const rows = await performListActiveSessions({ db } as any, OTHER as any);
    expect(rows).toHaveLength(0);
  });
});

// Convex fails a query past 4,096 calls: on 2026-12-20 an account with 3,466
// live rows, nearly all parked, could not open /sessions or /resources.
describe("listActiveSessions on an account with thousands of sessions", () => {
  const many = (status: string, count: number, prefix: string) => Array.from({ length: count }, (_, i) => ({
    _id: `${prefix}${i}`, session_id: `${prefix}s${i}`, conversation_id: `${prefix}c${i}`, user_id: USER, pid: 1,
    started_at: 1, last_heartbeat: Date.now() - i, agent_status: status, ...(status === "hibernated" ? { hibernated_at: Date.now() - i } : {}),
  }));
  async function list(rows: any[]) {
    const db = makeFakeDb({ managed_sessions: rows, conversations: rows.map((r) => ({ _id: r.conversation_id, user_id: USER, title: r._id })), session_metrics: [], session_insights: [] });
    let calls = 0;
    const counted = { get: (id: any) => { calls++; return db.get(id); }, query: (t: any) => { calls++; return db.query(t); } };
    return { listed: await performListActiveSessions({ db: counted } as any, USER as any), calls: () => calls };
  }

  test("parked rows cost one call each, and running ones come first", async () => {
    const { listed, calls } = await list([...many("hibernated", 5_000, "p"), ...many("working", 20, "w")]);
    expect(listed).toHaveLength(5_020);
    expect(listed.filter((r: any) => r.agent_status === "working")).toHaveLength(20);
    expect(listed.slice(0, 20).every((r: any) => r.agent_status === "working")).toBe(true);
    expect(listed.filter((r: any) => r.conversation_title)).toHaveLength(NAMED_ROWS);
    expect(calls()).toBeLessThan(NAMED_ROWS + 100);
  });

  test("thousands of running rows stay under the limit", async () => {
    const { listed, calls } = await list(many("working", 3_000, "w"));
    expect(listed).toHaveLength(3_000);
    expect(calls()).toBe(2 + NAMED_ROWS + 2 * DETAILED_ROWS);
  });
});
