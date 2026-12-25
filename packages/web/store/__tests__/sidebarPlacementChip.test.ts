import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { create } from "mutative";
import { action, createLocalFirstStore, type PlatformConfig } from "@platform/engine";
import {
  lastPlacedInbox,
  placedInboxVersion,
  placeInboxRows,
  subscribePlacedInbox,
  railRowPlacement,
  sidebarStatusOf,
  __resetInboxPlacementCacheForTests,
  type InboxSession,
  type PlaceInboxState,
} from "../inboxStore";
import { declaredOfPlacement, threadStateView } from "../../lib/threadState";

// The rule: a pin's status chip agrees with the status section the sidebar drew
// the row in. Section assembly moves rows past their placement (an open ask
// under Questions, a wait the viewer cannot command under Dormant), so the chip
// reads the drawn section, never the bucket alone.

const NOW = 1_800_000_000_000;
const ME = "m".repeat(32);
const RUNNER = "r".repeat(32);
const ASKER = "a".repeat(32);
const THEIRS = "b".repeat(32);

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  nowSpy = spyOn(Date, "now").mockReturnValue(NOW);
  __resetInboxPlacementCacheForTests();
});
afterEach(() => nowSpy.mockRestore());

function session(id: string, extra: Partial<InboxSession>): InboxSession {
  return {
    _id: id, session_id: `s-${id.slice(0, 3)}`, agent_type: "claude_code", status: "active",
    message_count: 8, is_idle: true, has_pending: false, title: `t-${id.slice(0, 1)}`,
    thread_state: "Where this stands", thread_state_at: NOW - 60_000, thread_state_msg_count: 8,
    updated_at: NOW - 60_000, ...extra,
  } as InboxSession;
}

function state(sessions: Record<string, InboxSession>, scope: "mine" | "team", sessionDecisions: Record<string, unknown> = {}): PlaceInboxState {
  return {
    sessions,
    killedShelf: { ids: [] },
    sessionsWithQueuedMessages: new Set(),
    pendingMessages: {},
    clientState: { ui: { inbox_scope: scope, inbox_show_old: true } },
    currentUser: { _id: ME },
    sessionDecisions,
    questionResolutions: {},
    pendingSessionCreates: {},
    blockedReviveRequestedAt: {},
    currentSessionId: null,
    sessionsProjection: {},
    teamInboxIds: new Set(Object.keys(sessions)),
    pending: {},
  } as unknown as PlaceInboxState;
}

describe("sidebarStatusOf: the chip follows the section the sidebar drew", () => {
  it("an open ask files the row under Questions, so a dormant pin shows no chip", () => {
    const asker = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const s = state({ [ASKER]: asker }, "mine", {
      d1: { _id: "d1", conversation_id: ASKER, session_id: "s-asker", question: "Which flow?", options: [{ label: "Ship" }, { label: "Wait" }], blocking: true, status: "pending", created_at: NOW - 30_000 },
    });
    const placed = placeInboxRows(s, { now: NOW });
    expect(placed.questions.map((r) => r._id)).toEqual([ASKER]);
    // On its own the row reads dormant: the ask is an overlay.
    expect(railRowPlacement(asker, NOW).bucket).toBe("dormant");
    expect(sidebarStatusOf(s, asker, NOW)).toBe("blocked");
    expect(threadStateView(asker, 8, NOW, sidebarStatusOf(s, asker, NOW))!.status).toBeNull();
  });

  it("a teammate's wait the viewer cannot command is drawn under Dormant, past its needs_input bucket", () => {
    const theirs = session(THEIRS, { user_id: RUNNER, agent_status: "idle", thread_state_status: "blocked" });
    const s = state({ [THEIRS]: theirs }, "team");
    const placed = placeInboxRows(s, { scope: "team", now: NOW });
    expect(placed.placements.get(THEIRS)?.bucket).toBe("needs_input");
    expect(placed.dormant.map((r) => r._id)).toEqual([THEIRS]);
    expect(sidebarStatusOf(s, theirs, NOW)).toBe("dormant");
    // Its "blocked" pin is not the viewer's to answer: no Needs you chip in a Dormant row.
    expect(threadStateView(theirs, 8, NOW, sidebarStatusOf(s, theirs, NOW))!.status).toBeNull();
  });

  it("a placement past the minute before now is a rail nobody draws (a closed phone drawer): the row reads its own", () => {
    const asker = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const s = state({ [ASKER]: asker }, "mine", {
      d1: { _id: "d1", conversation_id: ASKER, session_id: "s-asker", question: "Which flow?", options: [{ label: "Ship" }], blocking: true, status: "pending", created_at: NOW - 30_000 },
    });
    placeInboxRows(s, { now: NOW });
    expect(sidebarStatusOf(s, asker, NOW + 60_000)).toBe("blocked");
    const later = NOW + 3 * 60_000;
    nowSpy.mockReturnValue(later);
    // The question overlay is gone with the stale placement: what is left is the row's own verdict at `later`.
    expect(sidebarStatusOf(s, asker, later)).toBe(declaredOfPlacement(railRowPlacement(asker, later)));
    expect(lastPlacedInbox(s)?.questions.map((r) => r._id)).toEqual([ASKER]);
  });

  it("while liveness facts are held (waking from sleep, offline) it reads the sidebar's held placement", () => {
    const asker = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const s = { ...state({ [ASKER]: asker }, "mine", {
      d1: { _id: "d1", conversation_id: ASKER, session_id: "s-asker", question: "Which flow?", options: [{ label: "Ship" }], blocking: true, status: "pending", created_at: NOW - 30_000 },
    }), livenessHeldAt: NOW } as PlaceInboxState;
    const later = NOW + 10 * 60_000;
    nowSpy.mockReturnValue(later);
    expect(placeInboxRows(s, { now: later }).questions.map((r) => r._id)).toEqual([ASKER]);
    expect(sidebarStatusOf(s, asker, later)).toBe("blocked");
  });

  it("a surface reading the placement hears each new placement once, after the render that made it", async () => {
    const asker = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const s = state({ [ASKER]: asker }, "mine");
    let heard = 0;
    const off = subscribePlacedInbox(() => { heard++; });
    const before = placedInboxVersion();
    placeInboxRows(s, { now: NOW });
    expect(heard).toBe(0);
    await Promise.resolve();
    expect(heard).toBe(1);
    expect(placedInboxVersion()).toBeGreaterThan(before);
    // The same placement again is no news.
    placeInboxRows(s, { now: NOW });
    await Promise.resolve();
    expect(heard).toBe(1);
    off();
  });

  it("a done session parked on its own live run sleeps, and a person speaking last alone moves it to Done", () => {
    const shipped = session(ASKER, {
      user_id: ME, agent_status: "done", thread_state_status: "done", parked_wake_kind: "run",
      last_heartbeat: NOW - 5_000, daemon_alive_until: NOW + 60_000, last_turn_allows_park: true,
    });
    const s = state({ [ASKER]: shipped }, "mine");
    expect(placeInboxRows(s, { now: NOW }).dormant.map((r) => r._id)).toEqual([ASKER]);
    // Nothing else about the row moves: only who delivered the last turn.
    const asked = { ...s, sessions: { [ASKER]: { ...shipped, last_turn_allows_park: false } } } as PlaceInboxState;
    const placed = placeInboxRows(asked, { now: NOW });
    expect(placed.done.map((r) => r._id)).toEqual([ASKER]);
    expect(placed.dormant).toEqual([]);
  });

  it("a row the sidebar has not drawn reads its own placement", () => {
    const asker = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    expect(sidebarStatusOf(state({ [ASKER]: asker }, "mine"), asker, NOW)).toBe("dormant");
  });

  // jx78b43: the rail moved a Dormant row running its own background command
  // into Working, while the pin's chip read the bucket under it and said Sleeping.
  it("a Dormant row the rail split into Working reads working; one left in Sleeping reads dormant", () => {
    const parked = session(RUNNER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const s = state({ [RUNNER]: parked }, "mine");
    expect(placeInboxRows(s, { now: NOW }).dormant.map((r) => r._id)).toEqual([RUNNER]);
    expect(sidebarStatusOf(s, parked, NOW)).toBe("dormant");
    const split = { ...s, dormantSplitNav: { working: new Set([RUNNER]), shipping: new Set<string>() } };
    expect(sidebarStatusOf(split, parked, NOW)).toBe("working");
    // The dormant pin disagrees with where the row is drawn, so the chip names Working.
    expect(threadStateView(parked, 8, NOW, sidebarStatusOf(split, parked, NOW))!.status).toBeNull();
  });

  it("a lagging coarse clock never rewinds lastPlacedInbox or flickers Needs you back to In progress across the idle grace", async () => {
    const settledAt = NOW - 46_000; // past AGENT_IDLE_GRACE_MS (45s) at NOW, still inside it 16s earlier
    const pinned = session(ASKER, {
      user_id: ME, is_pinned: true, inbox_pinned_at: settledAt - 60_000,
      agent_status: "idle", agent_status_updated_at: settledAt, updated_at: settledAt,
      last_heartbeat: NOW - 5_000, daemon_alive_until: NOW + 60_000,
      thread_state_status: "blocked", thread_state_at: settledAt - 6_000,
    });
    const s = state({ [ASKER]: pinned }, "mine");

    // Sidebar places at Date.now() (past the 45s grace): Needs you.
    const fresh = placeInboxRows(s, { now: NOW });
    expect(fresh.placements.get(ASKER)?.work_state).toBe("needs_input");
    expect(sidebarStatusOf(s, pinned, NOW)).toBe("blocked");
    await Promise.resolve();

    let heard = 0;
    const off = subscribePlacedInbox(() => { heard++; });
    const versionBefore = placedInboxVersion();

    // A lagging caller places at a 16s-old coarse tick (30s after idle, still inside the 45s grace).
    const staleNow = NOW - 16_000;
    const lagging = placeInboxRows(s, { now: staleNow });
    expect(lagging.placements.get(ASKER)?.work_state).toBe("working");
    // The memo and its subscribers stay at the newer placement — no Needs you ↔ In progress flicker.
    await Promise.resolve();
    expect(heard).toBe(0);
    expect(placedInboxVersion()).toBe(versionBefore);
    expect(lastPlacedInbox(s)?.placements.get(ASKER)?.work_state).toBe("needs_input");
    expect(sidebarStatusOf(s, pinned, staleNow)).toBe("blocked");
    expect(sidebarStatusOf(s, pinned, NOW)).toBe("blocked");

    // Engaging livenessHeldAt explicitly holds time back and DOES update the memo.
    const heldState = { ...s, livenessHeldAt: staleNow } as PlaceInboxState;
    expect(placeInboxRows(heldState, { now: NOW }).placements.get(ASKER)?.work_state).toBe("working");
    expect(lastPlacedInbox(heldState)?.placements.get(ASKER)?.work_state).toBe("working");

    // A real store-state change (dataKey moves) still updates the memo even at an earlier `now`.
    placeInboxRows(s, { now: NOW });
    const workingAgain = {
      ...s,
      sessions: { [ASKER]: { ...pinned, agent_status: "working" as const } },
    } as PlaceInboxState;
    expect(placeInboxRows(workingAgain, { now: staleNow }).placements.get(ASKER)?.work_state).toBe("working");
    expect(lastPlacedInbox(workingAgain)?.placements.get(ASKER)?.work_state).toBe("working");
    off();
  });
});

describe("a placement made inside an action outlives its draft", () => {
  // Actions place the inbox over their draft (computeVisualOrder, to advance
  // the selection past a removed row). The memo that placement writes is read
  // after the action ends, when every draft proxy is revoked.
  it("the memo holds plain rows, so sidebarStatusOf reads it after the draft is gone", () => {
    const row = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const base = state({ [ASKER]: row }, "mine");
    create(base, (draft) => {
      placeInboxRows(draft as PlaceInboxState, { now: NOW });
    });
    expect(lastPlacedInbox(base)!.sorted[0]).toBe(row);
    expect(sidebarStatusOf(base, row, NOW)).toBe("dormant");
  });

  // An action's `this` is the engine's same-value watcher wrapped around the
  // draft. current() of the watcher holds its wrappers, not the store's rows,
  // so the memo must be placed over the real draft (currentDraft): the last
  // assertion is what fails without it, whatever the engine does with frozen reads.
  it("places over an action's watched draft and keeps the store's own rows", () => {
    const row = session(ASKER, { user_id: ME, agent_status: "dormant", thread_state_status: "dormant" });
    const browse = Object.freeze({ key: Object.freeze({ value: Object.freeze({ branches: [] }) }) });
    const config = {
      dbName: "place-in-action", dbVersion: 1,
      registry: {
        sessions: { persistence: { kind: "collection", key: "sessions" }, localFirst: true, dispatchTable: { table: "conversations", kind: "collection" } },
        pending: { persistence: { kind: "meta", key: "pending" } },
      },
      syncRegistry: { sessions: { isDelta: true } },
    } as unknown as PlatformConfig;
    let placed: string[] = [];
    const platform = createLocalFirstStore<any>(config, () => ({
      ...state({ [ASKER]: row }, "mine"),
      repoBrowse: browse,
      workspace: { panes: 1 },
      apply: action(function (this: any) {
        this.workspace.panes = 2;
        placed = placeInboxRows(this, { now: NOW }).sorted.map((r) => r._id);
      }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    platform.useStore.getState().apply();
    expect(placed).toEqual([ASKER]);
    expect(platform.useStore.getState().workspace.panes).toBe(2);
    expect(lastPlacedInbox(platform.useStore.getState())!.sorted[0]).toBe(platform.useStore.getState().sessions[ASKER]);
  });
});
