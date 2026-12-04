// The conversation header's back, on the inbox (QueuePageClient's onBack):
// it returns to the list the person opened the conversation from, the way the
// Modern back control and every detail's close do (hooks/useNavTrail), not to
// the person's own sessions whatever the entry point was. ct-105722: a person
// opened a conversation from the Feed, pressed "Back to all sessions", and had
// to find the Feed again through the rail.
// Run: cd packages/web && bun test --isolate app/inbox/__tests__/inboxBackToEntry.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const React = await import("react");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const ID = "jx7feed0000000000000000000000s01";
const FEED = "/team/activity";
const nav: string[] = [];

const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useMutation: () => async () => null, useQuery: () => undefined, useQueries: () => ({}) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ replace: (p: string) => { nav.push(`replace ${p}`); }, push: (p: string) => { nav.push(`push ${p}`); } }),
  useSearchParams: () => new URLSearchParams(`s=${ID}`),
  usePathname: () => "/inbox",
}));
mock.module("sonner", () => ({ toast: Object.assign(() => {}, { success: () => {}, error: () => {}, warning: () => {} }) }));
mock.module("../../../components/DashboardLayout", () => ({ DashboardLayout: ({ children }: any) => <div data-shell>{children}</div> }));
mock.module("../../../components/FleetBoard", () => ({ FleetBoard: () => <div data-home />, InboxHomeToggle: () => null }));
mock.module("../../../components/ActivityFeed", () => ({ ActivityFeed: () => <div data-home /> }));
mock.module("../../../components/EmptyState", () => ({ EmptyState: () => null }));
mock.module("../../../components/SharePopover", () => ({ SharePopover: () => null }));
mock.module("../../../components/SessionErrorBanner", () => ({ SessionErrorBanner: () => null, SessionResumeBanner: () => null }));
mock.module("../../../components/PlanContextPanel", () => ({ PlanContextPanel: () => null }));
mock.module("../../../components/WorkflowContextPanel", () => ({ WorkflowContextPanel: () => null }));
mock.module("../../../components/TriggerContextPanel", () => ({ TriggerContextPanel: () => null }));
mock.module("../../../components/ConversationPlaceholder", () => ({ ConversationPlaceholder: ({ id }: any) => <div data-placeholder={id} /> }));
const realShortcutsHelp = { ...(await import("../../../components/KeyboardShortcutsHelp")) };
mock.module("../../../components/KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, ShortcutTooltip: ({ children }: any) => children, KeyCap: ({ children }: any) => <kbd>{children}</kbd> }));
mock.module("../../../hooks/useSeedOwnership", () => ({ useSeedOwnership: () => {} }));
const realOrgTree = { ...(await import("../../../hooks/useSyncOrgTree")) };
mock.module("../../../hooks/useSyncOrgTree", () => ({ ...realOrgTree, useSyncOrgTreeFeeder: () => ({ ready: true, missing: false, refused: false, retry: () => {} }) }));
mock.module("../../../hooks/useMissingSessionRow", () => ({ useMissingSessionRow: () => undefined, useMissingSessionLookup: () => ({ row: undefined, failed: false }) }));
mock.module("../../../hooks/useTitlebarHead", () => ({ useTitlebarHead: () => ({ current: null }) }));
mock.module("../../../hooks/useConversationMessages", () => ({
  useConversationMessages: (id: string) => ({
    conversation: { _id: id, messages: [], is_own: true, updated_at: Date.now() },
    hasMoreAbove: false, hasMoreBelow: false, isLoadingOlder: false, isLoadingNewer: false,
    loadOlder: () => {}, loadNewer: () => {}, jumpToStart: () => {}, jumpToEnd: () => {}, jumpToTimestamp: () => {},
    effectiveTargetMessageId: undefined, isJumpingToTarget: false,
  }),
}));
// The header lives in ConversationView, whose back button calls the onBack the
// inbox hands down (Classic's "Back to all sessions"); that hand-off is the
// contract here.
mock.module("../../../components/ConversationDiffLayout", () => ({
  ConversationDiffLayout: (p: any) => (
    <div data-layout={p.conversation._id}>
      {p.onBack && <button type="button" data-cc-conv-back aria-label="Back to all sessions" onClick={p.onBack} />}
    </div>
  ),
}));

const queuePage = await import("../QueuePageClient");
const { useInboxStore } = await import("../../../store/inboxStore");
const { TabParamsCtx, parseTabLocation } = await import("../../../lib/tabParams");
const { recordTrail, _resetTrailForTests } = await import("../../../lib/navTrail");
const { createRoot } = await import("react-dom/client");

const settle = async () => {
  for (let i = 0; i < 40; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, i < 4 ? 0 : 25)); });
    if (i >= 3 && !document.querySelector("[data-placeholder]")) return;
  }
};

test("Back from a conversation opened from the Feed returns to the Feed, not to the person's own sessions", async () => {
  const here = `/inbox?s=${ID}`;
  _resetTrailForTests();
  useInboxStore.setState({
    clientStateInitialized: true,
    showMySessions: false,
    tabs: [{ id: "t1", path: here, title: "", createdAt: 0 }],
    activeTabId: "t1",
    sessions: { [ID]: { _id: ID, title: "Read from the Feed", started_at: 1, updated_at: Date.now(), message_count: 3, is_idle: true, agent_type: "claude_code" } },
  } as any);
  // The tab showed the Feed, then the person opened this conversation from it.
  recordTrail("t1", FEED, "push");
  recordTrail("t1", here, "push");

  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(
    <TabParamsCtx.Provider value={{ tabId: "t1", ...parseTabLocation(here), params: {}, isActive: true, isVisible: true } as any}>
      <queuePage.QueuePageClient />
    </TabParamsCtx.Provider>,
  ));
  await settle();
  await act(async () => { useInboxStore.getState().navigateToSession(ID); useInboxStore.getState().setShowMySessions(false); });
  await settle();

  const back = document.querySelector<HTMLButtonElement>("[data-cc-conv-back]");
  expect(back).not.toBeNull();
  nav.length = 0;
  await act(async () => back!.click());
  await settle();

  const st = useInboxStore.getState() as any;
  const landed = nav.some((n) => n === `push ${FEED}`) || st.tabs.find((t: any) => t.id === st.activeTabId)?.path === FEED;
  // Either the router or the tab moves to the Feed; the own-sessions home is not raised.
  expect({ landedOnFeed: landed, raisedOwnSessions: st.showMySessions }, `navigation after Back: ${JSON.stringify(nav)}`).toEqual({ landedOnFeed: true, raisedOwnSessions: false });
  await act(async () => root.unmount());
}, 120_000);
