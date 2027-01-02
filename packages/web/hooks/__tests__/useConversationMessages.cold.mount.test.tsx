import "fake-indexeddb/auto";
import { afterAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/org", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const h = React.createElement;

const { getFunctionName } = await import("convex/server");
const { realInboxStore, restoreInboxStoreAfterAll } = await import("../../components/__tests__/mockInboxStore");
mock.module("../../store/inboxStore", () => ({ ...realInboxStore, ensureHydrated: async () => false }));
restoreInboxStoreAfterAll();
const useInboxStore = realInboxStore.useInboxStore as typeof import("../../store/inboxStore").useInboxStore;
let token: string | null = "test-reader";
const authReal = { ...(await import("@convex-dev/auth/react")) };
mock.module("@convex-dev/auth/react", () => ({ ...authReal, useAuthToken: () => token }));
const requests: Array<{ transport: string; args: any; resolve: (v: any) => void; reject: (e: Error) => void }> = [];
function query(transport: string, fn: any, args: any): Promise<any> {
  if (getFunctionName(fn) !== "conversations:listMessages") return new Promise(() => {});
  return new Promise((resolve, reject) => requests.push({ transport, args, resolve, reject }));
}
const client = { query: (fn: any, args: any) => query("socket", fn, args) };
const convexReal = { ...(await import("convex/react")) };
let signedIn = true;
mock.module("convex/react", () => ({ ...convexReal, useConvex: () => client, useConvexAuth: () => ({ isAuthenticated: signedIn, isLoading: false }) }));
const httpReal = { ...(await import("../../lib/httpQuery")) };
mock.module("../../lib/httpQuery", () => ({ ...httpReal, httpQuery: (fn: any, args: any) => query("http", fn, args) }));
const queryReal = { ...(await import("../useQueryNoThrow")) };
// The live tail: what it is subscribed with, and what it has delivered.
let tailArgs: any = "skip";
let tail: any;
// The conversation's metadata, unanswered until a test gives one.
let meta: any;
mock.module("../useQueryNoThrow", () => ({ ...queryReal, useQueryNoThrow: (fn: any, args: any) => {
  if (getFunctionName(fn) === "conversations:getConversationWithMeta") return { data: meta };
  if (getFunctionName(fn) !== "conversations:listMessagesTail") return { data: undefined };
  tailArgs = args;
  return { data: args === "skip" ? undefined : tail };
} }));
const warmReal = { ...(await import("../inboxWarm")) };
mock.module("../inboxWarm", () => ({ ...warmReal, deepenConversation: async () => {}, readForward: () => new Promise(() => {}) }));
const { useConversationMessages } = await import("../useConversationMessages");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
const row = { _id: "message-1", role: "assistant", content: "The existing reply", timestamp: 100 };
function Probe() {
  const { conversation } = useConversationMessages(CONV);
  return h("div", null, conversation?.messages.map((m: any) => m.content).join(""));
}
async function mount(warm = false) {
  requests.length = 0;
  tailArgs = "skip";
  tail = undefined;
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, message_count: 1, status: "active" } } as any,
    conversations: {}, messages: warm ? { [CONV]: [row] } : {}, pagination: {},
  });
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  await act(async () => { root.render(h(Probe)); });
  return { node, rerender: async () => { await act(async () => root.render(h(Probe))); }, close: async () => { await act(async () => root.unmount()); node.remove(); } };
}
test("cold transcript renders without waiting for any socket query", async () => {
  token = "test-reader";
  const view = await mount();
  try {
    expect(requests.map(r => r.transport)).toEqual(["http"]);
    expect(requests[0].args).toMatchObject({ conversation_id: CONV, paginationOpts: { cursor: null } });
    await act(async () => { requests[0].resolve({ page: [row], isDone: true }); });
    expect(view.node.textContent).toBe("The existing reply");
  } finally { await view.close(); }
});
test("a warm visit renders its cache without a snapshot request", async () => {
  const view = await mount(true);
  try {
    expect(view.node.textContent).toBe("The existing reply");
    expect(requests).toEqual([]);
  } finally { await view.close(); }
});
test("before a reader token exists the socket retains auth retry handling", async () => {
  token = null;
  const view = await mount();
  try {
    expect(requests.map(r => r.transport)).toEqual(["socket"]);
    await act(async () => { requests[0].resolve({ page: [row], isDone: true }); });
    expect(view.node.textContent).toBe("The existing reply");
  } finally { await view.close(); }
});

test("auth becoming ready starts an HTTP read and discards the older socket response", async () => {
  token = null;
  const view = await mount();
  try {
    const old = requests[0];
    token = "ready-reader";
    await view.rerender();
    expect(requests.map(r => r.transport)).toEqual(["socket", "http"]);
    await act(async () => { requests[1].resolve({ page: [row], isDone: true }); });
    expect(view.node.textContent).toBe("The existing reply");
    await act(async () => { old.resolve({ page: [{ ...row, content: "Stale reply" }], isDone: true }); });
    expect(view.node.textContent).toBe("The existing reply");
  } finally { await view.close(); }
});

/** A finished fork copy asks for the server's rows once, and its answer is still out. */
async function forkCopyFinished() {
  token = "first-reader";
  const view = await mount(true);
  const fork = (fork_status: string) => act(async () => {
    useInboxStore.setState((s: any) => ({ sessions: { [CONV]: { ...s.sessions[CONV], fork_status } } }));
  });
  await fork("copying");
  expect(requests).toEqual([]);
  await fork("complete");
  expect(requests).toHaveLength(1);
  return view;
}
test("a sign-in renewed while a finished fork's page is read asks again and draws the new answer", async () => {
  const view = await forkCopyFinished();
  try {
    token = "renewed-reader";
    await view.rerender();
    expect(requests).toHaveLength(1);
    await act(async () => { requests[0].resolve({ page: [{ ...row, content: "The old answer" }], isDone: true }); });
    expect(requests).toHaveLength(2);
    expect(view.node.textContent).toBe("The existing reply");
    await act(async () => { requests[1].resolve({ page: [{ ...row, content: "The copied reply" }], isDone: true }); });
    expect(view.node.textContent).toBe("The copied reply");
  } finally { await view.close(); }
});
test("signed out while the page is read, its answer is dropped and nothing is asked", async () => {
  const view = await forkCopyFinished();
  try {
    token = null;
    await view.rerender();
    await act(async () => { requests[0].resolve({ page: [{ ...row, content: "The old answer" }], isDone: true }); });
    expect(requests).toHaveLength(1);
    expect(view.node.textContent).toBe("The existing reply");
  } finally { await view.close(); }
});

test("a cold read that fails over HTTP is asked over the socket, and the live tail then follows edits", async () => {
  token = "test-reader";
  const view = await mount();
  try {
    await act(async () => { requests[0].reject(new Error("fetch failed")); });
    expect(requests.map(r => r.transport)).toEqual(["http", "socket"]);
    expect(tailArgs).toBe("skip");
    await act(async () => { requests[1].resolve({ page: [row], isDone: true }); });
    expect(view.node.textContent).toBe("The existing reply");
    expect(tailArgs).toMatchObject({ conversation_id: CONV, after_timestamp: row.timestamp - 1 });
    tail = { messages: [{ ...row, content: "The existing reply, now longer" }], last_timestamp: row.timestamp, has_more: false };
    await view.rerender();
    expect(view.node.textContent).toBe("The existing reply, now longer");
  } finally { await view.close(); }
});
test("a read refused because the sign-in ran out ends on the page of the renewed one", async () => {
  const view = await forkCopyFinished();
  try {
    token = "renewed-reader";
    await view.rerender();
    await act(async () => { requests[0].reject(new Error("Unauthenticated")); });
    await act(async () => { requests[1].resolve(null); });
    expect(requests.map(r => r.transport)).toEqual(["http", "socket", "http"]);
    expect(view.node.textContent).toBe("The existing reply");
    await act(async () => { requests[2].resolve({ page: [{ ...row, content: "The copied reply" }], isDone: true }); });
    expect(view.node.textContent).toBe("The copied reply");
  } finally { await view.close(); }
});
test("the live metadata settles a session opened from its saved row", async () => {
  token = "test-reader";
  meta = undefined;
  const view = await mount(true);
  try {
    const hold = () => useInboxStore.setState({ sessions: { [CONV]: { _id: CONV, title: "Saved", message_count: 1, _fromHeld: true } } as any });
    await act(async () => hold());
    meta = { _id: CONV, title: "Live", user_id: "u1" };
    await view.rerender();
    expect(useInboxStore.getState().sessions[CONV]).toMatchObject({ title: "Live", message_count: 1, _fromHeld: false });
    await act(async () => hold());
    meta = null; // deleted, or no longer shared
    await view.rerender();
    expect(useInboxStore.getState().sessions[CONV]).toBeUndefined();
    expect(useInboxStore.getState().messages[CONV]?.length ?? 0).toBe(0);
  } finally { meta = undefined; await view.close(); }
});
test("a null that came while the sign-in was lost never drops a saved session, also once it is back", async () => {
  token = "test-reader";
  meta = undefined;
  const view = await mount(true);
  try {
    await act(async () => useInboxStore.setState({ sessions: { [CONV]: { _id: CONV, title: "Saved", message_count: 1, _fromHeld: true } } as any }));
    signedIn = false;
    meta = null;
    await view.rerender();
    signedIn = true; // the stranger's null is still in hand
    await view.rerender();
    expect(useInboxStore.getState().sessions[CONV]).toMatchObject({ title: "Saved" });
    expect(view.node.textContent).toBe("The existing reply");
  } finally { meta = undefined; signedIn = true; await view.close(); }
});
test("a role the server has since taken off leaves the saved session", async () => {
  token = "test-reader";
  meta = undefined;
  const view = await mount(true);
  try {
    const held = { _id: CONV, title: "Saved", message_count: 1, org_role_id: "r1", standing_role_id: "r2" };
    await act(async () => useInboxStore.setState({ sessions: { [CONV]: { ...held, _fromHeld: true } }, conversations: { [CONV]: held } } as any));
    meta = { _id: CONV, title: "Live", user_id: "u1" };
    await view.rerender();
    for (const row of [useInboxStore.getState().sessions[CONV], useInboxStore.getState().conversations[CONV]]) {
      expect(row).toMatchObject({ title: "Live", org_role_id: null, standing_role_id: null });
    }
  } finally { meta = undefined; await view.close(); }
});
