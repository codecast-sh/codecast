// Opening a role that worked unattended for a long time. Its clean view draws
// almost none of its raw rows, so a window of them left the thread blank while
// raw pages loaded one after another until one held something to draw.
// Run: bun test --isolate hooks/__tests__/useCleanThread.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const { getFunctionName } = await import("convex/server");
const CONV = "k57abcdefghijklmnopqrstuvwxyz034";

const wake = (t: number) => ({ _id: `w${t}`, role: "user", content: `<scheduled-task title="sweep">look</scheduled-task>`, timestamp: t });
const work = (t: number) => ({ _id: `g${t}`, role: "assistant", content: "Nothing new.", timestamp: t });
const asked = { _id: "asked", role: "user", content: "what is left?", timestamp: 10 };
const answered = { _id: "answered", role: "assistant", content: "Two things.", timestamp: 11 };

// The server: every query is recorded; clean pages are answered from `pages`.
const calls: { name: string; args: any }[] = [];
let pages: (args: any) => any = () => null;
const answer = async (fn: any, args: any) => {
  const name = getFunctionName(fn);
  calls.push({ name, args });
  return name === "conversations:listCleanMessages" ? pages(args) : { page: [], isDone: true, continueCursor: null, messages: [], has_more: false };
};
const convexReal = await import("convex/react");
const convex = { url: "https://example.convex.cloud", query: answer };
mock.module("convex/react", () => ({ ...convexReal, useConvex: () => convex }));
const authReal = { ...(await import("@convex-dev/auth/react")) };
mock.module("@convex-dev/auth/react", () => ({ ...authReal, useAuthToken: () => "token" }));
mock.module("../../lib/httpQuery", () => ({ httpQuery: answer }));
mock.module("../useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined }) }));
mock.module("../useConvexSync", () => ({ useConvexSync: () => {} }));

const { useConversationMessages } = await import("../useConversationMessages");
const { useInboxStore } = await import("../../store/inboxStore");
const { act } = React;
const { createRoot } = await import("react-dom/client");

let view: ReturnType<typeof useConversationMessages>;
function Probe({ clean }: { clean: boolean }) {
  view = useConversationMessages(CONV, undefined, undefined, undefined, undefined, undefined, clean);
  return null;
}
const ids = () => (view.conversation?.messages ?? []).map((m: any) => m._id);
const named = (name: string) => calls.filter((c) => c.name === `conversations:${name}`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
/** Wait for what the page should come to hold, however loaded the machine is. */
const until = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await settle();
};

let root: ReturnType<typeof createRoot> | null = null;
const open = async (clean = true) => {
  root = createRoot(document.getElementById("root")!);
  await act(async () => { root!.render(React.createElement(Probe, { clean })); });
  await settle();
};
const tail = [work(990), wake(1000), work(1001), wake(1010), work(1011)];
beforeEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  calls.length = 0;
  useInboxStore.setState((s: any) => ({
    sessions: { ...s.sessions, [CONV]: { _id: CONV, status: "active", message_count: 1500, agent_type: "claude" } },
    anchors: { a1: { _id: "a1", conversation_id: CONV, clean_chat: true } },
    messages: { ...s.messages, [CONV]: tail },
    pagination: { ...s.pagination, [CONV]: { hasMoreAbove: true, initialized: true } },
    cleanThreads: {},
  }));
});

test("a role's thread opens on what was said with one read, and no raw page is asked for", async () => {
  pages = () => ({ rows: [asked, answered, wake(1010)], next_before: 10, until: 1011, drawable: 20 });
  await open();
  await until(() => ids()[0] === "asked");
  expect(named("listCleanMessages")).toHaveLength(1);
  expect(named("getAllMessages")).toEqual([]);
  expect(ids()).toEqual(["asked", "answered", "w1000", "g1001", "w1010", "g1011"]);
  expect(view.isLoadingOlder).toBe(false);
  expect(view.hasMoreAbove).toBe(true);
});

test("a second visit draws what the first one read before the server answers", async () => {
  pages = () => ({ rows: [asked, answered], next_before: null, until: 1011, drawable: 20 });
  await open();
  await until(() => ids()[0] === "asked");
  await act(async () => { root!.unmount(); });
  let land = (_: unknown) => {};
  pages = () => new Promise((r) => { land = r; });
  await open();
  expect(ids().slice(0, 2)).toEqual(["asked", "answered"]);
  expect(view.isLoadingOlder).toBe(false);
  land(null);
  await settle();
});

test("a thin page is followed by the next at once, and scrolling up reads clean pages", async () => {
  pages = (args) => args.before === undefined ? { rows: [wake(1010)], next_before: 500, until: 1011, drawable: 0 }
    : args.before === 500 ? { rows: [asked, answered], next_before: 10, until: 499, drawable: 20 }
    : { rows: [{ ...asked, _id: "first", timestamp: 1 }], next_before: null, until: 9, drawable: 1 };
  await open();
  await until(() => ids()[0] === "asked" && !view.isLoadingOlder);
  expect(named("listCleanMessages").map((c) => c.args.before)).toEqual([undefined, 500]);
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "first");
  expect(ids()[0]).toBe("first");
  expect(view.hasMoreAbove).toBe(false);
  expect(named("getAllMessages")).toEqual([]);
});

test("a server that cannot answer leaves the thread on raw pages", async () => {
  pages = () => { throw new Error("Could not find public function"); };
  await open();
  expect(ids()).toEqual(tail.map((m) => m._id));
  await until(() => !view.isLoadingOlder);
  await act(async () => { view.loadOlder(); });
  await until(() => named("getAllMessages").length > 0);
  expect(named("getAllMessages").length).toBeGreaterThan(0);
});

test("the session view reads raw messages", async () => {
  await open(false);
  expect(named("listCleanMessages")).toEqual([]);
  expect(ids()).toEqual(tail.map((m) => m._id));
});
