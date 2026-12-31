// Paging a thread while the window's socket is busy: every page a person waits
// on (older, later, a jump's window) lands over HTTP with the socket never
// answering, and a page HTTP could not read is asked for over the socket.
import "fake-indexeddb/auto";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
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
const { getFunctionName } = await import("convex/server");
const { realInboxStore, restoreInboxStoreAfterAll } = await import("../../components/__tests__/mockInboxStore");
mock.module("../../store/inboxStore", () => ({ ...realInboxStore, ensureHydrated: async () => false }));
restoreInboxStoreAfterAll();
const useInboxStore = realInboxStore.useInboxStore as typeof import("../../store/inboxStore").useInboxStore;
let token = "first-reader";
const authReal = { ...(await import("@convex-dev/auth/react")) };
mock.module("@convex-dev/auth/react", () => ({ ...authReal, useAuthToken: () => token }));

// The conversation on the server: a row every 10 ms.
const ROWS = Array.from({ length: 100 }, (_, i) => ({ _id: `m${i}`, role: "assistant", content: `m${i}`, timestamp: (i + 1) * 10 }));
function answer(name: string, args: any): any {
  if (name === "conversations:getAllMessages") {
    const older = ROWS.filter((r) => r.timestamp < args.before_timestamp);
    const messages = older.slice(-5);
    return { messages, has_more_above: older.length > messages.length, oldest_timestamp: messages[0]?.timestamp ?? null };
  }
  if (name === "conversations:getMessagesAroundTimestamp") {
    const before = args.limit_before ? ROWS.filter((r) => r.timestamp < args.center_timestamp).slice(-2) : [];
    const from = ROWS.filter((r) => r.timestamp >= args.center_timestamp);
    const messages = [...before, ...from.slice(0, 3)];
    return { messages, has_more_above: true, has_more_below: from.length > 3, last_timestamp: messages[messages.length - 1]?.timestamp ?? null };
  }
  return undefined;
}
const asked: string[] = [];
let httpUp = true;
let socketUp = false;
// Set, an HTTP answer waits here until the test lets it land.
let held: Array<() => void> | null = null;
const read = (transport: "http" | "socket", fn: any, args: any): Promise<any> => {
  const name = getFunctionName(fn);
  const page = answer(name, args);
  if (page === undefined) return new Promise(() => {});
  asked.push(`${transport} ${name.split(":")[1]}`);
  if (transport === "http" && held) return new Promise((resolve) => { held!.push(() => resolve(page)); });
  if (transport === "http") return httpUp ? Promise.resolve(page) : Promise.reject(new Error("fetch failed"));
  return socketUp ? Promise.resolve(page) : new Promise(() => {});
};
const client = { url: "https://convex.test", query: (fn: any, args: any) => read("socket", fn, args) };
const convexReal = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReal, useConvex: () => client }));
const httpReal = { ...(await import("../../lib/httpQuery")) };
mock.module("../../lib/httpQuery", () => ({ ...httpReal, httpQuery: (fn: any, args: any) => read("http", fn, args) }));
const queryReal = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({ ...queryReal, useQueryNoThrow: () => ({ data: undefined }) }));

const { useConversationMessages } = await import("../useConversationMessages");
const { onAuthPrincipalChange } = await import("../../store/principalBoundary");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
let view: ReturnType<typeof useConversationMessages>;
function Probe() {
  view = useConversationMessages(CONV);
  return null;
}
const ids = () => (view.conversation?.messages ?? []).map((m: any) => m._id);
const settle = (press: () => void) => act(async () => { press(); await new Promise((r) => setTimeout(r, 0)); });
async function open(run: (render: () => Promise<void>) => Promise<void>) {
  const root = createRoot(document.getElementById("root")!);
  const render = () => act(async () => { root.render(React.createElement(Probe)); });
  await render();
  try { await run(render); } finally { await act(async () => root.unmount()); }
}

function hold() {
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, message_count: 100, status: "active" } } as any,
    conversations: {},
    // A full window, so opening it backfills nothing by itself.
    messages: { [CONV]: Array.from({ length: 200 }, (_, i) => ({ _id: `held${i}`, role: "assistant", content: "held", timestamp: 1001 + i })) } as any,
    pagination: { [CONV]: { hasMoreAbove: true } } as any,
  });
}
beforeEach(() => {
  httpUp = true;
  socketUp = false;
  held = null;
  token = "first-reader";
  hold();
  asked.length = 0;
});

test("scrolling up loads the older page while the socket is stuck", async () => {
  await open(async () => {
    await settle(() => view.loadOlder());
    expect(asked).toEqual(["http getAllMessages"]);
    expect(ids().slice(0, 6)).toEqual(["m95", "m96", "m97", "m98", "m99", "held0"]);
    expect(view.isLoadingOlder).toBe(false);
  });
});

test("a jump and the later and older pages around it load while the socket is stuck", async () => {
  await open(async () => {
    await settle(() => view.jumpToTimestamp(500));
    expect(ids()).toEqual(["m47", "m48", "m49", "m50", "m51"]);
    await settle(() => view.loadNewer());
    expect(ids()).toEqual(["m47", "m48", "m49", "m50", "m51", "m52", "m53"]);
    expect(view.isLoadingNewer).toBe(false);
    await settle(() => view.loadOlder());
    expect(ids()[0]).toBe("m43"); // five rows up to and including m47, the oldest held (fetchOlderMessages)
    expect(view.isLoadingOlder).toBe(false);
    await settle(() => view.jumpToStart());
    expect(ids()).toEqual(["m0", "m1", "m2"]);
    expect(asked.every((a) => a.startsWith("http "))).toBe(true);
  });
});

test("a page HTTP could not read is asked for over the socket", async () => {
  httpUp = false;
  socketUp = true;
  await open(async () => {
    await settle(() => view.loadOlder());
    expect(asked).toEqual(["http getAllMessages", "socket getAllMessages"]);
    expect(ids()[0]).toBe("m95");
  });
});

const stored = () => (useInboxStore.getState().messages[CONV] ?? []).map((m: any) => m._id);

test("a page read for an account the window has left is not filed in the next one's store", async () => {
  for (const next of ["userB", null]) {
    held = [];
    await open(async () => {
      await settle(() => view.loadOlder());
      expect(asked).toEqual(["http getAllMessages"]);
      await act(async () => { onAuthPrincipalChange({ previous: null, next } as any); });
      expect(stored()).toEqual([]);
      await settle(() => held!.forEach((land) => land()));
      expect(stored()).toEqual([]);
      expect(asked).toEqual(["http getAllMessages"]);
    });
    asked.length = 0;
    hold();
  }
});

test("a page still lands when the same account's sign-in renewed while it was read", async () => {
  held = [];
  await open(async (render) => {
    await settle(() => view.loadOlder());
    token = "renewed-reader";
    await render();
    await settle(() => held!.forEach((land) => land()));
    expect(ids()[0]).toBe("m95");
    expect(asked).toEqual(["http getAllMessages"]);
  });
});
