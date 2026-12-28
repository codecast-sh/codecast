import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { AGENT_IDLE_GRACE_MS, deriveLiveAt, INBOX_PROJECTION_VERSION, inboxEpoch } from "@codecast/shared/contracts";
import {
  placeInboxRows,
  projectReplicaInbox,
  __resetInboxPlacementCacheForTests,
  type InboxSession,
  type PlaceInboxState,
} from "../inboxStore";
import { fleetBandFor } from "../../components/fleetBands";
import { liveFactsOf, sessionLiveAt } from "../../lib/liveness";

// The replica places a row from its replicated FACTS at its own clock
// (ct-47609, sync-convergence C2): the same shared derivation the server ran
// at its epoch, re-run at `now`. So the idle grace, a daemon lapse, a child's
// production ending and the status trust decay all flip locally, with no
// payload and no client-only sweep — and the liveness dot (sessionLiveAt)
// reads the same derivation, so it can never disagree with the bucket.

const S = 1_000;
const MIN = 60 * S;
const H = 60 * MIN;
const NOW = 1_800_000_000_000 + 25_000;
const EPOCH = inboxEpoch(NOW);
const ME = "u".repeat(32);
const A = "a".repeat(32);
const B = "b".repeat(32);

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  nowSpy = spyOn(Date, "now").mockReturnValue(NOW);
  __resetInboxPlacementCacheForTests();
});
afterEach(() => nowSpy.mockRestore());

function row(id: string, extra: Partial<InboxSession>): InboxSession {
  return {
    _id: id, session_id: `s-${id.slice(0, 3)}`, agent_type: "claude_code", user_id: ME, status: "active",
    message_count: 6, is_idle: false, has_pending: false, ...extra,
  } as InboxSession;
}
function state(sessions: Record<string, InboxSession>): PlaceInboxState {
  return {
    sessions,
    sessionsWithQueuedMessages: new Set(),
    pendingMessages: {},
    clientState: { ui: { inbox_scope: "mine", inbox_show_old: true } },
    currentUser: { _id: ME },
    sessionDecisions: {},
    questionResolutions: {},
    pendingSessionCreates: {},
    blockedReviveRequestedAt: {},
    currentSessionId: null,
    sessionsProjection: {},
    teamInboxIds: new Set(),
    pending: {},
  } as unknown as PlaceInboxState;
}
const bucketAt = (s: PlaceInboxState, id: string, now: number) => placeInboxRows(s, { scope: "mine", now }).placements.get(id)?.bucket;
// The fleet reads the same derived is_idle the inbox does. A hand-set false would hide a pin the hold ended.
const bandOf = (s: InboxSession, now = NOW) => {
  const live = deriveLiveAt(liveFactsOf(s), now);
  return fleetBandFor({ ...s, is_idle: live.is_idle, agent_status: live.agent_status }, { queued: new Set(), pendingSendIds: new Set(), now });
};
const replicaBucketAt = (s: PlaceInboxState, id: string, now: number) =>
  projectReplicaInbox(s, { scope: "mine", focusedId: null, epoch: EPOCH, now }).proj.placements.get(id)?.bucket;

describe("live fields re-derive from facts at the replica's clock", () => {
  it("the idle grace flips locally: a just-finished turn is working, then needs input 45s after the status change", () => {
    const finished = row(A, {
      agent_status: "idle", agent_status_updated_at: NOW - 30 * S, updated_at: NOW - 30 * S,
      last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S, last_role_is_user: false,
    });
    const s = state({ [A]: finished });
    const fresh = placeInboxRows(s, { scope: "mine", now: NOW });
    expect(fresh.placements.get(A)?.bucket).toBe("working");
    expect(sessionLiveAt(finished, NOW)).toBe(true);
    const later = placeInboxRows(s, { scope: "mine", now: NOW - 30 * S + AGENT_IDLE_GRACE_MS + S });
    expect(later.placements.get(A)?.bucket).toBe("needs_input");
    expect(sessionLiveAt(finished, NOW - 30 * S + AGENT_IDLE_GRACE_MS + S)).toBe(false);
    // The deadline signature moved, so the memo handed back a new placement.
    expect(later).not.toBe(fresh);
    expect(replicaBucketAt(s, A, NOW)).toBe("working");
    expect(replicaBucketAt(s, A, NOW + MIN)).toBe("needs_input");
  });

  it("a producing child keeps its settled parent working until producing_until, then the parent settles", () => {
    const parent = row(A, {
      agent_status: "idle", agent_status_updated_at: NOW - 10 * MIN, updated_at: NOW - 10 * MIN,
      last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S, last_role_is_user: false, producing_until: NOW + MIN,
    });
    const s = state({ [A]: parent });
    expect(bucketAt(s, A, NOW)).toBe("working");
    // Placement reads the minute epoch, so the parent settles at the first epoch past producing_until.
    expect(bucketAt(s, A, NOW + MIN + S)).toBe("working");
    expect(bucketAt(s, A, EPOCH + 2 * MIN)).toBe("needs_input");
  });

  it("a live process with no status stays working after the transcript goes quiet", () => {
    // Grok stamps a status only when a transcript line syncs. A quiet minute
    // in the middle of a turn is still its turn.
    const quiet = row(A, {
      agent_type: "grok", agent_status: null as any, last_role_is_user: false,
      updated_at: NOW - 2 * MIN, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S,
    });
    expect(bucketAt(state({ [A]: quiet }), A, NOW)).toBe("working");
    expect(sessionLiveAt(quiet, NOW)).toBe(true);
    expect(bandOf(quiet)).toBe("running");
    const dead = row(A, {
      agent_type: "grok", agent_status: null as any, last_role_is_user: false,
      updated_at: NOW - 2 * MIN, last_heartbeat: NOW - 2 * MIN, daemon_alive_until: NOW - 2 * MIN,
    });
    expect(bucketAt(state({ [A]: dead }), A, NOW)).toBe("needs_input");
    const pastCap = { ...quiet, updated_at: NOW - 21 * MIN };
    expect(bucketAt(state({ [A]: pastCap }), A, NOW)).toBe("needs_input");
    const otherDaemon = { ...quiet, last_heartbeat: null, updated_at: NOW - 4 * MIN };
    expect(bucketAt(state({ [A]: otherDaemon }), A, NOW)).toBe("needs_input");
  });

  it("an open question or a blocked pin on that live process still needs you", () => {
    const asking = row(A, {
      agent_status: null as any, awaiting_input: true, last_role_is_user: false,
      updated_at: NOW - 2 * MIN, daemon_alive_until: NOW + 85 * S,
    });
    // An open question is its own bucket; it is still a wait on the person.
    expect(placeInboxRows(state({ [A]: asking }), { scope: "mine", now: NOW }).placements.get(A)).toMatchObject({ bucket: "questions", work_state: "needs_input" });
    const blocked = row(B, {
      agent_type: "grok", agent_status: null as any, thread_state_status: "blocked", last_role_is_user: false,
      updated_at: NOW - 2 * MIN, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S,
    });
    expect(bucketAt(state({ [B]: blocked }), B, NOW)).toBe("needs_input");
    expect(sessionLiveAt(blocked, NOW)).toBe(false);
    const askingNow = row(B, {
      ...blocked, thread_state: "Blocked: needs a prod key before the last check", thread_state_at: NOW - MIN, thread_state_msg_count: 6,
    });
    expect(bandOf(askingNow)).toBe("needsYou");
  });

  it("a turn still in progress stays working over an old pin", () => {
    const going = {
      agent_type: "grok", agent_status: null as any, last_role_is_user: false,
      updated_at: NOW - 10 * S, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S,
    };
    for (const pin of ["dormant", "blocked", "done"] as const) {
      expect(bucketAt(state({ [A]: row(A, { ...going, thread_state_status: pin }) }), A, NOW)).toBe("working");
    }
    const carried = row(A, {
      ...going, thread_state_status: "done", last_turn_origin: "machine",
      thread_state_at: NOW - 30 * MIN, last_turn_at: NOW - 10 * S,
    });
    expect(bucketAt(state({ [A]: carried }), A, NOW)).toBe("working");
    const tool = row(A, {
      agent_type: "grok", agent_status: null as any, last_role_is_user: false, thread_state_status: "dormant",
      updated_at: NOW - 5 * MIN, activity: { at: NOW - 5 * MIN }, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S,
    });
    expect(bucketAt(state({ [A]: tool }), A, NOW)).toBe("working");
    const ended = row(A, {
      agent_type: "grok", agent_status: null as any, last_role_is_user: false, thread_state_status: "done",
      updated_at: NOW - 2 * MIN, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S,
    });
    expect(bucketAt(state({ [A]: ended }), A, NOW)).toBe("done");
    expect(sessionLiveAt(ended, NOW)).toBe(false);
    expect(bandOf(ended)).toBe("finished");
    expect(deriveLiveAt(liveFactsOf(ended), NOW)).toMatchObject({ is_idle: true });
  });

  it("a pin or settle verdict of this turn ends the hold, and an older pin does not", () => {
    const quiet = {
      agent_type: "grok" as const, agent_status: null as any, last_role_is_user: false,
      updated_at: NOW - 2 * MIN, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S,
    };
    // A machine opened this turn over a pin written an hour ago. The pin is not this turn's word.
    const woke = { ...quiet, last_turn_origin: "machine" as const, last_turn_at: NOW - 3 * MIN, thread_state_at: NOW - 60 * MIN };
    for (const pin of ["dormant", "blocked", "done"] as const) {
      const s = row(A, { ...woke, thread_state_status: pin, thread_state: "old", thread_state_msg_count: 6 });
      expect(bucketAt(state({ [A]: s }), A, NOW)).toBe("working");
      expect(sessionLiveAt(s, NOW)).toBe(true);
      expect(bandOf(s)).toBe("running");
    }
    // The same quiet row, with the pin written after the turn opened, leaves Working.
    const fresh = row(A, {
      ...quiet, thread_state_status: "blocked", last_turn_at: NOW - 3 * MIN, thread_state_at: NOW - MIN,
      thread_state: "Blocked: needs a prod key before the last check", thread_state_msg_count: 6,
    });
    expect(bucketAt(state({ [A]: fresh }), A, NOW)).toBe("needs_input");
    expect(sessionLiveAt(fresh, NOW)).toBe(false);
    expect(bandOf(fresh)).toBe("needsYou");
    const delivered = row(A, { ...quiet, settle_verdict: "done" as const });
    expect(bucketAt(state({ [A]: delivered }), A, NOW)).toBe("done");
    expect(sessionLiveAt(delivered, NOW)).toBe(false);
    expect(bandOf(delivered)).toBe("finished");
    // A verdict from the previous turn does not end the hold.
    const stale = deriveLiveAt({ ...liveFactsOf(row(A, quiet)), settle_verdict: "done", settle_verdict_at: NOW - 10 * MIN }, NOW);
    expect(stale).toMatchObject({ is_idle: false });
  });

  it("a daemon lapse turns an unanswered active row unresponsive: working while the daemon vouches, needs input after", () => {
    const unanswered = row(A, { agent_status: null as any, last_role_is_user: true, updated_at: NOW - 2 * MIN, daemon_alive_until: NOW + 30 * S });
    const s = state({ [A]: unanswered });
    const now = placeInboxRows(s, { scope: "mine", now: NOW });
    expect(now.placements.get(A)?.bucket).toBe("working");
    const lapsed = placeInboxRows(s, { scope: "mine", now: NOW + 31 * S });
    expect(lapsed.placements.get(A)).toMatchObject({ bucket: "needs_input", work_state: "needs_input" });
  });

  it("a row with no facts at all settles by the activity grace, like the server's no-status branch", () => {
    const frozen = row(A, { updated_at: NOW - 2 * H });
    const queued = row(B, { updated_at: NOW - 3 * H, has_pending: true, agent_status: "idle" });
    const s = state({ [A]: frozen, [B]: queued });
    expect(bucketAt(s, A, NOW)).toBe("needs_input");
    // Queued work on a daemon nothing vouches for is unresponsive, not working.
    expect(bucketAt(s, B, NOW)).toBe("needs_input");
    expect(sessionLiveAt(frozen, NOW)).toBe(false);
  });

  it("the status trust decay: a 'working' status two hours quiet reads idle and settles, exactly when the server would", () => {
    const quiet = row(A, { agent_status: "working", updated_at: NOW - 2 * H, last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S, last_role_is_user: false });
    const s = state({ [A]: quiet });
    expect(bucketAt(s, A, NOW - 90 * MIN)).toBe("working");
    expect(bucketAt(s, A, NOW)).toBe("needs_input");
  });

  it("a killed row is never live, whatever it still carries", () => {
    const killed = row(A, { agent_status: "working", updated_at: NOW - S, last_heartbeat: NOW - S, daemon_alive_until: NOW + 89 * S, inbox_killed_at: NOW - S });
    expect(sessionLiveAt(killed, NOW)).toBe(false);
    // The shared visibility rule drops an unpinned killed row from the
    // working set, so it has no placement at all; pinned, it files under
    // Pinned with the retired verdict — never Working.
    expect(bucketAt(state({ [A]: killed }), A, NOW)).toBeUndefined();
    __resetInboxPlacementCacheForTests();
    const pinnedKilled = { ...killed, inbox_pinned_at: NOW - S, is_pinned: true };
    expect(placeInboxRows(state({ [A]: pinnedKilled }), { scope: "mine", now: NOW }).placements.get(A)).toMatchObject({ bucket: "pinned", work_state: "idle" });
  });

  it("the payload version still gates only the compare, never rendering", () => {
    expect(INBOX_PROJECTION_VERSION).toBeGreaterThan(0);
  });
});

describe("placement deadline memo", () => {
  it("does not rescan an unchanged collection between actual deadlines", () => {
    let scans = 0;
    const sessions = new Proxy({ [A]: row(A, {
      agent_status: "idle", agent_status_updated_at: NOW - 30 * S, updated_at: NOW - 30 * S,
      last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S, last_role_is_user: false,
    }) }, {
      ownKeys(target) { scans++; return Reflect.ownKeys(target); },
    });
    const s = state(sessions);
    const first = placeInboxRows(s, { now: NOW });
    scans = 0;
    for (let delta = 1; delta <= 20; delta++) {
      expect(placeInboxRows(s, { now: NOW + delta })).toBe(first);
    }
    expect(scans).toBe(0);
    const deadline = NOW - 30 * S + AGENT_IDLE_GRACE_MS;
    expect(bucketAt(s, A, deadline - 1)).toBe("working");
    expect(bucketAt(s, A, deadline)).toBe("needs_input");
    expect(bucketAt(s, A, deadline + 1)).toBe("needs_input");
    expect(scans).toBeGreaterThan(0);
    expect(bucketAt(s, A, NOW)).toBe("working");
  });

  it("invalidates the deadline memo when a row's deadline changes", () => {
    const s = state({ [A]: row(A, {
      agent_status: null as any, last_role_is_user: true,
      updated_at: NOW - 2 * MIN, daemon_alive_until: NOW + 30 * S,
    }) });
    expect(bucketAt(s, A, NOW)).toBe("working");
    const changed = { ...s, sessions: { [A]: { ...s.sessions[A], daemon_alive_until: NOW - S } } };
    expect(bucketAt(changed, A, NOW + 1)).toBe("needs_input");
  });
});

describe("a held liveness feed (livenessHeldAt)", () => {
  it("reads the facts at the moment they were last current, not past it", () => {
    const running = row(A, {
      agent_status: "working", agent_status_updated_at: NOW - MIN, updated_at: NOW - 10 * S,
      last_heartbeat: NOW - 5 * S, daemon_alive_until: NOW + 85 * S, last_role_is_user: true,
    });
    const s = state({ [A]: running });
    const resumed = NOW + 10 * MIN;
    // Ten minutes later on the device clock, with no fresh facts, the daemon reads as gone.
    expect(bucketAt(s, A, NOW)).toBe("working");
    expect(bucketAt(s, A, resumed)).toBe("needs_input");
    // Held at the moment the facts were last current, the row stays where it was.
    expect(bucketAt({ ...s, livenessHeldAt: NOW }, A, resumed)).toBe("working");
  });
});
