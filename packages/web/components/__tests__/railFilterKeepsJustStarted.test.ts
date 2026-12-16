import { describe, expect, test, beforeEach } from "bun:test";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { placeSections } from "../../store/__tests__/placeTestHarness";
import { chipMatchOf, filterRail } from "../railCards";

// ct-112408: with the sidebar filtered to one folder, a person started a
// session in another folder, moved on, and could not find it until they
// cleared the filter. A session started from this window stays in the rail
// under a filter that excludes its folder, also after the server's row
// replaces the local stub.

const ME = "users_me";
const REAL_ID = "jx7000000000000000000000000union";
const FILTERED_TO = "/Users/me/src/codecast";
const STARTED_IN = "/Users/me/src/union";

const railRowsOf = (p: ReturnType<typeof placeSections>) => ({ questions: p.questions, pinned: p.pinned, newSessions: p.newSessions, needsInput: p.needsInput, done: p.done, dormant: p.dormant, working: p.working, snoozed: p.snoozed, stashed: p.stashed, dismissed: p.dismissed, subsByParent: p.subsByParent, ownBucketOf: p.ownBucketOf });

function visibleIds(filtered = true): string[] {
  const s = useInboxStore.getState();
  const sessions = s.sessions as Record<string, InboxSession>;
  const p = placeSections(sessions, new Set(), undefined, { currentUser: { _id: ME }, stubIds: new Set(Object.keys(sessions)), pendingCreateIds: new Set(Object.keys(s.pendingSessionCreates ?? {})) });
  const chip = chipMatchOf({ projectFilters: filtered ? [{ id: "codecast", exclude: false, path: FILTERED_TO }] : [], bucketByConv: {} });
  const f = filterRail(railRowsOf(p), chip, () => undefined, Date.now());
  return [...f.pinned, ...f.newSessions, ...f.needsInput, ...f.stopped, ...f.done, ...f.dormant, ...f.working].map((r) => r._id);
}

describe("a folder filter and a session just started outside it", () => {
  beforeEach(() => {
    useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, pendingSessionCreates: {}, bucketAssignments: {}, activeBucketFilter: null } as any);
    (useInboxStore.getState() as any)._setDispatch(() => Promise.resolve(undefined));
  });

  test("stays listed after the server's row replaces the stub", async () => {
    const store = useInboxStore.getState();
    const started = store.beginOptimisticSession({ agentType: "claude_code", projectPath: STARTED_IN, gitRoot: STARTED_IN, create: async () => REAL_ID });
    // While it is a local stub the filter already lets it through.
    expect(visibleIds()).toContain(started.stubId);

    expect(await started.ready).toBe(REAL_ID);
    const now = Date.now();
    // The server's row arrives: the person sent a message and the agent is working.
    useInboxStore.getState().syncRecord("sessions", REAL_ID, {
      _id: REAL_ID, session_id: started.stubId, user_id: ME, title: "Union process customer flow", agent_type: "claude_code",
      project_path: STARTED_IN, git_root: STARTED_IN, message_count: 2, is_idle: false, has_pending: false,
      agent_status: "working", agent_status_updated_at: now, started_at: now - 3_000, updated_at: now, last_heartbeat: now, daemon_alive_until: now + 85_000,
    } as any);
    expect(Object.keys(useInboxStore.getState().sessions)).toEqual([REAL_ID]);
    // With no filter it is listed, so only the filter can hide it below.
    expect(visibleIds(false)).toContain(REAL_ID);

    expect(visibleIds()).toContain(REAL_ID);
  });
});
