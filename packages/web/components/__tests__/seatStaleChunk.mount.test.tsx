// ct-108579: a conversation opened from Threads stayed on its loading
// placeholder until the person gave up and went back.
//
// What the replay (rp-38133) shows: the tab booted at 1:24 PM, web deploy
// dp-5096 went live at 1:30 PM, and at 1:47 PM the person opened "Dance tutor"
// from a Threads message. That session is a role's standing session (a seat),
// so the pane renders the role page, whose code is a lazy chunk the old build
// names by its old hash. The pane sat on the conversation placeholder (the
// role page's Suspense fallback) with the title in place for 16s, and no
// reload happened.
//
// Why it can sit there forever: Vite routes the failed chunk import through
// `vite:preloadError`; the stale-chunk guard (lib/chunkReloadGuard.ts) starts
// a reload and cancels the event; Vite then resolves the import with
// undefined, and lazyNamed keeps that suspended on the assumption the page is
// already leaving. When the reload does not land, nothing ever replaces the
// placeholder: no conversation, no error, no way out.
//
// This mounts the real inbox page, the real seat switch, the real org feeder,
// lazyNamed and the real guard, with a fake server that answers every query
// at once. Only the role page's chunk is made to fail the way a deployed-over
// tab's does, and the reload it asks for does not land (jsdom cannot navigate).
// It passes once the seat shows something a person can use (its conversation,
// or an honest error with a way out) before the 16s the person waited.
//
// Run: bun test components/__tests__/seatStaleChunk.mount.test.tsx
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, location: dom.window.location,
  sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const React = await import("react");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const SEAT = "seat0000000000000000000000000000";
const ME = "user0000000000000000000000000000";
const TEAM = "team0000000000000000000000000000";
const ROLE = "role0000000000000000000000000000";
// How long the person in the replay waited before going back.
const GAVE_UP_MS = 16_000;

// The Dance tutor role lives in the personal workspace; Union is active.
const danceRole = { _id: ROLE, short_id: "or-1", name: "Dance tutor", handle: "dance", status: "active", reports_to: { kind: "user", user_id: ME }, scope: [] };
const personalTree = { workspace: { kind: "user", id: ME, name: "Me" }, people: [], roles: [danceRole], anchors: [], roles_only: true };
const teamTree = { workspace: { kind: "team", id: TEAM, name: "Union" }, people: [], roles: [], anchors: [], roles_only: true };
const { getFunctionName } = await import("convex/server");
function answer(name: string, args: any): unknown {
  if (name === "org:roles") return args?.team_id === TEAM ? teamTree : personalTree;
  return undefined;
}
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convexReact,
  useMutation: () => async () => "token",
  useQuery: () => undefined,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any; args: any }>) => {
    const out: Record<string, unknown> = {};
    for (const [k, q] of Object.entries(queries)) out[k] = answer(getFunctionName(q.query), q.args);
    return out;
  },
}));

// The role page's chunk, as a tab built before the deploy imports it: the
// hashed file is gone, so the import fails, and Vite's preload helper hands
// the failure to `vite:preloadError` (vite/dist/node/chunks/node.js,
// handlePreloadError): cancelled, the import resolves with undefined;
// otherwise it rejects.
const staleScopePageImport = () => Promise.resolve().then(() => {
  const err = new TypeError("Failed to fetch dynamically imported module: https://codecast.sh/assets/ScopePage-old.js");
  const e = new dom.window.Event("vite:preloadError", { cancelable: true }) as Event & { payload?: unknown };
  e.payload = err;
  window.dispatchEvent(e);
  if (!e.defaultPrevented) throw err;
  return undefined as any;
});
const realLazyNamed = { ...(await import("../../lib/lazyNamed")) };
mock.module("../../lib/lazyNamed", () => ({
  ...realLazyNamed,
  lazyNamed: (load: () => Promise<any>, name: string) =>
    realLazyNamed.lazyNamed(name === "ScopePageInner" ? staleScopePageImport : load, name as any),
}));

mock.module("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(`s=${SEAT}`),
  usePathname: () => "/inbox",
}));
mock.module("sonner", () => ({ toast: Object.assign(() => {}, { success: () => {}, error: () => {}, warning: () => {} }) }));
mock.module("../DashboardLayout", () => ({ DashboardLayout: ({ children }: any) => <div data-shell>{children}</div> }));
mock.module("../FleetBoard", () => ({ FleetBoard: () => <div data-fleet />, InboxHomeToggle: () => null }));
mock.module("../ActivityFeed", () => ({ ActivityFeed: () => <div data-feed /> }));
mock.module("../EmptyState", () => ({ EmptyState: () => null }));
mock.module("../SharePopover", () => ({ SharePopover: () => null }));
mock.module("../SessionErrorBanner", () => ({ SessionErrorBanner: () => null, SessionResumeBanner: () => null }));
mock.module("../PlanContextPanel", () => ({ PlanContextPanel: () => null }));
mock.module("../WorkflowContextPanel", () => ({ WorkflowContextPanel: () => null }));
mock.module("../TriggerContextPanel", () => ({ TriggerContextPanel: () => null }));
mock.module("../ConversationPlaceholder", () => ({ ConversationPlaceholder: ({ id }: any) => <div data-placeholder={id} /> }));
const realShortcutsHelp = { ...(await import("../KeyboardShortcutsHelp")) };
mock.module("../KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, ShortcutTooltip: ({ children }: any) => children, KeyCap: ({ children }: any) => <kbd>{children}</kbd> }));
mock.module("../../hooks/useSeedOwnership", () => ({ useSeedOwnership: () => {} }));
// The seat as the server hands it over for a link the store does not hold:
// stashed, a role's standing session, no team (the personal workspace).
const seatRow = { _id: SEAT, title: "Dance tutor", started_at: 1, updated_at: Date.now(), message_count: 919, is_idle: true, agent_type: "claude_code", standing_role_id: ROLE, role: { _id: ROLE, name: "Dance tutor", handle: "dance" }, inbox_stashed_at: 1 };
mock.module("../../hooks/useMissingSessionRow", () => ({ useMissingSessionRow: () => seatRow, useMissingSessionLookup: (id: string | null) => ({ row: id ? seatRow : undefined, failed: false }) }));
mock.module("../../hooks/useTitlebarHead", () => ({ useTitlebarHead: () => ({ current: null }) }));
mock.module("../../hooks/useConversationMessages", () => ({
  useConversationMessages: (id: string) => ({
    conversation: { _id: id, messages: [], is_own: true, updated_at: Date.now() },
    hasMoreAbove: false, hasMoreBelow: false, isLoadingOlder: false, isLoadingNewer: false,
    loadOlder: () => {}, loadNewer: () => {}, jumpToStart: () => {}, jumpToEnd: () => {}, jumpToTimestamp: () => {},
    effectiveTargetMessageId: undefined, isJumpingToTarget: false,
  }),
}));
mock.module("../ConversationDiffLayout", () => ({ ConversationDiffLayout: (p: any) => <div data-layout={p.conversation._id} /> }));

const { installStaleChunkReload } = await import("../../lib/chunkReloadGuard");
const queuePage = await import("../../app/inbox/QueuePageClient");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

test("a seat whose role page code was deployed away does not hold the person on the loading placeholder", async () => {
  installStaleChunkReload();
  useInboxStore.setState((s: any) => ({
    clientStateInitialized: true, showMySessions: false, sessions: {}, conversations: {},
    currentUser: { _id: ME, cli_version: "test" },
    clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: TEAM, inbox_home: "feed" } },
    orgTree: teamTree, orgScope: null,
  }) as any);
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<queuePage.QueuePageClient />));
  const usable = () => !!document.querySelector(`[data-layout="${SEAT}"]`) || !!document.querySelector("#root button");
  const started = Date.now();
  while (Date.now() - started < GAVE_UP_MS && (document.querySelector("[data-placeholder]") || !usable())) {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  }
  const placeholder = document.querySelector("[data-placeholder]")?.getAttribute("data-placeholder") ?? null;
  // The org tree had arrived and the session row was in the store: only the role page's code was missing.
  expect((useInboxStore.getState() as any).orgTree?.workspace?.kind).toBe("user");
  expect(useInboxStore.getState().sessions[SEAT]).toBeTruthy();
  expect(placeholder).toBeNull();
  expect(usable()).toBe(true);
  await act(async () => root.unmount());
}, 60_000);
