import { afterEach, describe, expect, it } from "bun:test";
import { useInboxStore, type InboxSession } from "../inboxStore";

// ct-107238: a person coming back to a session they worked in yesterday has no
// list in the sidebar that holds it by time. The sidebar's "Recent activity"
// view (inbox_view_mode "recent") ranks by last activity, but it lists only the
// sessions still in an active section: one that was stashed, snoozed or closed
// is missing from it, so the person opens and closes every section hunting for
// it. Whatever section a session sits in, the Recent view lists it, newest
// activity first, and the rows it draws are the ones keyboard nav walks.

const HOUR = 60 * 60 * 1000;
const now = Date.now();
const yesterday = now - 24 * HOUR;

// Real-shaped Convex ids: the sidebar places only rows whose id is a server id.
const id = (name: string) => `jx7${name}`.padEnd(32, "0");
const name = (row: InboxSession) => row._id.replace(/^jx7/, "").replace(/0+$/, "");

const session = (key: string, updated_at: number, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id(key),
  session_id: `session-${key}`,
  user_id: "me",
  updated_at,
  started_at: updated_at - HOUR,
  agent_type: "claude_code",
  message_count: 40,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  title: `Session ${key}`,
  ...extra,
});

describe("Recent view lists every earlier session by last activity", () => {
  afterEach(() => {
    useInboxStore.setState({ sessions: {}, clientState: {}, recentFreezeOrder: null, currentUser: null as any });
  });

  it("lists stashed, snoozed and closed sessions beside the active ones, newest first", () => {
    useInboxStore.setState({
      currentUser: { _id: "me" } as any,
      sessions: Object.fromEntries(
        [
          session("active", now - 1 * HOUR),
          session("stashed", yesterday - 1 * HOUR, { inbox_stashed_at: yesterday }),
          session("closed", yesterday - 2 * HOUR, { inbox_killed_at: yesterday - 2 * HOUR }),
          session("snoozed", yesterday - 3 * HOUR, { inbox_snoozed_until: now + 24 * HOUR }),
          session("older", yesterday - 4 * HOUR),
        ].map((row) => [row._id, row]),
      ),
      clientState: { ui: { inbox_view_mode: "recent" } },
      recentFreezeOrder: null,
    });
    const order = useInboxStore.getState().visualOrder().map(name);
    expect(order).toEqual(["active", "stashed", "closed", "snoozed", "older"]);
  });
});
