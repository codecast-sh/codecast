// Store fixtures shared by the workbench chip suites (workbench.test.ts,
// workbenchFrozen.test.ts).
import { createWorkspace } from "../workspace";
import { captureWorkbench, type WorkbenchFilter } from "../workbench";
import { useInboxStore, type BucketItem, type InboxSession } from "../inboxStore";
import { _resetViewNavForTests, declareViewNav } from "../viewNav";

export const session = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `session-${id}`,
  // Fresh activity: membership is the shared working-set selection
  // (sync-convergence C4), so rows must sit inside the 30-day recent window
  // for the eviction walk (computeVisualOrder) to see them at all.
  updated_at: Date.now(),
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  title: `Session ${id}`,
  ...extra,
});

// Convex-format ids: the chip predicate's mid-create-stub carve-out means a
// stub-shaped id ("s1") can never be filtered OUT by a label chip — these
// suites are about real rows, so they must wear real-looking ids.
export const S1 = "jx7s1".padEnd(32, "0");
export const S2 = "jx7s2".padEnd(32, "0");

export const bucket = (id: string, name: string): BucketItem => ({ _id: id, name, created_at: 1, updated_at: 1 });

export const withFilter = (filter?: WorkbenchFilter) => captureWorkbench(createWorkspace(), { path: "/inbox", filter });

// The store is a singleton shared across every test FILE in the run, and the
// chip fields feed computeVisualOrder — leaving one set here made unrelated
// suites' dismiss-and-advance find an empty order. Put the view back to neutral.
export function resetChipStore() {
  useInboxStore.setState({
    sessions: {},
    buckets: {},
    bucketAssignments: {},
    clientState: {},
    activeBucketFilter: null,
    activeProjectFilter: null,
    activeProjectPath: null,
    bucketFilterExclude: false, projectFilterExclude: false,
    currentSessionId: null,
    viewingDismissedId: null,
    sidePanelSessionId: null,
    tabs: [],
    activeTabId: null,
  } as any);
}

// Two sessions, S2 labelled "triage" (bucket "mine") and S1 unlabelled, with
// nothing selected: the state the chip-filter and focus-eviction suites start from.
export function seedChipStore() {
  useInboxStore.setState({
    ...useInboxStore.getInitialState(),
    sessions: { [S1]: session(S1), [S2]: session(S2) },
    buckets: { mine: bucket("mine", "triage"), empty: bucket("empty", "shipping") },
    bucketAssignments: { r1: { _id: "r1", conversation_id: S2, bucket_id: "mine", updated_at: 1 } },
    pending: {},
    pendingMessages: {},
    pendingSessionCreates: {},
    sessionsWithQueuedMessages: new Set(),
    liveInboxIds: new Set(),
    tabs: [],
    activeBucketFilter: null,
    activeProjectFilter: null,
    activeProjectPath: null,
    bucketFilterExclude: false, projectFilterExclude: false,
    currentSessionId: null,
    viewingDismissedId: null,
    sidePanelSessionId: null,
    currentConversation: {},
    clientState: {},
  } as any);
}

// currentSessionId is guarded (store/viewNav): a raw seed must declare a
// source or the middleware reverts it.
export function focus(fields: Record<string, unknown>) {
  declareViewNav("gesture");
  useInboxStore.setState(fields as any);
  _resetViewNavForTests();
}
