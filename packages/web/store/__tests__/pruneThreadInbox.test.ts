import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { threadRowId } from "../threadTypes";

// A fresh first page of threads.listMine reconciles the held rows. Inside the
// page's window, a row the server no longer returns is gone. Below it, the
// page's older_unread names every row still unread down to the scan's floor,
// so a held unread row it leaves out (read on the phone, access revoked)
// stops counting on the sidebar badge instead of holding it up forever.

const TEAM = "teamactive".padEnd(32, "0");

const row = (root: string, at: number, unread: number) => ({
  _id: threadRowId("task", root), kind: "task", root_key: root, team_id: TEAM,
  last_activity_at: at, last_read_at: 0, updated_at: at, unread, for_you: unread > 0,
});

const held = () => useInboxStore.getState().threadInbox as Record<string, any>;

describe("pruneThreadInbox", () => {
  beforeEach(() => {
    useInboxStore.setState({
      threadInbox: {
        [threadRowId("task", "inPage")]: row("inPage", 500, 1),
        [threadRowId("task", "revoked")]: row("revoked", 400, 1),
        [threadRowId("task", "stillUnread")]: row("stillUnread", 200, 2),
        [threadRowId("task", "readElsewhere")]: row("readElsewhere", 150, 1),
        [threadRowId("task", "belowScan")]: row("belowScan", 50, 1),
      },
    } as any);
  });

  it("clears unread on held rows below the page the server no longer names, down to its scan floor", () => {
    useInboxStore.getState().pruneThreadInbox([threadRowId("task", "inPage")], TEAM, 300, {
      ids: [threadRowId("task", "stillUnread")],
      floor: 100,
    });
    expect(held()[threadRowId("task", "inPage")].unread).toBe(1);
    expect(held()[threadRowId("task", "revoked")]).toBeUndefined();
    expect(held()[threadRowId("task", "stillUnread")].unread).toBe(2);
    expect(held()[threadRowId("task", "readElsewhere")]).toMatchObject({ unread: 0, for_you: false });
    // Past the scan the server saw nothing, so nothing there is touched.
    expect(held()[threadRowId("task", "belowScan")].unread).toBe(1);
  });

  it("leaves rows below the page alone when the server sent no unread set", () => {
    useInboxStore.getState().pruneThreadInbox([threadRowId("task", "inPage")], TEAM, 300);
    expect(held()[threadRowId("task", "readElsewhere")].unread).toBe(1);
  });
});
