import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { create } from "mutative";
import {
  placeInboxRows,
  lastPlacedInbox,
  __resetInboxPlacementCacheForTests,
  type InboxSession,
  type PlaceInboxState,
} from "../inboxStore";

// ct-102321: Close and Stash place the inbox inside their action draft
// (hideSessionInDraft -> sessionPastRemoved -> computeVisualOrder ->
// placeInboxRows). Before the stamp the draft's placement key equals the
// sidebar's last one, so the cached placement is refreshed with the draft's
// proxy rows and stored. Once the action commits those proxies are revoked,
// and the next reader of the memo (the sidebar's next placement,
// lastPlacedInbox -> sidebarStatusOf) throws "Cannot perform 'get' on a proxy
// that has been revoked" inside the SessionList error boundary.

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;
const ME = "u".repeat(32);
const id = (c: string) => c.repeat(32);

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  nowSpy = spyOn(Date, "now").mockReturnValue(NOW);
  __resetInboxPlacementCacheForTests();
});
afterEach(() => nowSpy.mockRestore());

function row(key: string, extra: Partial<InboxSession>): InboxSession {
  return {
    _id: id(key), session_id: `s-${key}`, agent_type: "claude_code", user_id: ME, status: "active",
    title: `Session ${key}`, message_count: 6, is_idle: false, has_pending: false,
    is_connected: true, daemon_alive_until: NOW + HOUR, last_heartbeat: NOW - 5_000, updated_at: NOW - MIN,
    ...extra,
  } as InboxSession;
}
function state(rows: InboxSession[]): PlaceInboxState {
  const sessions: Record<string, InboxSession> = {};
  for (const r of rows) sessions[r._id] = r;
  return {
    sessions, sessionsWithQueuedMessages: new Set(), pendingMessages: {},
    clientState: { ui: { inbox_scope: "mine", inbox_show_old: true } },
    currentUser: { _id: ME }, sessionDecisions: {}, questionResolutions: {}, pendingSessionCreates: {},
    blockedReviveRequestedAt: {}, currentSessionId: null, sessionsProjection: {}, teamInboxIds: new Set(), pending: {},
  } as unknown as PlaceInboxState;
}

const rows = () => [
  row("a", { agent_status: "working", agent_status_updated_at: NOW - 10 * MIN, turn_completed_at: NOW - 20 * MIN }),
  row("b", { is_idle: true, agent_status: "done", agent_status_updated_at: NOW - HOUR, turn_completed_at: NOW - HOUR }),
  row("c", { is_idle: true, agent_status: "idle", agent_status_updated_at: NOW - 2 * HOUR }),
];

describe("placing inside an action draft (Close / Stash)", () => {
  it("leaves no revoked draft row in the placement memo after the action commits", () => {
    const st0 = state(rows());
    // The sidebar places the inbox while it renders.
    placeInboxRows(st0, { now: NOW });

    // Close / Stash: the action reads every row through the draft
    // (hideSessionInDraft's Object.values(draft.sessions)) and places the
    // inbox before stamping, to choose the session to show next.
    const st1 = create(st0, (draft: any) => {
      Object.values(draft.sessions);
      placeInboxRows(draft as PlaceInboxState, { now: NOW });
      draft.sessions[id("b")].inbox_stashed_at = NOW;
    });

    // After the commit the sidebar's readers touch the memo again.
    const last = lastPlacedInbox(st0);
    expect(() => last?.sorted.map((s) => s._id)).not.toThrow();
    expect(() => placeInboxRows(st1, { now: NOW })).not.toThrow();
  });
});
