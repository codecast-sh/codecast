// The team feed's own rows: which of the viewer's sessions join the server's
// rows, whose privacy wins when both hold a row, and what the share chip says.
// Run: cd packages/web && bun test lib/__tests__/teamFeedRows.test.ts
import { describe, expect, it } from "bun:test";
import { expireTeammateLiveness, mergeOwnSessionsIntoTeamFeed, teamShareState, TEAMMATE_LIVE_MS, visibleTeamFeedRows } from "../teamFeedRows";
import type { Conversation } from "../../components/ConversationList";

const TEAM = "team1";
const ME = "me";

function row(over: Partial<Conversation>): Conversation {
  return { _id: "x", user_id: "other", started_at: 1, updated_at: 2, duration_ms: 1, is_active: false, author_name: "O", is_own: false, ...over } as Conversation;
}
type S = { _id: string; user_id?: string | null; team_id?: string | null; is_private?: boolean; team_visibility?: string | null; title?: string };
const toConv = (s: S) => row({ _id: s._id, user_id: ME, is_own: true, is_private: s.is_private ?? false, team_visibility: s.team_visibility ?? null, title: s.title });
const merge = (feedRows: Conversation[], sessions: Record<string, S>, keep: (s: S) => boolean = () => true) =>
  mergeOwnSessionsIntoTeamFeed({ feedRows, sessions, teamId: TEAM, viewerId: ME, keep, toConv });

describe("visibleTeamFeedRows", () => {
  const cached = [
    row({ _id: "gone", user_id: "jonathan" }),
    row({ _id: "human", user_id: ME, is_own: true }),
    row({ _id: "head", user_id: ME, acting_user_id: "head", is_own: true }),
    row({ _id: "gone-host", user_id: "jonathan", acting_user_id: "head" }),
  ];

  it("heals pre-removal caches from the current roster without deleting history", () => {
    expect(visibleTeamFeedRows(cached, new Set([ME, "head"]), true).map((r) => r._id)).toEqual(["human", "head"]);
    expect(cached).toHaveLength(4);
    expect(visibleTeamFeedRows(cached, new Set([ME, "jonathan", "head"]), true)).toEqual(cached);
  });

  it("hides a historical role while org is off, even with a stale bot in the roster", () => {
    expect(visibleTeamFeedRows(cached, new Set([ME, "head"]), false).map((r) => r._id)).toEqual(["human"]);
  });

  it("needs the actor as well as its host in the roster", () => {
    expect(visibleTeamFeedRows(cached, new Set([ME]), true).map((r) => r._id)).toEqual(["human"]);
  });

  it("does not treat an unknown or empty roster as permission to show cached rows", () => {
    expect(visibleTeamFeedRows(cached, undefined, true)).toEqual([]);
    expect(visibleTeamFeedRows(cached, new Set(), true)).toEqual([]);
    expect(visibleTeamFeedRows([row({ user_id: undefined })], new Set([ME]), true)).toEqual([]);
  });
});

describe("mergeOwnSessionsIntoTeamFeed", () => {
  it("adds the viewer's private sessions for the team, which the server never sends", () => {
    const out = merge([], { a: { _id: "a", user_id: ME, team_id: TEAM, is_private: true, title: "mine" } });
    expect(out.map((c) => [c._id, c.is_own, c.is_private])).toEqual([["a", true, true]]);
  });

  it("keeps the server's row for a session both sets hold, reading privacy from the inbox cache", () => {
    const feed = row({ _id: "a", user_id: ME, is_own: true, is_private: false, team_visibility: "full", subtitle: "server summary" });
    // Hidden from the session header on another device: the inbox cache knows,
    // the feed cache still holds the row the server stopped serving.
    const out = merge([feed], { a: { _id: "a", user_id: ME, team_id: TEAM, is_private: true } });
    expect(out).toHaveLength(1);
    expect(out[0].subtitle).toBe("server summary");
    expect(out[0].is_private).toBe(true);
    // A row whose privacy agrees comes back by reference, so memos hold.
    const same = merge([feed], { a: { _id: "a", user_id: ME, team_id: TEAM, is_private: false } });
    expect(same[0]).toBe(feed);
  });

  it("prefers the server's team level over the inbox cache's optimistic one", () => {
    const feed = row({ _id: "a", user_id: ME, is_own: true, is_private: false, team_visibility: "summary" });
    const out = merge([feed], { a: { _id: "a", user_id: ME, team_id: TEAM, is_private: false, team_visibility: "full" } });
    expect(out[0].team_visibility).toBe("full");
    const noLocal = merge([feed], { a: { _id: "a", user_id: ME, team_id: TEAM, is_private: false } });
    expect(noLocal[0].team_visibility).toBe("summary");
  });

  it("leaves teammates' rows alone and skips sessions of other teams, other authors, and the keep filter", () => {
    const theirs = row({ _id: "t", user_id: "other", is_own: false });
    const out = merge([theirs], {
      t: { _id: "t", user_id: "other", team_id: TEAM, is_private: false },
      b: { _id: "b", user_id: ME, team_id: "team2", is_private: true },
      c: { _id: "c", user_id: "other", team_id: TEAM, is_private: true },
      d: { _id: "d", user_id: ME, team_id: TEAM, is_private: true, title: "sub" },
      e: { _id: "e", user_id: ME, team_id: TEAM, is_private: false },
    }, (s) => s.title !== "sub");
    expect(out[0]).toBe(theirs);
    expect(out.map((c) => c._id)).toEqual(["t", "e"]);
  });
});

describe("teamShareState", () => {
  const summaryMember = { visibility: "summary" as const };
  it("reads a hidden row as private and a shared row at its own level", () => {
    expect(teamShareState({ is_private: true }, summaryMember)).toEqual({ mode: "private", gated: false });
    expect(teamShareState({ is_private: false, team_visibility: "full" }, summaryMember)).toEqual({ mode: "full", gated: false });
    expect(teamShareState({ is_private: false, team_visibility: "summary" }, { visibility: "full" })).toEqual({ mode: "summary", gated: false });
  });
  it("falls back to the member's level for the team when the row sets none", () => {
    expect(teamShareState({ is_private: false }, summaryMember).mode).toBe("summary");
    expect(teamShareState({ is_private: false }, { visibility: "full" }).mode).toBe("full");
    expect(teamShareState({ is_private: false, team_visibility: "private" }, { visibility: "full" }).mode).toBe("full");
  });
  it("reads the level at the session's start when the membership pins the past", () => {
    const m = { visibility: "full" as const, visibility_history: [{ before: 100, visibility: "summary" as const }] };
    expect(teamShareState({ is_private: false, started_at: 50 }, m).mode).toBe("summary");
    expect(teamShareState({ is_private: false, started_at: 150 }, m).mode).toBe("full");
  });
  it("is gated, and private to the team, under a hidden or activity-only membership", () => {
    expect(teamShareState({ is_private: false, team_visibility: "full" }, { visibility: "hidden" })).toEqual({ mode: "private", gated: true });
    expect(teamShareState({ is_private: false }, { visibility: "activity" })).toEqual({ mode: "private", gated: true });
    // No membership row at all reads at the default level, which is shareable.
    expect(teamShareState({ is_private: false }, null)).toEqual({ mode: "full", gated: false });
  });
});

describe("expireTeammateLiveness", () => {
  const NOW = 10_000_000;
  it("turns off a teammate's live once it has not moved for five minutes", () => {
    const fresh = row({ _id: "fresh", is_active: true, updated_at: NOW - TEAMMATE_LIVE_MS });
    const stale = row({ _id: "stale", is_active: true, updated_at: NOW - TEAMMATE_LIVE_MS - 1 });
    const out = expireTeammateLiveness([fresh, stale], NOW);
    expect(out.map((r) => r.is_active)).toEqual([true, false]);
    expect(out[0]).toBe(fresh);
  });
  it("leaves the viewer's own rows to their own liveness", () => {
    // The server's verdict on an own row also counts a heartbeat-live session
    // that has not written for a while.
    const mine = row({ _id: "mine", is_own: true, is_active: true, updated_at: NOW - 60 * 60_000 });
    expect(expireTeammateLiveness([mine], NOW)[0].is_active).toBe(true);
  });
  it("hands back the same list when nothing is stale", () => {
    const rows = [row({ _id: "a", is_active: true, updated_at: NOW - 1000 }), row({ _id: "b", updated_at: 1 })];
    expect(expireTeammateLiveness(rows, NOW)).toBe(rows);
  });
});
