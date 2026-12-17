import { describe, expect, it } from "bun:test";
import type { InboxSession } from "../inboxStore";
import { placeSections } from "./placeTestHarness";

// ct-112385: the replica places a session a machine woke after its pin (a
// worker's report, another session's message) the way the server does: the
// pin before that turn holds unless the turn's settle verdict asks. The
// replica row must carry last_turn_origin for that (projectableRowOf).

const T0 = Date.now();
const PIN_AT = T0 - 30 * 60_000;
const session = (over: Partial<InboxSession> = {}): InboxSession => ({
  _id: "m",
  session_id: "sess-m",
  agent_type: "claude_code",
  agent_status: "idle",
  is_idle: true,
  has_pending: false,
  message_count: 40,
  updated_at: PIN_AT + 11 * 60_000,
  agent_status_updated_at: PIN_AT + 11 * 60_000,
  last_role_is_user: false,
  title: "m",
  thread_state_status: "done",
  thread_state_at: PIN_AT,
  last_turn_at: PIN_AT + 10 * 60_000,
  last_turn_origin: "machine",
  ...(over as any),
});
const bucketOf = (s: InboxSession) => placeSections({ [s._id]: s }, new Set()).placements.get(s._id)?.bucket;

describe("a machine-opened turn after the pin, on the web replica", () => {
  it("keeps a done pin", () => {
    expect(bucketOf(session())).toBe("done");
  });
  // jx7csbw (ct-112915): a background task's notification 84ms after the pin,
  // read on a machine clock that runs behind the server's.
  it("keeps a done pin when the machine's clock puts the turn just before the pin", () => {
    expect(bucketOf(session({ last_turn_at: PIN_AT - 300 } as any))).toBe("done");
  });
  it("files Needs You when the turn's settle verdict asks", () => {
    expect(bucketOf(session({ settle_verdict: "needs_input" } as any))).toBe("needs_input");
  });
  it("files Needs You after a person's turn", () => {
    expect(bucketOf(session({ last_turn_origin: "person" } as any))).toBe("needs_input");
  });
});
