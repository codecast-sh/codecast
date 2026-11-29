import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { computeChipCounts, projectOfFromState, useInboxStore, type InboxSession } from "../inboxStore";
import { _resetViewNavForTests, declareViewNav } from "../viewNav";

// ct-103523: a folder chip counts every active session in that folder (the
// panel's chip counts read pinned/new/needs-input/done/dormant/working whole),
// but clicking it evicts focus against computeVisualOrder, which drops the rows
// of a collapsed status section. When the folder's only session sits in a
// collapsed section, the click finds an empty order and clears
// currentSessionId: the chip said "Banyan 1" and the main pane opened nothing.

const session = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `session-${id}`,
  updated_at: Date.now() - 60_000,
  agent_status_updated_at: Date.now() - 60_000,
  last_role_is_user: false,
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  ...extra,
});

const APP = "jx7ap".padEnd(32, "0");
const BANYAN = "jx7bn".padEnd(32, "0");

const focus = (fields: Record<string, unknown>) => {
  declareViewNav("gesture");
  useInboxStore.setState(fields as any);
  _resetViewNavForTests();
};

function reset() {
  useInboxStore.setState({
    sessions: {}, buckets: {}, bucketAssignments: {}, clientState: {}, collapsedSections: {},
    activeBucketFilter: null, activeProjectFilter: null, activeProjectPath: null, chipFilterExclude: false,
    currentSessionId: null, viewingDismissedId: null, sidePanelSessionId: null, tabs: [], activeTabId: null,
  } as any);
}

describe("clicking a folder chip that shows a count opens a conversation", () => {
  beforeEach(() => {
    useInboxStore.setState({
      ...useInboxStore.getInitialState(),
      sessions: {
        [APP]: session(APP, { title: "App work", project_path: "/Users/me/src/app", git_root: "/Users/me/src/app" }),
        [BANYAN]: session(BANYAN, { title: "Banyan work", project_path: "/Users/me/src/banyan", git_root: "/Users/me/src/banyan" }),
      },
      buckets: {}, bucketAssignments: {}, pending: {}, pendingMessages: {}, pendingSessionCreates: {},
      sessionsWithQueuedMessages: new Set(), liveInboxIds: new Set(),
      activeBucketFilter: null, activeProjectFilter: null, activeProjectPath: null, chipFilterExclude: false,
      currentSessionId: null, viewingDismissedId: null, sidePanelSessionId: null, currentConversation: {},
      clientState: {},
      // The person folded the section the Banyan session sits in.
      collapsedSections: { needs_input: true },
      tabs: [{ id: "t", title: "", path: `/inbox?s=${APP}`, createdAt: 0 }],
      activeTabId: "t",
    } as any);
    focus({ currentSessionId: APP });
  });

  afterEach(reset);

  it("the Banyan chip counts its one session, and clicking it opens that session", () => {
    const s = useInboxStore.getState();
    const { projectCounts } = computeChipCounts(Object.values(s.sessions), {}, projectOfFromState(s));
    expect(projectCounts).toContainEqual(["banyan", 1]);

    useInboxStore.getState().setActiveProjectFilter("banyan", "/Users/me/src/banyan");

    expect(useInboxStore.getState().currentSessionId).toBe(BANYAN);
  });
});
