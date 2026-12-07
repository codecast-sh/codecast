import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { onFreshApiErrorPark, throttleContinueCheck } from "./accountSwitch";
import { THROTTLE_CONTINUE_MAX_ATTEMPTS } from "./ccAccountsShared";
import { classifyApiErrorBanner } from "./inboxFilters";
import { isRecoveryContinueClientId } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";

// ct-106607. A session whose turn died on a temporary failure sits idle until
// a person comes back and presses Retry, which only sends "continue". A
// dropped connection and a burst throttle already get that continue on their
// own (PACED_CONTINUE_KINDS). A server-side failure does not: Claude Code
// retries 5xx/529 itself, and the "API Error: 5xx" banner it writes is the
// give-up, so the session is dead at the prompt and a plain continue is the
// whole fix. Such a banner classifies as "fatal" and no automatic pass
// touches it. A request the API rejected (a 400) fails the same way on every
// retry and must stay for a person.

const SERVER_FAILURES = {
  overloaded: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CTmZ1"}',
  internal: 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"},"request_id":"req_011CTmZ2"}',
};
const REJECTED_REQUEST =
  'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: unexpected `tool_use_id` found in `tool_result` blocks"}}';

function fixture() {
  const now = Date.now();
  // A machine with recovery on: every automatic continue is gated on it.
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_auto_continue: true, cc_auto_switch: false,
    cc_auto_switch_state: {} as any,
  };
  const parked = (id: string, banner: string) => ({
    _id: id, user_id: "users_owner", session_id: `session-${id}`, agent_type: "claude_code",
    owner_device_id: "mac", pending_api_error: true, pending_api_error_kind: classifyApiErrorBanner(banner),
    // Parked five minutes ago: well past the paced continue's first delay.
    pending_api_error_at: now - 5 * 60_000, updated_at: now - 5 * 60_000,
  });
  const tables: Record<string, any[]> = { devices: [device], conversations: [], daemon_commands: [], pending_messages: [] };
  const db = makeFakeDb(tables);
  const scheduled: Array<{ at?: number; delay?: number }> = [];
  const scheduler = {
    async runAt(at: number) { scheduled.push({ at }); },
    async runAfter(delay: number) { scheduled.push({ delay }); },
  };
  const continuesTo = () =>
    db._inserted
      .filter((i: any) => i.table === "pending_messages" && i.doc.content === "continue")
      .map((i: any) => i.doc.conversation_id);
  return { now, device, tables, db, scheduler, scheduled, parked, continuesTo };
}

afterEach(() => setSystemTime());

describe("a turn that died on a temporary server failure is retried without a person (ct-106607)", () => {
  for (const [name, banner] of Object.entries(SERVER_FAILURES)) {
    test(`${name} (${banner.slice(0, 14)}): the park books the paced retry and the retry sends continue`, async () => {
      const f = fixture();
      const conv = f.parked(`conversations_${name}`, banner);
      f.tables.conversations.push(conv);

      expect(conv.pending_api_error_kind).not.toBeNull();
      // The park itself books the automatic retry, as a connection drop does.
      await onFreshApiErrorPark({ db: f.db, scheduler: f.scheduler }, "users_owner" as any, conv.pending_api_error_kind!, conv._id as any);
      expect(f.device.cc_auto_switch_state.throttle_check_at ?? 0).toBeGreaterThan(f.now);

      // And the retry, when it fires, sends the same "continue" Retry would.
      await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner" });
      expect(f.continuesTo()).toEqual([conv._id]);
    });
  }

  test("guard: a request the API rejected (400) is left for a person", async () => {
    const f = fixture();
    const conv = f.parked("conversations_rejected", REJECTED_REQUEST);
    f.tables.conversations.push(conv);
    await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner" });
    expect(f.continuesTo()).toEqual([]);
  });

  test("a server failure that keeps coming back gets exactly the budget of continues, then waits for a person", async () => {
    let now = Date.parse("2026-12-07T10:00:00Z");
    setSystemTime(new Date(now));
    const f = fixture();
    const conv = f.parked("conversations_flapping", SERVER_FAILURES.overloaded) as any;
    f.tables.conversations.push(conv);
    for (let round = 0; round < THROTTLE_CONTINUE_MAX_ATTEMPTS + 4; round++) {
      // Each continue lands and the retried turn dies on the same 529 again.
      conv.pending_api_error_at = now - 2 * 60_000;
      conv.updated_at = now - 2 * 60_000;
      (f.device as any).last_seen = now;
      await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner" });
      for (const m of f.tables.pending_messages) m.status = "delivered";
      // Past the backoff cap, so only the budget can hold a retry back.
      now += 20 * 60_000;
      setSystemTime(new Date(now));
    }
    expect(f.continuesTo().length).toBe(THROTTLE_CONTINUE_MAX_ATTEMPTS);
    // The session is still parked, so its Retry row stays live for the person.
    expect(conv.pending_api_error).toBe(true);
    // And each automatic continue reads as the system's, not the person's.
    for (const i of f.db._inserted.filter((i: any) => i.table === "pending_messages")) {
      expect(isRecoveryContinueClientId(i.doc.client_id)).toBe(true);
    }
  });

  test("guard: a dropped connection is already retried today", async () => {
    const f = fixture();
    const conv = f.parked("conversations_conn", "API Error: Connection error.");
    expect(conv.pending_api_error_kind).toBe("connection");
    f.tables.conversations.push(conv);
    await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner" });
    expect(f.continuesTo()).toEqual([conv._id]);
  });
});
