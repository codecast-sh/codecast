import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { threadRowId } from "../threadTypes";

// Threads is one list of every workspace's threads, like the decisions in the
// inbox: the store's sweep and its prune treat a personal row, a row of the
// team on screen and a row of another team alike.

const ACTIVE = "teamactive".padEnd(32, "0");
const OTHER = "teamother".padEnd(32, "0");

const row = (kind: string, root: string, team_id: string | undefined, last_activity_at = 10) => ({
  _id: threadRowId(kind as any, root), kind, root_key: root, team_id,
  last_activity_at, last_read_at: 5, updated_at: last_activity_at, unread: 1, for_you: true,
});

describe("Threads across every workspace", () => {
  const owner = {};
  const calls: Array<{ action: string; args: any[] }> = [];

  beforeEach(() => {
    calls.length = 0;
    useInboxStore.setState({
      clientState: { ui: { active_team_id: ACTIVE } },
      pending: {},
      threadUnread: 4,
      threadInbox: {
        [threadRowId("chat", "a")]: row("chat", "a", ACTIVE),
        [threadRowId("task", "o")]: row("task", "o", OTHER),
        [threadRowId("comment", "p")]: row("comment", "p", undefined),
        [threadRowId("page", "pg")]: row("page", "pg", undefined),
      },
    } as any);
    useInboxStore.getState()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return { marked: 1 }; }, { owner });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  it("Mark all read clears every workspace's rows and the badge, and asks the server for the same sweep", () => {
    useInboxStore.getState().markEveryThreadRead("all");
    const s = useInboxStore.getState() as any;
    for (const id in s.threadInbox) expect(s.threadInbox[id].unread).toBe(0);
    expect(s.threadUnread).toBe(0);
    expect(calls).toContainEqual({ action: "markEveryThreadRead", args: ["all"] });
  });

  it("one chip's sweep takes that kind in every workspace and leaves the rest", () => {
    useInboxStore.getState().markEveryThreadRead("task");
    const s = useInboxStore.getState() as any;
    expect(s.threadInbox[threadRowId("task", "o")].unread).toBe(0);
    expect(s.threadInbox[threadRowId("chat", "a")].unread).toBe(1);
    expect(s.threadUnread).toBe(3);
  });

  it("a fresh first page prunes revoked rows in any workspace, never below its window", () => {
    useInboxStore.setState((s: any) => ({
      threadInbox: { ...s.threadInbox, [threadRowId("chat", "old")]: row("chat", "old", OTHER, 1) },
    }) as any);
    // The page kept the team row and the page discussion; it dropped the other
    // team's task and the personal comment inside its window.
    useInboxStore.getState().pruneThreadInbox([threadRowId("chat", "a"), threadRowId("page", "pg")], 5);
    expect(Object.keys((useInboxStore.getState() as any).threadInbox).sort()).toEqual(
      [threadRowId("chat", "a"), threadRowId("chat", "old"), threadRowId("page", "pg")].sort(),
    );
  });
});
