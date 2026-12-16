import { describe, expect, test, beforeEach, afterEach, setSystemTime } from "bun:test";
import { chipMatchesSession, useInboxStore, type InboxSession } from "../../store/inboxStore";
import { orderSections, placeSections } from "../../store/__tests__/placeTestHarness";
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

const FILTER = [{ id: "codecast", exclude: false, path: FILTERED_TO }];
const OTHER_ID = "jx7000000000000000000000codecast";

const railRowsOf = (p: ReturnType<typeof placeSections>) => ({ questions: p.questions, pinned: p.pinned, newSessions: p.newSessions, needsInput: p.needsInput, done: p.done, dormant: p.dormant, working: p.working, snoozed: p.snoozed, stashed: p.stashed, dismissed: p.dismissed, subsByParent: p.subsByParent, ownBucketOf: p.ownBucketOf });

// The session on screen, as placement takes it.
let current: string | null = null;

function harnessOpts() {
  const s = useInboxStore.getState();
  const sessions = s.sessions as Record<string, InboxSession>;
  return { sessions, opts: { currentUser: { _id: ME }, currentSessionId: current, stubIds: new Set(Object.keys(sessions)), pendingCreateIds: new Set(Object.keys(s.pendingSessionCreates ?? {})) } };
}

function visibleIds(filtered = true): string[] {
  const { sessions, opts } = harnessOpts();
  const p = placeSections(sessions, new Set(), undefined, opts);
  const chip = chipMatchOf({ projectFilters: filtered ? FILTER : [], bucketByConv: {} });
  const f = filterRail(railRowsOf(p), chip, () => undefined, Date.now());
  return [...f.pinned, ...f.newSessions, ...f.needsInput, ...f.stopped, ...f.done, ...f.dormant, ...f.working].map((r) => r._id);
}

/** The keyboard walk (Ctrl+J/K) under the same filter. */
function walkIds(): string[] {
  const { sessions, opts } = harnessOpts();
  return orderSections(sessions, new Set(), FILTER, undefined, opts).map((r) => r._id);
}

/** The server's row for a session: the person sent a message and the agent is working. */
function serverRow(id: string, sessionId: string, path: string, at = Date.now(), userId = ME) {
  return {
    _id: id, session_id: sessionId, user_id: userId, title: `Session in ${path}`, agent_type: "claude_code",
    project_path: path, git_root: path, message_count: 2, is_idle: false, has_pending: false,
    agent_status: "working", agent_status_updated_at: at, started_at: at - 3_000, updated_at: at, last_heartbeat: at, daemon_alive_until: at + 85_000,
  } as any;
}

/** Starts a session from this window and lands its server row under `id`. */
async function startHere(id: string, opts: { background?: boolean } = {}) {
  const started = useInboxStore.getState().beginOptimisticSession({ agentType: "claude_code", projectPath: STARTED_IN, gitRoot: STARTED_IN, create: async () => id, ...opts });
  expect(await started.ready).toBe(id);
  useInboxStore.getState().syncRecord("sessions", id, serverRow(id, started.stubId, STARTED_IN));
  return started.stubId;
}

describe("a folder filter and a session just started outside it", () => {
  afterEach(() => setSystemTime());
  beforeEach(() => {
    useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, pendingSessionCreates: {}, bucketAssignments: {}, activeBucketFilter: null } as any);
    current = null;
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

  test("stays listed, in the rail and the keyboard walk, while the person is in another session", async () => {
    const id = "jx7000000000000000000000union002";
    await startHere(id);
    useInboxStore.getState().syncRecord("sessions", OTHER_ID, serverRow(OTHER_ID, "other", FILTERED_TO));
    current = OTHER_ID;
    expect(visibleIds()).toEqual(expect.arrayContaining([id, OTHER_ID]));
    expect(walkIds()).toEqual(expect.arrayContaining([id, OTHER_ID]));
  });

  test("a session of the person's that another window or device started stays filtered", () => {
    const id = "jx7000000000000000000000union003";
    useInboxStore.getState().syncRecord("sessions", id, serverRow(id, "elsewhere", STARTED_IN));
    expect(visibleIds(false)).toContain(id);
    expect(visibleIds()).not.toContain(id);
    expect(walkIds()).not.toContain(id);
  });

  test("a teammate's session started just now stays filtered", () => {
    const row = serverRow("jx7000000000000000000000union004", "theirs", STARTED_IN, Date.now(), "users_teammate");
    expect(chipMatchesSession(row, { projectFilters: FILTER, bucketByConv: {} })).toBe(false);
  });

  test("a background start (a Scribe working out of sight) stays filtered", async () => {
    const id = "jx7000000000000000000000union005";
    await startHere(id, { background: true });
    expect(visibleIds(false)).toContain(id);
    expect(visibleIds()).not.toContain(id);
  });

  test("an hour after it started, the session answers to the filter again", async () => {
    const id = "jx7000000000000000000000union006";
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    await startHere(id);
    setSystemTime(new Date(t0 + 59 * 60_000));
    expect(visibleIds()).toContain(id);
    setSystemTime(new Date(t0 + 61 * 60_000));
    useInboxStore.getState().syncRecord("sessions", id, serverRow(id, "x", STARTED_IN));
    expect(visibleIds(false)).toContain(id);
    expect(visibleIds()).not.toContain(id);
  });

  test("a draft left unsent past the hour answers to the filter", () => {
    const stub = "draftunsent0001";
    const old = Date.now() - 61 * 60_000;
    useInboxStore.getState().syncRecord("sessions", stub, { _id: stub, session_id: stub, title: "New Session", project_path: STARTED_IN, git_root: STARTED_IN, agent_type: "claude_code", message_count: 0, is_idle: true, has_pending: false, started_at: old, updated_at: old } as any);
    expect(chipMatchesSession(useInboxStore.getState().sessions[stub] as InboxSession, { projectFilters: FILTER, bucketByConv: {} })).toBe(false);
  });
});
