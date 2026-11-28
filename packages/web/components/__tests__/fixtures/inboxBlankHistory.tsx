import assert from "node:assert/strict";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";
import "fake-indexeddb/auto";

// Browser history across a new session's life, with the real inbox mounted
// over a real (jsdom) History: opening a blank from a session adds an entry,
// the first send's server id takes that entry in place, a blank left with a
// draft keeps its entry while an empty one gives it up, and Back onto a blank
// lands on its session once created or on the inbox once the sweep dropped it.
const A = "a".repeat(32);
const real = "r".repeat(32);
const stub = "k3j9x2stubabc0q7m1";
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `http://localhost/conversation/${A}` });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "getComputedStyle", "PopStateEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const replaced: string[] = [];
const router = { replace: (href: string) => { replaced.push(href); }, push: (href: string) => { replaced.push(href); }, back: () => {}, forward: () => {}, refresh: () => {}, prefetch: () => {} };
mock.module("../../../hooks/useMissingSessionRow", () => ({
  useMissingSessionRow: () => undefined,
  useMissingSessionLookup: () => ({ row: undefined, failed: false }),
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => router, useSearchParams: () => new URLSearchParams(window.location.search) }));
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

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { declareViewNav } = await import("../../../store/viewNav");
const { QueuePageClient } = await import("../../../app/inbox/QueuePageClient");
const root = createRoot(document.getElementById("root")!);
const render = async () => { await act(async () => root.render(<MemoryRouter><QueuePageClient /></MemoryRouter>)); };
const row = (_id: string, extra: Record<string, unknown> = {}) => ({ _id, session_id: _id === real ? stub : _id, title: _id === A ? "Older" : "New session", updated_at: 1, agent_type: "claude_code", message_count: _id === A ? 3 : 0, is_idle: true, has_pending: false, ...extra });
// A blank enters the store when it is opened, as beginOptimisticSession does.
const open = async (id: string, extra: Record<string, unknown> = {}) => {
  if (!useInboxStore.getState().sessions[id]) useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [id]: row(id, extra) } }));
  declareViewNav("gesture");
  await act(async () => useInboxStore.getState().setCurrentSession(id));
  await render();
};
const here = () => window.location.pathname + window.location.search;
const back = async (state: unknown, path: string) => {
  window.history.replaceState(state, "", path);
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate", { state })); });
  await render();
};

useInboxStore.setState({ sessions: { [A]: row(A) }, conversations: {}, pending: {}, clientStateInitialized: true, currentSessionId: A, showMySessions: false, currentUser: { _id: "viewer", cli_version: "test" }, clientState: { ui: { inbox_home: "feed" } } } as any);
await render();
const start = window.history.length;

// A new session opened from a session is its own entry, marked as a blank.
await open(stub);
assert.equal(here(), `/inbox?s=${stub}`, "the blank is spelled on the inbox");
assert.equal(window.history.length, start + 1, "opening the blank added an entry; the session before it keeps its own");
assert.equal(window.history.state?.blank, true, "the blank's entry is marked");

// The first send: the server id takes the blank's entry in place.
await act(async () => useInboxStore.getState().resolveSessionId(stub, real));
await render();
await render();
assert.equal(here(), `/conversation/${real}`, "the entry follows the blank to its server id");
assert.equal(window.history.length, start + 1, "no extra entry for the swap");
assert.equal(window.history.state?.blank, undefined, "a created session's entry is no longer a blank's");

// Back onto the blank's old entry after it was created: its session, never the inbox.
await back({ inboxId: stub, blank: true }, `/inbox?s=${stub}`);
// (The stand-in router never moves, so each render asks again.)
assert.ok(replaced.length > 0 && replaced.every((h) => h === `/conversation/${real}`), `a created blank is followed to its session (router went to ${JSON.stringify(replaced)})`);
replaced.length = 0;
window.history.replaceState({ inboxId: real }, "", `/conversation/${real}`);

// A blank left with a draft is a place to come back to; an empty one is not.
const drafted = "dr4ftedstubq0q7m1x";
const empty = "emptystubq0q7m1xyz";
await open(drafted, { _hasDraft: true });
const atDrafted = window.history.length;
await open(A);
assert.equal(window.history.length, atDrafted + 1, "leaving a drafted blank keeps its entry");
await open(empty);
const atEmpty = window.history.length;
await open(A);
assert.equal(window.history.length, atEmpty, "leaving an empty blank gives its entry to the next session");

// Back onto a blank the sweep dropped unsent: the inbox, never "isn't available".
const dropped = "dr0ppedstubq7m1xyz";
await back({ inboxId: dropped, blank: true }, `/inbox?s=${dropped}`);
assert.ok(replaced.length > 0 && replaced.every((h) => h === "/inbox"), `a dropped blank lands on the inbox (router went to ${JSON.stringify(replaced)})`);
assert.equal(document.querySelector("[data-unavailable]"), null, "no unavailable note");

await act(async () => root.unmount());
await Bun.write(process.argv[2] ?? Bun.stdout, "blank history verified\n");
process.exit(0);
