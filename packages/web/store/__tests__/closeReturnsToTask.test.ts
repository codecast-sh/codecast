import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore, taskLeftFromSession, type InboxSession } from "../inboxStore";
import { startVisitRecorder } from "../../lib/visitRecorder";

// ct-103792 (replay rp-31396, 8:13-8:42): a person opened a task from a link in
// a conversation, came back to the conversation, and pressed Close on it.
// Close moved them on to the next inbox conversation, and getting back to the
// task they had left fifteen seconds earlier took five page changes. Close on
// a conversation the person returned to from a task it opened lands on that
// task; Close anywhere else still walks on through the inbox.

const id = (seed: string) => seed.padEnd(32, "0").slice(0, 32);
const CONV = id("convwithtask");
const NEXT = id("nextininbox");
const TASK_PATH = "/tasks/mh7d657by17eq46bvzrfxwy8t18jt7ht";
const TAB = "tab-1";
const NOW = Date.now();
const owner = Symbol("close-returns-to-task");

const row = (rid: string, extra: Record<string, unknown> = {}) =>
  ({ _id: rid, session_id: `s-${rid}`, title: rid === CONV ? "iOS share extension" : "Image digit comparison", agent_type: "claude_code", message_count: 8, agent_status: "idle", updated_at: NOW - 3_600_000, last_heartbeat: NOW - 1000, ...extra }) as InboxSession;

const initialUser = (useInboxStore.getState() as any).currentUser;
let stopRecorder: () => void = () => {};

function activePath(): string {
  const s = useInboxStore.getState();
  return s.tabs.find((t) => t.id === s.activeTabId)?.path ?? "";
}

function go(path: string) {
  useInboxStore.getState().updateTab(TAB, { path });
}

describe("Close after returning from a task opened in the conversation", () => {
  beforeEach(() => {
    const rows = [row(CONV, { updated_at: NOW - 1000 }), row(NEXT, { updated_at: NOW - 2000 })];
    useInboxStore.setState({
      sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
      conversations: Object.fromEntries(rows.map((r) => [r._id, { ...r }])),
      pending: {},
      recentVisits: [],
      viewingDismissedId: null,
      clientState: {},
      currentUser: initialUser,
      tabs: [{ id: TAB, path: `/inbox?s=${CONV}`, title: "Inbox" }],
      activeTabId: TAB,
    } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
    useInboxStore.getState().setCurrentSession(CONV, "deep-link");
    stopRecorder = startVisitRecorder();
  });

  afterEach(() => {
    stopRecorder();
    useInboxStore.getState()._clearDispatch(owner);
  });

  test("Close lands on the task the person opened from the conversation, not the next conversation", () => {
    // The task link in the conversation, then back to the conversation.
    go(TASK_PATH);
    go(`/inbox?s=${CONV}`);
    useInboxStore.getState().setCurrentSession(CONV, "user");

    useInboxStore.getState().closeSession(CONV);

    expect(useInboxStore.getState().sessions[CONV]?.inbox_closed_at).toBeGreaterThan(0);
    expect(activePath()).toBe(TASK_PATH);
  });

  test("Close on a conversation with no task left behind still walks on to the next inbox conversation", () => {
    useInboxStore.getState().closeSession(CONV);

    expect(useInboxStore.getState().currentSessionId).toBe(NEXT);
    expect(activePath()).toBe(`/inbox?s=${NEXT}`);
  });

  test("the replay sequence gets back to the task in two page changes", () => {
    const pages: string[] = [];
    const stop = useInboxStore.subscribe((st, prev) => {
      const now = st.tabs.find((t) => t.id === st.activeTabId)?.path;
      if (now !== prev.tabs.find((t) => t.id === prev.activeTabId)?.path) pages.push(now ?? "");
    });
    go(TASK_PATH);
    pages.length = 0;
    // Back to the conversation, then Close: two page changes, ending on the task.
    go(`/inbox?s=${CONV}`);
    useInboxStore.getState().closeSession(CONV);
    stop();
    expect(pages.length).toBeLessThanOrEqual(2);
    expect(activePath()).toBe(TASK_PATH);
  });

  test("a task opened from somewhere else does not pull Close back to it", () => {
    go(`/inbox?s=${NEXT}`);
    go(TASK_PATH);
    go(`/inbox?s=${CONV}`);
    useInboxStore.getState().setCurrentSession(CONV, "user");

    expect(taskLeftFromSession(useInboxStore.getState().recentVisits, CONV)).toBeNull();
    useInboxStore.getState().closeSession(CONV);
    expect(activePath()).toBe(`/inbox?s=${NEXT}`);
  });

  test("the way back to the task shows on the conversation until the person goes somewhere else", () => {
    go(TASK_PATH);
    go(`/inbox?s=${CONV}`);
    expect(taskLeftFromSession(useInboxStore.getState().recentVisits, CONV)?.path).toBe(TASK_PATH);

    go(`/inbox?s=${NEXT}`);
    go(`/inbox?s=${CONV}`);
    expect(taskLeftFromSession(useInboxStore.getState().recentVisits, CONV)).toBeNull();
  });
});
