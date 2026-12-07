import assert from "node:assert/strict";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";
import "fake-indexeddb/auto";

// ct-106875. Pressing the sidebar's Inbox link from another page of the same
// tab (Chat, Decisions) while a conversation was the last one open. The real
// tab shell (TabContent) and the real inbox (QueuePageClient) are mounted; the
// press is what the link does in a tab: tabNavigate("/inbox", "push").
//
// The inbox restores the open conversation, so the address must end naming
// it (`/conversation/<id>`), reached without
// passing through one address and back. In the recording (rp-37209) every
// press went /inbox → /conversation/<id> → /inbox: the inbox canonicalized the
// URL to the conversation, the tab kept a bare `/inbox`, and the tab shell's
// URL restore then wrote `/inbox` back over it.
const A = "a".repeat(32);
const B = "b".repeat(32);
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `http://localhost/conversation/${A}` });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "getComputedStyle", "PopStateEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let store: any;
const tabPath = (s: any) => s.tabs.find((t: any) => t.id === s.activeTabId)?.path ?? "";
const router = { replace: () => {}, push: () => {}, back: () => {}, forward: () => {}, refresh: () => {}, prefetch: () => {} };
mock.module("../../../hooks/useMissingSessionRow", () => ({
  useMissingSessionRow: () => undefined,
  useMissingSessionLookup: () => ({ row: undefined, failed: false }),
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => router, useSearchParams: () => new URLSearchParams(store((s: any) => tabPath(s)).split("?")[1] ?? "") }));
const shortcuts = await import("../../../shortcuts");
mock.module("../../../shortcuts", () => ({ ...shortcuts, useShortcutContext: () => {} }));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useMutation: () => async () => {}, useQuery: () => undefined, useQueries: () => ({}) }));
mock.module("../../../hooks/useConversationMessages", () => ({ useConversationMessages: (id: string) => ({ conversation: { _id: id, messages: [], is_own: true } }) }));
mock.module("../../anchor/AnchorConversation", () => ({ useSeedOwnership: () => {} }));
mock.module("../../DashboardLayout", () => ({ DashboardLayout: ({ children }: any) => children }));
mock.module("../../ConversationDiffLayout", () => ({ ConversationDiffLayout: ({ conversation }: any) => <div data-conversation={conversation._id} /> }));
mock.module("../../ConversationUnavailable", () => ({ ConversationUnavailable: () => <div data-unavailable /> }));
mock.module("../../ConversationPlaceholder", () => ({ ConversationPlaceholder: ({ id }: any) => <div data-placeholder={id} /> }));
mock.module("../../FleetBoard", () => ({ FleetBoard: () => <div data-home />, InboxHomeToggle: () => null }));
mock.module("../../ActivityFeed", () => ({ ActivityFeed: () => <div data-home /> }));
for (const name of ["SharePopover", "PlanContextPanel", "WorkflowContextPanel", "TriggerContextPanel", "EmptyState"]) {
  mock.module(`../../${name}`, () => ({ [name]: () => null }));
}
mock.module("../../SessionErrorBanner", () => ({ SessionErrorBanner: () => null, SessionResumeBanner: () => null }));
mock.module("../../AuthGuard", () => ({ AuthGuard: ({ children }: any) => children }));
mock.module("../../../app/chat/page", () => ({ default: () => <div data-chat /> }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { declareViewNav } = await import("../../../store/viewNav");
const { TabContent } = await import("../../TabContent");
const { tabNavigate } = await import("../../../src/compat/tabRouting");
store = useInboxStore;
const root = createRoot(document.getElementById("root")!);
const render = async () => { await act(async () => root.render(<MemoryRouter initialEntries={[`/inbox?s=${A}`]}><TabContent /></MemoryRouter>)); };
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 50)); }); };
const row = (_id: string, title: string, updated_at: number) => ({ _id, session_id: _id, title, updated_at, agent_type: "claude_code", message_count: 3, is_idle: true, has_pending: false });
const here = () => window.location.pathname + window.location.search;

// Conversation A open on the inbox, in a tab, as a reload of /conversation/A leaves it.
useInboxStore.setState({ tabs: [{ id: "t1", title: "Inbox", path: `/inbox?s=${A}`, createdAt: 1 }], activeTabId: "t1", sessions: { [A]: row(A, "Manuel - Deal Assistant", 1), [B]: row(B, "Other", 2) }, conversations: {}, pending: {}, clientStateInitialized: true, showMySessions: false, currentUser: { _id: "viewer", cli_version: "test" }, clientState: { ui: { inbox_home: "feed" } } } as any);
declareViewNav("gesture");
await act(async () => useInboxStore.getState().setCurrentSession(A));
await render();
await settle();

// Over to a channel in the same tab.
await act(async () => { tabNavigate("/chat/c1", "push"); });
await settle();
assert.ok(document.querySelector("[data-chat]"), "the channel is on screen");
assert.equal(here(), "/chat/c1");

// Every address the press writes.
const writes: string[] = [];
const H = window.history;
const push = H.pushState.bind(H), replace = H.replaceState.bind(H);
H.pushState = (s: any, t: string, u?: any) => { writes.push(String(u)); return push(s, t, u); };
H.replaceState = (s: any, t: string, u?: any) => { writes.push(String(u)); return replace(s, t, u); };

// The press.
await act(async () => { tabNavigate("/inbox", "push"); });
await settle();

const shown = document.querySelector("[data-conversation]")?.getAttribute("data-conversation") ?? null;
const home = !!document.querySelector("[data-home]");
assert.ok(shown || home, "the inbox is on screen");
const st = useInboxStore.getState();
const expectedUrl = shown ? `/conversation/${shown}` : "/inbox";
const trail = writes.filter((u, i) => u !== writes[i - 1]);
const report = `shown ${shown ? `conversation ${shown === A ? "A" : shown}` : "inbox home"}; address writes ${JSON.stringify(trail)}; address ${here()}; tab ${tabPath(st)}`;
assert.equal(new Set(trail).size, trail.length, `the address bounced through one address and back to another: ${report}`);
assert.equal(here(), expectedUrl, `the address names what the inbox shows: ${report}`);

await act(async () => root.unmount());
await Bun.write(process.argv[2] ?? Bun.stdout, "inbox press verified\n");
process.exit(0);
