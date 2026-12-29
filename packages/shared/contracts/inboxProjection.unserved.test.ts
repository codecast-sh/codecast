import { describe, expect, test } from "bun:test";
import { DORMANT_CLAIM_TTL_MS } from "./agentStatus";
import { classifyWorkState, computeBucketStale, deriveLiveAt, inboxEpoch, isHardBlocked } from "./inboxProjection";
import { MACHINE_WAIT_SHOWN_MS, machineWaits, machineWaitSince } from "./machineWait";
import { genProjectableRows } from "./__fixtures__/inboxProjectionGen";
import { PARKED_WAKE_TTL_MS, placeProjectableRow, rowLiveDeadlines, rowWakeInputs } from "./inboxPlacement";

// ct-116717: one Mac stopped delivering, and every session on it that had
// parked itself became a card in Needs You, because a trigger or a worker's
// report was queued behind it. The machine is the one problem; a session keeps
// what it declared while only machines wait on it.

const EPOCH = inboxEpoch(1_800_000_000_000);
const MIN = 60_000;
const HOUR = 60 * MIN;

type Row = Record<string, any>;
// A session on a machine that stopped delivering: its process reads stopped, a
// scheduled run is queued, and the queue write moved updated_at.
const row = (extra: Row = {}): any => ({
  _id: "s", status: "active", title: "Nightly link checker", message_count: 40,
  agent_status: "stopped", last_heartbeat: EPOCH - 5 * HOUR, daemon_alive_until: EPOCH - 5 * HOUR,
  last_role_is_user: false, has_pending_messages: true, pending_since: EPOCH - 4 * HOUR,
  thread_state_status: "dormant", thread_state_at: EPOCH - 6 * HOUR,
  last_turn_at: EPOCH - 6 * HOUR - MIN, last_turn_origin: "machine",
  last_message_preview: '<scheduled-task title="Check links">', updated_at: EPOCH - 5 * MIN, ...extra,
});
const place = (extra: Row = {}, asking = false, t = EPOCH) => {
  const r = row(extra);
  return placeProjectableRow({ ...r, ...deriveLiveAt(r, t) }, asking, t).bucket;
};
const inputs = (extra: Row = {}) => {
  const r = row(extra);
  const live = deriveLiveAt(r, EPOCH);
  return {
    agentStatus: live.agent_status ?? undefined, isIdle: live.is_idle, awaitingInput: live.awaiting_input,
    hasPending: !!r.has_pending_messages, isUnresponsive: live.is_unresponsive, messageCount: r.message_count,
    declaredStatus: r.thread_state_status, settleVerdict: r.settle_verdict ?? null,
    ...rowWakeInputs(r, { trusted: live.agent_status, raw: r.agent_status }, EPOCH),
  };
};

describe("a session its machine does not serve keeps the state it declared", () => {
  test("only machine messages wait: dormant stays dormant, done stays done", () => {
    for (const agent_status of ["stopped", null, "idle", "hibernated"]) {
      expect(place({ agent_status })).toBe("dormant");
      expect(place({ agent_status, thread_state_status: "done" })).toBe("done");
    }
  });

  test("a queued message landing now does not flash the row through Needs You", () => {
    expect(place({ updated_at: EPOCH - 5_000 })).toBe("dormant");
  });

  test("a machine's delivered turn that never got its answer holds only as long as a bare claim", () => {
    const turn = { has_pending_messages: false, pending_since: undefined, last_role_is_user: true };
    expect(place({ ...turn, last_turn_at: EPOCH - HOUR })).toBe("dormant");
    expect(place({ ...turn, last_turn_at: EPOCH - DORMANT_CLAIM_TTL_MS, thread_state_at: EPOCH - 9 * HOUR })).toBe("needs_input");
  });

  test("whatever a person must answer still files under Needs You", () => {
    expect(place({ thread_state_status: "blocked" })).toBe("needs_input");
    expect(place({ thread_state_status: "working" })).toBe("needs_input");
    // A person's send takes the pin down as it is queued.
    expect(place({ thread_state_status: null, thread_state_at: null })).toBe("needs_input");
    // The agent pinned while a person's message was still queued behind it.
    expect(place({ person_waiting_since: EPOCH - 7 * HOUR })).toBe("needs_input");
    // A person opened the turn after the pin.
    expect(place({ last_turn_at: EPOCH - 5 * HOUR, last_turn_origin: "person" })).toBe("needs_input");
    expect(place({ agent_status: "permission_blocked", last_heartbeat: EPOCH - 5_000 })).toBe("needs_input");
    expect(place({ pending_api_error: true })).toBe("needs_input");
    expect(place({}, true)).toBe("questions");
    // The settle classifier's check on a done claim is untouched.
    expect(place({ thread_state_status: "done", settle_verdict: "needs_input", settle_verdict_at: EPOCH })).toBe("needs_input");
  });

  test("a stopped session with nothing waiting and no wake is still a bare claim", () => {
    expect(place({ has_pending_messages: false })).toBe("needs_input");
  });
});

describe("the hold ends", () => {
  test("72h after the wait began, however many messages arrive meanwhile", () => {
    expect(place({ pending_since: EPOCH - PARKED_WAKE_TTL_MS + MIN })).toBe("dormant");
    expect(place({ pending_since: EPOCH - PARKED_WAKE_TTL_MS, thread_state_at: EPOCH - 90 * HOUR, last_turn_at: EPOCH - 91 * HOUR, updated_at: EPOCH - MIN })).toBe("needs_input");
  });

  test("a session parked for a week is held from when the wait began, not from its pin", () => {
    expect(place({ thread_state_at: EPOCH - 170 * HOUR, last_turn_at: EPOCH - 171 * HOUR, pending_since: EPOCH - HOUR })).toBe("dormant");
  });

  test("a row queued before pending_since existed counts from the session's last turn or pin", () => {
    expect(place({ pending_since: undefined })).toBe("dormant");
    expect(place({ pending_since: undefined, thread_state_at: EPOCH - 90 * HOUR, last_turn_at: EPOCH - 91 * HOUR })).toBe("needs_input");
  });

  test("the end is a shared deadline, so server and replica flip at the same minute", () => {
    const r = row();
    const ends = r.pending_since + PARKED_WAKE_TTL_MS;
    expect(rowLiveDeadlines(r)).toContain(ends);
    const placeAt = (t: number) => placeProjectableRow({ ...r, ...deriveLiveAt(r, t) }, false, t);
    expect(computeBucketStale({ deadlines: rowLiveDeadlines(r), placeAt, current: "dormant" }, EPOCH)).toEqual({ bucket_stale_at: ends, stale_bucket: "needs_input" });
  });
});

describe("the line per machine", () => {
  const on = (deviceId: string, r: Row) => ({ ...r, owner_device_id: deviceId });
  const waitAt = (t: number) => (r: any) => machineWaitSince({ ...r, ...deriveLiveAt(r, t) });

  test("every session the rule keeps out of Needs You is in its machine's count once it has waited 15 minutes, over the generated rows", () => {
    let kept = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const rows = genProjectableRows(seed, 80, EPOCH).map((r) => on("mac", r));
      // A person's waiting message switches the rule off, so this is the placement without it.
      // It also takes a standing session out of hidden, so both sides are placed as ordinary rows.
      const bucketOf = (r: any) => placeProjectableRow({ ...r, anchor_id: undefined }, false, EPOCH).bucket;
      const without = (r: any) => bucketOf({ ...r, person_waiting_since: 1 });
      const heldOut = rows.filter((r: any) => without(r) === "needs_input" && bucketOf(r) !== "needs_input");
      for (const r of heldOut as any[]) expect(machineWaitSince(r), `s${seed} ${r._id}`).not.toBeNull();
      const [line] = machineWaits(rows as any[], (r) => machineWaitSince(r), EPOCH);
      if (!line) continue;
      const counted = new Set(line.rows.map((w) => (w.row as any)._id));
      for (const r of heldOut as any[]) expect(counted.has(r._id), `s${seed} ${r._id}`).toBe(EPOCH - machineWaitSince(r)! >= MACHINE_WAIT_SHOWN_MS);
      kept += heldOut.length;
    }
    expect(kept).toBeGreaterThan(100);
  });

  test("it shows once a wait passes 15 minutes, with the sessions that waited that long, longest first", () => {
    const rows = [on("mac", row({ _id: "new", pending_since: EPOCH - MIN })), on("mac", row({ _id: "next", pending_since: EPOCH - MACHINE_WAIT_SHOWN_MS + 2 })), on("mac", row({ _id: "old", pending_since: EPOCH - MACHINE_WAIT_SHOWN_MS + 1 }))];
    expect(machineWaits(rows, waitAt(EPOCH), EPOCH)).toEqual([]);
    const [line] = machineWaits(rows, waitAt(EPOCH + 1), EPOCH + 1);
    expect(line.rows.map((w) => w.row._id)).toEqual(["old"]);
    expect(machineWaits(rows, waitAt(EPOCH + 2), EPOCH + 2)[0].rows.map((w) => w.row._id)).toEqual(["old", "next"]);
    expect(line.since).toBe(EPOCH - MACHINE_WAIT_SHOWN_MS + 1);
  });

  test("a loaded machine that comes and goes does not flicker it", () => {
    for (const beat of [EPOCH - 1_000, EPOCH - 80_000, EPOCH - 100_000, EPOCH - 5 * HOUR]) {
      const r = on("mac", row({ agent_status: "idle", last_heartbeat: beat, daemon_alive_until: beat + 90_000 }));
      expect(machineWaits([r], waitAt(EPOCH), EPOCH)).toHaveLength(1);
    }
  });

  test("an offline machine reads the same as one that is online and not delivering", () => {
    const offline = on("mac", row({ agent_status: null, last_heartbeat: null, daemon_alive_until: null }));
    const frozen = on("mac", row({ agent_status: "idle", last_heartbeat: EPOCH - 1_000, daemon_alive_until: EPOCH + MIN }));
    expect(machineWaits([offline], waitAt(EPOCH), EPOCH)[0].since).toBe(machineWaits([frozen], waitAt(EPOCH), EPOCH)[0].since);
  });

  test("a session holding its own queue is not its machine's delay", () => {
    const beat = { last_heartbeat: EPOCH - 1_000, daemon_alive_until: EPOCH + MIN, updated_at: EPOCH - 1_000 };
    for (const extra of [{ ...beat, agent_status: "working" }, { ...beat, agent_status: "permission_blocked" }, { pending_api_error: true }, { inbox_killed_at: 1 }, { inbox_dismissed_at: 1 }, { start_queue_key: 1 }, { agent_type: "codecast" }]) {
      expect(waitAt(EPOCH)(row(extra))).toBeNull();
    }
  });
});

test("isHardBlocked agrees with classifyWorkState on every held and unheld row", () => {
  for (const extra of [{}, { thread_state_status: "done" }, { agent_status: null }, { updated_at: EPOCH - 5_000 }]) {
    expect(isHardBlocked(inputs(extra))).toBe(false);
    expect(classifyWorkState(inputs(extra))).not.toBe("needs_input");
  }
  for (const extra of [{ thread_state_status: "blocked" }, { person_waiting_since: EPOCH - 7 * HOUR }, { thread_state_status: null }, { thread_state_status: "done", settle_verdict: "needs_input", settle_verdict_at: EPOCH }]) {
    expect(isHardBlocked(inputs(extra))).toBe(true);
    expect(classifyWorkState(inputs(extra))).toBe("needs_input");
  }
  // A role's standing session behind a frozen machine is not a card either.
  expect(place({ anchor_id: "a1" })).toBe("hidden");
  expect(place({ anchor_id: "a1", thread_state_status: "blocked" })).toBe("needs_input");
});
