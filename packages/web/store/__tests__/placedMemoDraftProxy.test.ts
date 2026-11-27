import { afterEach, beforeEach, expect, test } from "bun:test";
import { useInboxStore, lastPlacedInbox, sidebarStatusOf, type InboxSession } from "../inboxStore";

// ct-102296 (eg-5614): a store action that places the inbox from inside its
// draft (snoozeSession -> computeVisualOrder(draft) -> placeInboxRows) must not
// leave the placement memo holding draft proxies. Once the action finishes
// mutative revokes them, and the sidebar's next sidebarStatusOf read threw
// "Cannot perform 'get' on a proxy that has been revoked".
const now = Math.floor(Date.now() / 60_000) * 60_000;
const a = "a".repeat(32);
const b = "b".repeat(32);
const row = (id: string, title: string): InboxSession => ({ _id: id, session_id: `s-${id.slice(0, 4)}`, user_id: "me", status: "active", updated_at: now - 60_000, message_count: 5, is_idle: true, agent_status: "done", title });
const owner = {};
beforeEach(() => useInboxStore.getState()._setDispatch(async () => {}, { owner }));
afterEach(() => useInboxStore.getState()._clearDispatch(owner));

test("a placement made inside an action leaves no revoked proxy for the next sidebar read", () => {
  useInboxStore.setState({ sessions: { [a]: row(a, "A"), [b]: row(b, "B") }, conversations: {}, currentUser: { _id: "me" }, pending: {}, currentSessionId: null, clientState: { ui: {} } } as any);
  useInboxStore.getState().snoozeSession(a, now + 86400_000);

  const state = useInboxStore.getState();
  expect(() => sidebarStatusOf(state, state.sessions[b], now)).not.toThrow();
  const placed = lastPlacedInbox(state, { focusedId: null });
  expect(placed).not.toBeNull();
  expect(() => {
    for (const r of placed!.sorted) void r._id;
    for (const r of Object.values(placed!.visibleSessions)) void r._id;
  }).not.toThrow();
});
