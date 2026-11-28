import { beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore, type InboxSession } from "../inboxStore";
import { resolveRecentVisits } from "../../lib/recentVisits";

// Opening a session you just created records a visit on its client stub id.
// When the server row supersedes the stub, the visit must follow it, or the
// recents menu keeps a dead "New session" row and never lists the real one.
const STUB = "session-stub-recents";
const REAL = "f".repeat(32);
const OTHER = "a".repeat(32);

function row(id: string, extra: Record<string, unknown> = {}): InboxSession {
  return { _id: id, session_id: STUB, updated_at: 1, agent_type: "claude_code", message_count: 0, is_idle: true, has_pending: false, ...extra } as InboxSession;
}

describe("recents follow a new session from its stub to its server id", () => {
  beforeEach(() => {
    useInboxStore.setState({
      sessions: { [STUB]: row(STUB, { title: "New session" }), [OTHER]: row(OTHER, { title: "Older", message_count: 3 }) },
      conversations: {},
      pending: {},
      currentSessionId: null,
      clientState: {},
      recentVisits: [
        { kind: "session", key: STUB, ts: 2, label: "New session" },
        { kind: "session", key: OTHER, ts: 1 },
      ],
    } as any);
  });

  test("resolveSessionId moves the visit and the untitled server row still shows", () => {
    useInboxStore.getState().resolveSessionId(STUB, REAL);
    const s = useInboxStore.getState();
    expect(s.recentVisits.map((v) => v.key)).toEqual([REAL, OTHER]);
    // The server's blank row arrives with no title yet.
    useInboxStore.setState({ sessions: { ...s.sessions, [REAL]: row(REAL, { title: undefined }) } } as any);
    const rows = resolveRecentVisits(useInboxStore.getState(), 10);
    expect(rows.map((r) => [r.sessionId, r.title])).toEqual([[REAL, "New session"], [OTHER, "Older"]]);
  });

  test("a visit already on the server id is not duplicated", () => {
    useInboxStore.setState({
      recentVisits: [
        { kind: "session", key: STUB, ts: 3 },
        { kind: "session", key: REAL, ts: 2 },
        { kind: "session", key: OTHER, ts: 1 },
      ],
    } as any);
    useInboxStore.getState().resolveSessionId(STUB, REAL);
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([REAL, OTHER]);
  });

  test("a stub id the store no longer holds is dropped", () => {
    useInboxStore.setState({ sessions: { [OTHER]: row(OTHER, { title: "Older", message_count: 3 }) } } as any);
    expect(resolveRecentVisits(useInboxStore.getState(), 10).map((r) => r.sessionId)).toEqual([OTHER]);
  });
});
