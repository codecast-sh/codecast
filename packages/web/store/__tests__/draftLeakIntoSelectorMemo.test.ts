import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { declareViewNav } from "../viewNav";
import { lastPlacedInbox, useInboxStore, __resetInboxPlacementCacheForTests, type InboxSession } from "../inboxStore";

// An action that reads the inbox order off its draft (markKilling, snooze,
// stash: the selection advances past the removed row) runs placeInboxRows on
// the draft. The placement memo outlives the action, so it must never keep the
// draft's rows: mutative revokes them at commit and the sidebar's next read of
// the cached placement throws "Cannot perform 'get' on a proxy that has been
// revoked".

const NOW = 1_800_000_000_000;
const ME = "u".repeat(32);
const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);

function row(id: string, extra: Partial<InboxSession> = {}): InboxSession {
  return {
    _id: id, session_id: `s-${id.slice(0, 3)}`, agent_type: "claude_code", user_id: ME, status: "active",
    message_count: 6, is_idle: true, has_pending: false, title: `t-${id.slice(0, 1)}`, updated_at: NOW - 60_000,
    started_at: NOW - 3_600_000, ...extra,
  } as InboxSession;
}

const SECTIONS = ["questions", "pinned", "newSessions", "needsInput", "done", "dormant", "working"] as const;

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  nowSpy = spyOn(Date, "now").mockReturnValue(NOW);
  __resetInboxPlacementCacheForTests();
  declareViewNav("gesture");
  useInboxStore.setState({
    sessions: { [A]: row(A), [B]: row(B), [C]: row(C) },
    currentSessionId: A,
    currentUser: { _id: ME },
    clientState: { ...useInboxStore.getState().clientState, ui: { inbox_scope: "mine", inbox_show_old: true } },
  } as any);
});
afterEach(() => nowSpy.mockRestore());

describe("an action that reads the inbox order off its draft", () => {
  it("leaves the cached placement readable after it commits", () => {
    expect(useInboxStore.getState().currentSessionId).toBe(A);
    useInboxStore.getState().markKilling(A);
    const placed = lastPlacedInbox(useInboxStore.getState(), { focusedId: A });
    expect(placed).not.toBeNull();
    expect(() => SECTIONS.flatMap((k) => placed![k].map((s) => s._id))).not.toThrow();
  });
});

