import assert from "node:assert/strict";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";
import "fake-indexeddb/auto";

const id = "j".repeat(32);
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `http://localhost/inbox?s=${id}` });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
// The server's answer to the row lookup (the real hook runs over it): silent until a step gives one.
let answer: unknown = undefined;
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: (_q: unknown, args: unknown) => ({ data: args === "skip" ? undefined : answer, error: undefined, retry: () => {} }) }));
const messageSubscriptions = new Set<string>();
const target = id;
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, useSearchParams: () => new URLSearchParams(target ? { s: target } : {}) }));
const shortcuts = await import("../../../shortcuts");
mock.module("../../../shortcuts", () => ({ ...shortcuts, useShortcutContext: () => {} }));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useMutation: () => async () => {}, useQuery: () => undefined, useQueries: () => ({}) }));
mock.module("../../../hooks/useConversationMessages", () => ({ useConversationMessages: (id: string) => {
  messageSubscriptions.add(id);
  return { conversation: { _id: id, messages: [], is_own: false } };
} }));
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
const q = (selector: string) => document.querySelector(selector);
const render = async () => { await act(async () => root.render(<MemoryRouter><QueuePageClient /></MemoryRouter>)); };
// Saved on an earlier visit; no session row, because the thread is outside the inbox window.
const STARTED = 1_000, LAST = 5_000;
const saved = { _id: id, user_id: "viewer", session_id: "uuid-1", title: "Old thread", agent_type: "claude_code", started_at: STARTED, last_user_message_at: LAST, message_count: 3, is_own: true, inbox_stashed_at: null, user: { name: "Viewer" } };
const base = { pending: {}, clientStateInitialized: true, viewingDismissedId: null, showMySessions: false, currentUser: { _id: "viewer", cli_version: "test" }, clientState: { ui: { inbox_home: "feed" } } };
const st = () => useInboxStore.getState() as any;

// A seed that says only whose it is does not open anything.
useInboxStore.setState({ ...base, sessions: {}, conversations: { [id]: { _id: id, is_own: true } }, currentSessionId: null } as any);
await render();
assert.ok(q(`[data-placeholder="${id}"]`), "a partial row waits for the server");

await act(async () => useInboxStore.setState({ conversations: { [id]: saved } } as any));
await render();
assert.ok(q(`[data-conversation="${id}"]`), "the saved row opens the thread while the server is silent");
assert.equal(st().sessions[id]._fromHeld, true);
assert.equal(st().sessions[id].updated_at, LAST, "dated by its last known activity, not by now");

// Stashed on another device meanwhile: the live metadata says so, and leaves out what it does not carry.
await act(async () => st().settleHeldSession(id, { _id: id, title: "Renamed", inbox_stashed_at: 7_000 }));
assert.equal(st().sessions[id].inbox_stashed_at, 7_000);
assert.equal(st().sessions[id].title, "Renamed");
assert.equal(st().sessions[id].message_count, 3);
assert.equal(st().sessions[id].updated_at, LAST);
assert.equal(st().sessions[id]._fromHeld, false);
// Settled once: a later null (a sign-in blip) takes nothing away.
await act(async () => st().settleHeldSession(id, null));
assert.ok(st().sessions[id]);

// Deleted, or no longer shared: what was saved goes, and the page says so.
declareViewNav("gesture");
await act(async () => useInboxStore.setState({ sessions: { [id]: { ...st().sessions[id], inbox_stashed_at: null, _fromHeld: true } }, conversations: { [id]: saved }, messages: { [id]: [{ _id: "m1", timestamp: 2_000 }] }, currentSessionId: id } as any));
await render();
assert.ok(q(`[data-conversation="${id}"]`));
answer = null;
await act(async () => st().settleHeldSession(id, null));
await render();
await render();
assert.equal(st().sessions[id], undefined);
assert.equal(st().conversations[id], undefined);
assert.equal(st().messages[id]?.length ?? 0, 0);
assert.ok(q("[data-unavailable]"), "a refused thread says so");
assert.equal(q(`[data-conversation="${id}"]`), null);
await act(async () => root.unmount());
await Bun.write(process.argv[2] ?? Bun.stdout, "held row verified\n");
process.exit(0);
