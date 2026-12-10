// Probe: a hidden standing session of the PERSONAL workspace, opened by link
// (/inbox?s=<id>) while a team workspace is active, with the real org feeder
// and a fake server that answers every query at once.
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, location: dom.window.location,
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
const env = { qs: `s=${SEAT}` };
const asked: string[] = [];

const danceRole = { _id: ROLE, short_id: "or-1", name: "Dance tutor", handle: "dance", status: "active", reports_to: { kind: "user", user_id: ME }, scope: [] };
const personalTree = { workspace: { kind: "user", id: ME, name: "Me" }, people: [], roles: [danceRole], anchors: [], roles_only: true };
const teamTree = { workspace: { kind: "team", id: TEAM, name: "Union" }, people: [], roles: [], anchors: [], roles_only: true };
const { getFunctionName } = await import("convex/server");
function answer(name: string, args: any): unknown {
  if (name === "org:roles") return args?.team_id === TEAM ? teamTree : !args?.team_id ? personalTree : null;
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
    for (const [k, q] of Object.entries(queries)) {
      const name = getFunctionName(q.query);
      asked.push(`${name} ${JSON.stringify(q.args)}`);
      out[k] = answer(name, q.args);
    }
    return out;
  },
}));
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
mock.module("../SharePopover", () => ({ SharePopover: () => null }));
mock.module("../SessionErrorBanner", () => ({ SessionErrorBanner: () => null, SessionResumeBanner: () => null }));
mock.module("../PlanContextPanel", () => ({ PlanContextPanel: () => null }));
mock.module("../WorkflowContextPanel", () => ({ WorkflowContextPanel: () => null }));
mock.module("../TriggerContextPanel", () => ({ TriggerContextPanel: () => null }));
mock.module("../ConversationPlaceholder", () => ({ ConversationPlaceholder: ({ id }: any) => <div data-placeholder={id} /> }));
const realShortcutsHelp = { ...(await import("../KeyboardShortcutsHelp")) };
mock.module("../KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, ShortcutTooltip: ({ children }: any) => children, KeyCap: ({ children }: any) => <kbd>{children}</kbd> }));
mock.module("../../hooks/useSeedOwnership", () => ({ useSeedOwnership: () => {} }));
const seatRow = { _id: SEAT, title: "Dance tutor", started_at: 1, updated_at: Date.now(), message_count: 3, is_idle: true, agent_type: "claude_code", standing_role_id: ROLE, role: { _id: ROLE, name: "Dance tutor", handle: "dance" }, inbox_stashed_at: 1 };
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
const queuePage = await import("../../app/inbox/QueuePageClient");
function ScopeFrame({ id, session }: any) {
  const { onSessionView, ...pane } = session;
  return <div data-scope-page={id}><queuePage.InboxConversation {...pane} seat={{ layout: {}, seedOwnership: true, onSessionView, head: { title: null, end: null } }} /></div>;
}
mock.module("../org/scope/ScopePage", () => ({ ScopePageInner: ScopeFrame }));

const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

test("a personal seat opened from a link while a team is active leaves the loading placeholder", async () => {
  useInboxStore.setState((s: any) => ({
    clientStateInitialized: true, showMySessions: false, sessions: (process.env.PRESEED ? { [SEAT]: seatRow } : {}) as any, conversations: {},
    currentUser: { _id: ME, cli_version: "test" },
    clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: TEAM, inbox_home: "feed" } },
    orgTree: teamTree, orgScope: null,
  }) as any);
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<queuePage.QueuePageClient />));
  for (let i = 0; i < 80; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    if (!document.querySelector("[data-placeholder]")) break;
  }
  const st = useInboxStore.getState() as any;
  console.log("scope", st.orgScope, "tree", JSON.stringify(st.orgTree?.workspace), "viewingDismissed", st.viewingDismissedId, "current", st.currentSessionId);
  console.log("asked", [...new Set(asked)].join("\n"));
  console.log(document.getElementById("root")!.innerHTML.slice(0, 400));
  expect(document.querySelector("[data-placeholder]")).toBeNull();
  expect(document.querySelector("[data-layout]")?.getAttribute("data-layout")).toBe(SEAT);
  await act(async () => root.unmount());
}, 120_000);
