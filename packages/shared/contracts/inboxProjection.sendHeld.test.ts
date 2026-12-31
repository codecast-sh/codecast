import { describe, expect, test } from "bun:test";
import { deriveLiveAt, inboxEpoch } from "./inboxProjection";
import { placeProjectableRow } from "./inboxPlacement";

// ct-118693: a session stuck at its agent's sign-in had no messages and one
// queued, and read as working for a day.
const EPOCH = inboxEpoch(1_800_000_000_000);
const HOUR = 60 * 60_000;
const HELD = "agy is signed out on this machine (Test Box): run `agy login` there, then restart the session";

const place = (extra: Record<string, any> = {}, asking = false) => {
  const r: any = {
    _id: "s", status: "active", title: "First ask", agent_type: "antigravity", message_count: 0,
    agent_status: "starting", last_heartbeat: EPOCH - 5_000, daemon_alive_until: EPOCH + 60_000,
    has_pending_messages: true, pending_since: EPOCH - 24 * HOUR, person_waiting_since: EPOCH - 24 * HOUR,
    updated_at: EPOCH - 24 * HOUR, send_held: HELD, ...extra,
  };
  return placeProjectableRow({ ...r, ...deriveLiveAt(r, EPOCH) }, asking, EPOCH);
};

describe("a message held on a screen nobody has answered", () => {
  test("a first message files its session under Needs You, whatever its status says", () => {
    for (const agent_status of ["starting", "connected", "resuming", "idle", null]) {
      for (const updated_at of [EPOCH - 10_000, EPOCH - 24 * HOUR]) {
        expect(place({ agent_status, updated_at })).toEqual({ bucket: "needs_input", work_state: "needs_input" });
      }
    }
  });

  test("so does a later one", () => {
    expect(place({ message_count: 12, agent_status: "idle" }).bucket).toBe("needs_input");
    expect(place({ message_count: 12, agent_status: "dormant", thread_state_status: "dormant" }).bucket).toBe("needs_input");
  });

  test("a queued message with no hold is still work in flight", () => {
    expect(place({ send_held: null }).work_state).toBe("working");
  });

  test("a running turn has moved past the screen, and an empty queue holds nothing", () => {
    expect(place({ message_count: 12, agent_status: "working", updated_at: EPOCH - 5_000 }).work_state).toBe("working");
    expect(place({ has_pending_messages: false }).work_state).toBe("idle");
  });

  test("what the person filed stands over it", () => {
    expect(place({ inbox_killed_at: EPOCH - HOUR }).work_state).toBe("idle");
    expect(place({ inbox_snoozed_until: EPOCH + HOUR }).bucket).toBe("snoozed");
    expect(place({ inbox_stashed_at: EPOCH - HOUR }).bucket).toBe("stashed");
  });
});
