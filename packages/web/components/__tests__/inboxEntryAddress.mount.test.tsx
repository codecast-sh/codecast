// Opening a session from another page (a Priorities row, any link) moves the
// address once, straight to that session (ct-112142). The person reads
// conversation A, goes Back to Priorities, and clicks a row for conversation
// B: the link pushes /conversation/B and the tab mounts the inbox with
// ?s=B. The store still names A as the current session, left from the visit
// before. The inbox must take B from its param without first writing A's
// address: in the field the address went Priorities → A → B on one click.
// The WHOLE inbox page is mounted over the real store; only transports and
// heavy leaves are faked, and every history write is recorded.
// Run: bun test components/__tests__/inboxEntryAddress.mount.test.tsx
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://app.test/priorities?person=&hide=", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  history: dom.window.history,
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

const A = "jx7a59b2vez0ye4t5c1gtcx9t58kwzza"; // read before Back to Priorities
const B = "jx77swd33dnybk09zc9z5htmp58kx427"; // the row picked on Priorities
const env = { qs: "" };

const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useMutation: () => async () => "token", useQuery: () => undefined, useQueries: () => ({}) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(env.qs),
  usePathname: () => "/inbox",
}));
mock.module("sonner", () => ({ toast: Object.assign(() => {}, { success: () => {}, error: () => {}, warning: () => {} }) }));
mock.module("../DashboardLayout", () => ({ DashboardLayout: ({ children }: any) => <div data-shell>{children}</div> }));
mock.module("../FleetBoard", () => ({ FleetBoard: () => <div data-fleet />, InboxHomeToggle: () => null }));
mock.module("../ActivityFeed", () => ({ ActivityFeed: () => <div data-feed /> }));
mock.module("../EmptyState", () => ({ EmptyState: () => null }));
mock.module("../SharePopover", () => ({ SharePopover: () => <button data-share>Share</button> }));
mock.module("../SessionErrorBanner", () => ({ SessionErrorBanner: () => null, SessionResumeBanner: () => null }));
mock.module("../PlanContextPanel", () => ({ PlanContextPanel: () => null }));
mock.module("../WorkflowContextPanel", () => ({ WorkflowContextPanel: () => null }));
mock.module("../TriggerContextPanel", () => ({ TriggerContextPanel: () => null }));
mock.module("../ConversationPlaceholder", () => ({ ConversationPlaceholder: ({ id }: any) => <div data-placeholder={id} /> }));
const realShortcutsHelp = { ...(await import("../KeyboardShortcutsHelp")) };
mock.module("../KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, ShortcutTooltip: ({ children }: any) => children, KeyCap: ({ children }: any) => <kbd>{children}</kbd> }));
mock.module("../../hooks/useSeedOwnership", () => ({ useSeedOwnership: () => {} }));
const realOrgTree = { ...(await import("../../hooks/useSyncOrgTree")) };
mock.module("../../hooks/useSyncOrgTree", () => ({ ...realOrgTree, useSyncOrgTreeFeeder: () => ({ ready: true, missing: false, refused: false, retry: () => {} }) }));
mock.module("../../hooks/useMissingSessionRow", () => ({ useMissingSessionRow: () => undefined, useMissingSessionLookup: () => ({ row: undefined, failed: false }) }));
mock.module("../../hooks/useTitlebarHead", () => ({ useTitlebarHead: () => ({ current: null }) }));
mock.module("../../hooks/useConversationMessages", () => ({
  useConversationMessages: (id: string) => ({
    conversation: { _id: id, messages: [], is_own: true, updated_at: Date.now() },
    hasMoreAbove: false, hasMoreBelow: false, isLoadingOlder: false, isLoadingNewer: false,
    loadOlder: () => {}, loadNewer: () => {}, jumpToStart: () => {}, jumpToEnd: () => {}, jumpToTimestamp: () => {},
    effectiveTargetMessageId: undefined, isJumpingToTarget: false,
  }),
}));
mock.module("../ConversationDiffLayout", () => ({
  ConversationDiffLayout: (p: any) => <div data-layout={p.conversation._id} />,
}));

const queuePage = await import("../../app/inbox/QueuePageClient");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

const row = (id: string) => ({ _id: id, title: id, started_at: 1, updated_at: Date.now(), message_count: 3, is_idle: true, agent_type: "claude_code", is_own: true });

// Every address the page writes, in order.
const writes: string[] = [];
for (const verb of ["pushState", "replaceState"] as const) {
  const real = dom.window.history[verb].bind(dom.window.history);
  (dom.window.history as any)[verb] = (state: unknown, unused: string, url?: string | URL | null) => {
    real(state, unused, url);
    writes.push(`${verb === "pushState" ? "push" : "replace"} ${dom.window.location.pathname}`);
  };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise((r) => setTimeout(r, i < 4 ? 0 : 10)); });
};

test("a session picked from Priorities moves the address straight to it, never through the session read before", async () => {
  // What the visit before left behind: A was open, then Back to Priorities.
  useInboxStore.setState({
    clientStateInitialized: true,
    showMySessions: false,
    sessions: { [A]: row(A), [B]: row(B) } as any,
  } as any);
  useInboxStore.getState().navigateToSession(A);
  expect(useInboxStore.getState().currentSessionId).toBe(A);

  // The row's link pushes B's address (tabNavigate), and the tab mounts the
  // inbox on its ?s=B path.
  dom.window.history.pushState({ tabNav: true }, "", `/conversation/${B}`);
  writes.length = 0;
  env.qs = `s=${B}`;
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<queuePage.QueuePageClient />));
  await settle();

  expect(useInboxStore.getState().currentSessionId).toBe(B);
  expect(dom.window.location.pathname).toBe(`/conversation/${B}`);
  // The address never named A on the way: no detour, no extra entry.
  expect(writes.filter((w) => w.endsWith(A))).toEqual([]);
  expect(writes.filter((w) => w.startsWith("push"))).toEqual([]);
  await act(async () => root.unmount());
}, 120_000);
