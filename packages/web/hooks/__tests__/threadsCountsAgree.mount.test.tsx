// The Threads numbers agree by construction: the sidebar badge
// (useThreadUnread), the page head (unreadByChip(...).all) and the new section
// (the visit's fresh cards) all read the one list useThreadsCards builds from
// the store, so a read thread drops out of all three at once.
// Run: bun test hooks/__tests__/threadsCountsAgree.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { arrangeVisit, cardsForChip, newVisit, sortCards, unreadByChip, type ThreadCardModel } from "../../lib/threadCards";
import { threadRowId, type ThreadInboxRow } from "../../store/threadTypes";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let act: typeof import("react").act;
let hooks: typeof import("../useThreadsSync");
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let dom: import("jsdom").JSDOM;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "localStorage"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ act } = await import("react"));
  ({ createRoot } = await import("react-dom/client"));
  hooks = await import("../useThreadsSync");
  ({ useInboxStore } = await import("../../store/inboxStore"));
}, 60_000);
afterAll(() => closeDomWindow(dom));

const VIEWER = "u_viewer";
const owner = {};

function row(kind: ThreadInboxRow["kind"], rootKey: string, over: Partial<ThreadInboxRow> = {}): ThreadInboxRow {
  return {
    _id: threadRowId(kind, rootKey),
    kind,
    root_key: rootKey,
    last_activity_at: 100,
    last_read_at: 50,
    updated_at: 100,
    unread: 0,
    ...over,
  };
}

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: VIEWER, name: "Viewer" },
    clientState: { ui: {} },
    pending: {},
    threadInbox: {
      // Waits on the viewer.
      [threadRowId("comment", "c1:global")]: row("comment", "c1:global", { unread: 2, for_you: true, last_activity_at: 400 }),
      // Unread activity that does not name the viewer: it sits in the new
      // section, so it counts too.
      [threadRowId("task", "t1")]: row("task", "t1", { unread: 1, for_you: false, last_activity_at: 300 }),
      [threadRowId("code", "repo:abc:f.ts:3")]: row("code", "repo:abc:f.ts:3", { unread: 1, last_activity_at: 200 }),
      // Read.
      [threadRowId("task", "t2")]: row("task", "t2", { unread: 0, last_activity_at: 150 }),
      // Another workspace's row: Threads lists every workspace, so it counts.
      [threadRowId("task", "t3")]: row("task", "t3", { unread: 4, team_id: "k_other", last_activity_at: 500 }),
    },
  } as any);
  useInboxStore.getState()._setDispatch(async () => ({}), { owner });
});
afterEach(() => useInboxStore.getState()._clearDispatch(owner));

let seen: { badge: number; cards: ThreadCardModel[] } = { badge: -1, cards: [] };
function Probe() {
  seen = { badge: hooks.useThreadUnread(), cards: hooks.useThreadsCards() };
  return null;
}

/** What the page shows for the default view on a first visit. */
function page(cards: ThreadCardModel[]) {
  const arranged = arrangeVisit(newVisit(), sortCards(cardsForChip(cards, "all", false)));
  return { head: unreadByChip(cards).all, fresh: arranged.fresh.length };
}

test("the badge, the page head and the new section are one number, and a read moves all three", async () => {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(React.createElement(Probe)));

  expect(seen.badge).toBe(4);
  expect(page(seen.cards)).toEqual({ head: 4, fresh: 4 });
  expect(seen.cards.find((c) => c.id === threadRowId("task", "t3"))?.teamId).toBe("k_other");

  await act(async () => useInboxStore.getState().markThreadRead("task", "t1"));
  expect(seen.badge).toBe(3);
  expect(page(seen.cards)).toEqual({ head: 3, fresh: 3 });

  // Mark all read sweeps every workspace's rows, the other team's included.
  await act(async () => useInboxStore.getState().markEveryThreadRead("all"));
  expect(seen.badge).toBe(0);
  expect(page(seen.cards)).toEqual({ head: 0, fresh: 0 });

  await act(async () => root.unmount());
});
