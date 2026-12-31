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
let rawPages: (args: any) => any = () => ({ messages: [], has_more_above: false });
const answer = async (fn: any, args: any) => {
  const name = getFunctionName(fn);
  calls.push({ name, args });
  if (name === "conversations:getAllMessages") return rawPages(args);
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
const { warmCleanThread } = await import("../cleanThreadSync");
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
  rawPages = () => ({ messages: [], has_more_above: false });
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
  expect(ids()).toEqual(["asked", "answered", "w1010", "g1011"]);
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

test("a cold open paints while a warm read of the same thread still waits on the socket", async () => {
  let land = (_: unknown) => {};
  const warm = warmCleanThread(() => new Promise((r) => { land = r as typeof land; }), CONV);
  pages = () => ({ rows: [asked, answered, wake(1010)], next_before: 10, until: 1011, drawable: 20 });
  await open();
  await until(() => ids()[0] === "asked");
  expect(ids().slice(0, 2)).toEqual(["asked", "answered"]);
  // The warm page was read before the visit's and lands after it.
  land({ rows: [asked], next_before: 10, until: 10, drawable: 1 });
  await act(async () => { await warm; });
  expect(ids().slice(0, 2)).toEqual(["asked", "answered"]);
});

test("a visit over a thin warm page goes on by itself", async () => {
  const quiet = { rows: [wake(1010)], next_before: 500, until: 1011, drawable: 0 };
  let reads = 0;
  const warm = warmCleanThread(() => (reads++ ? new Promise(() => {}) : Promise.resolve(quiet)), CONV);
  await settle();
  expect(reads).toBe(2);
  pages = (args) => args.before === undefined ? quiet : { rows: [asked, answered], next_before: null, until: 499, drawable: 20 };
  await open();
  await until(() => ids()[0] === "asked");
  expect(ids().slice(0, 2)).toEqual(["asked", "answered"]);
  void warm;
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

test("a page that fails after a thin first one is read as raw messages, and scrolling goes on from there", async () => {
  pages = (args) => {
    if (args.before === undefined) return { rows: [wake(1010)], next_before: 500, until: 1011, drawable: 0 };
    throw new Error("Server Error");
  };
  rawPages = (args) => args.before_timestamp === 500
    ? { messages: [wake(301), work(302)], has_more_above: true }
    : { messages: [asked, answered, wake(200), work(201), work(300)], has_more_above: false };
  await open();
  await until(() => ids()[0] === "asked" && !view.isLoadingOlder);
  expect(ids().slice(0, 2)).toEqual(["asked", "answered"]);
  expect(named("getAllMessages").map((c) => c.args.before_timestamp)).toEqual([500, 301]);
  expect(named("listCleanMessages").map((c) => c.args.before)).toEqual([undefined, 500]);
  expect(view.hasMoreAbove).toBe(false);
});

test("scrolling up past a failed page reads raw messages, and clean ones again once they answer", async () => {
  let down = true;
  pages = (args) => {
    if (args.before === undefined) return { rows: [{ ...asked, _id: "late", timestamp: 900 }, wake(1010)], next_before: 900, until: 1011, drawable: 20 };
    if (down) throw new Error("Server Error");
    return { rows: [{ ...asked, _id: "first", timestamp: 1 }], next_before: null, until: 9, drawable: 20 };
  };
  rawPages = () => ({ messages: Array.from({ length: 12 }, (_, i) => ({ ...asked, _id: `r${i}`, timestamp: 10 + i })), has_more_above: true });
  await open();
  await until(() => ids()[0] === "late" && !view.isLoadingOlder);
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "r0" && !view.isLoadingOlder);
  expect(named("getAllMessages").map((c) => c.args.before_timestamp)).toEqual([900]);
  down = false;
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "first");
  expect(ids().slice(0, 2)).toEqual(["first", "r0"]);
  expect(view.hasMoreAbove).toBe(false);
});

test("a thin page with nothing readable above it says so once, and a retry reads on", async () => {
  let down = true;
  pages = (args) => {
    if (args.before === undefined) return { rows: [wake(1010)], next_before: 500, until: 1011, drawable: 0 };
    if (down) throw new Error("Server Error");
    return { rows: [asked, answered], next_before: null, until: 499, drawable: 20 };
  };
  rawPages = () => { throw new Error("Server Error"); };
  await open();
  await until(() => view.olderFailed);
  expect(view.isLoadingOlder).toBe(false);
  expect(view.hasMoreAbove).toBe(true);
  const asks = calls.length;
  await settle();
  expect(calls.length).toBe(asks);
  // Still down: the retry ends in the same place.
  await act(async () => { view.loadOlder(); });
  await until(() => !view.isLoadingOlder);
  expect(view.olderFailed).toBe(true);
  down = false;
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "asked");
  await until(() => !view.olderFailed);
  expect(view.olderFailed).toBe(false);
});

test("raw history that cannot be read says so too", async () => {
  rawPages = () => { throw new Error("offline"); };
  await open(false);
  expect(view.olderFailed).toBe(false);
  await act(async () => { view.loadOlder(); });
  await until(() => view.olderFailed);
  expect(view.isLoadingOlder).toBe(false);
  rawPages = () => ({ messages: [asked, answered], has_more_above: false });
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "asked");
  expect(view.olderFailed).toBe(false);
});

test("a warm visit whose refresh fails pages raw rows across the gap, then draws clean again", async () => {
  useInboxStore.setState({ cleanThreads: { [CONV]: { _id: CONV, rows: [asked, answered], before: null, until: 500, _cachedAt: 1 } } } as any);
  pages = () => { throw new Error("offline"); };
  await open();
  await until(() => ids()[0] === "g990");
  expect(ids()).toEqual(tail.map((m) => m._id));
  expect(view.hasMoreAbove).toBe(true);
  await act(async () => { view.loadOlder(); });
  await until(() => named("getAllMessages").length > 0);
  expect(named("getAllMessages").length).toBeGreaterThan(0);
  // The raw rows reach back to what is held.
  await act(async () => { useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [wake(500), work(700), ...tail] } })); });
  await until(() => ids()[0] === "asked");
  expect(ids()).toEqual(["asked", "answered", "w500", "g700", ...tail.map((m) => m._id)]);
});

// The transcript's revision as the watermark subscription writes it.
const revise = (transcript_revision: number) => act(async () => {
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], transcript_revision } } }));
});
const words = () => (view.conversation?.messages ?? []).slice(0, 2).map((m: any) => m.content);
// A thread held over two pages, whose older one is edited on the server.
const edited = (state: { revision: number; text: string }) => (args: any) => args.before === undefined
  ? { rows: [{ ...asked, _id: "late", timestamp: 900 }, wake(1010)], next_before: 900, until: 1011, drawable: 20, revision: state.revision }
  : { rows: [asked, { ...answered, content: state.text }], next_before: null, until: 899, drawable: 20, revision: state.revision };

test("an edit to an older row on screen is read again, and the held rows stay until it lands", async () => {
  const state = { revision: 1, text: "Two things." };
  pages = edited(state);
  await open();
  await until(() => ids()[0] === "late" && !view.isLoadingOlder);
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "asked");
  Object.assign(state, { revision: 2, text: "Three things." });
  let land = () => {};
  pages = (args) => args.before === undefined ? edited(state)(args) : new Promise((r) => { land = () => r(edited(state)(args)); });
  calls.length = 0;
  await revise(2);
  await until(() => named("listCleanMessages").length === 2);
  expect(words()).toEqual(["what is left?", "Two things."]);
  await act(async () => { land(); });
  await until(() => words()[1] === "Three things.");
  expect(ids().slice(0, 3)).toEqual(["asked", "answered", "late"]);
  await settle();
  expect(named("listCleanMessages")).toHaveLength(2);
});

test("a thread edited between visits is brought up to date on the next one", async () => {
  const state = { revision: 1, text: "Two things." };
  pages = edited(state);
  await open();
  await until(() => ids()[0] === "late" && !view.isLoadingOlder);
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "asked");
  await act(async () => { root!.unmount(); });
  Object.assign(state, { revision: 2, text: "Three things." });
  await revise(2);
  await open();
  await until(() => words()[1] === "Three things.");
  expect(ids().slice(0, 3)).toEqual(["asked", "answered", "late"]);
});

test("an edit inside the raw window cached by the last visit shows on the next one", async () => {
  const late = { ...asked, timestamp: 992 };
  const reply = (content: string) => ({ ...answered, content, timestamp: 993 });
  const cached = [work(990), late, reply("Two things."), ...tail.slice(1)];
  useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: cached }, sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], transcript_revision: 2 } } }));
  pages = () => ({ rows: [late, reply("Three things."), wake(1010)], next_before: null, until: 1011, drawable: 20, revision: 2 });
  await open();
  await until(() => words()[1] === "Three things.");
  expect(words()).toEqual(["what is left?", "Three things."]);
  // What lands on the live end still shows.
  await act(async () => { useInboxStore.getState().applyTailMessages(CONV, 1010, [{ ...work(1011), content: "More." }, work(1020)] as any, 1020); });
  expect((view.conversation?.messages ?? []).map((m: any) => m.content).slice(-2)).toEqual(["More.", "Nothing new."]);
  expect(words()[1]).toBe("Three things.");
});

test("an error a later turn superseded leaves the thread, and the answer it stood in for is read", async () => {
  const { buildCleanThread } = await import("../../lib/cleanThread");
  const question = { ...asked, timestamp: 100 };
  const answer = { ...answered, timestamp: 120 };
  const error = { _id: "error", role: "assistant", content: "API Error: 529 Overloaded", timestamp: 150 };
  const next = { ...asked, _id: "next", content: "and now?", timestamp: 200 };
  useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [question, error] } }));
  pages = () => ({ rows: [question, error], next_before: null, until: 150, drawable: 20 });
  await open();
  await until(() => !view.isLoadingOlder);
  const drawn = () => {
    const timeline = view.conversation!.messages.map((data: any) => ({ type: "message", data })) as any;
    return [...buildCleanThread({ timeline, userKindOf: () => "normal", resultOf: () => undefined }).rows.keys()];
  };
  expect(ids()).toEqual(["asked", "error"]);
  expect(drawn()).toEqual(["error"]);
  // The live subscription starts just before the error, which the new turn replaces.
  let land = (_: unknown) => {};
  pages = () => new Promise((r) => { land = r; });
  calls.length = 0;
  await act(async () => { useInboxStore.getState().applyTailMessages(CONV, 149, [next] as any, 200); });
  expect(ids()).toEqual(["asked", "next"]);
  expect(drawn()).toEqual([]);
  await until(() => named("listCleanMessages").length === 1);
  await act(async () => { land({ rows: [question, answer, next], next_before: null, until: 200, drawable: 20 }); });
  await until(() => ids().length === 3);
  expect(ids()).toEqual(["asked", "answered", "next"]);
  expect(drawn()).toEqual(["answered"]);
  await settle();
  expect(named("listCleanMessages")).toHaveLength(1);
});

test("a deleted row that cannot be read past stays out, and is not asked for in a loop", async () => {
  const gone = { ...answered, _id: "gone", timestamp: 1011 };
  useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [asked, gone] } }));
  pages = () => ({ rows: [asked, gone], next_before: null, until: 1011, drawable: 20 });
  await open();
  await until(() => !view.isLoadingOlder);
  pages = () => { throw new Error("offline"); };
  calls.length = 0;
  await act(async () => { useInboxStore.getState().applyTailMessages(CONV, 1010, [wake(1020)] as any, 1020); });
  await until(() => named("listCleanMessages").length > 0);
  await settle();
  await act(async () => { useInboxStore.getState().applyTailMessages(CONV, 1010, [wake(1020), work(1021)] as any, 1021); });
  await settle();
  expect(ids()).toEqual(["asked", "w1020", "g1021"]);
  expect(named("listCleanMessages")).toHaveLength(1);
});

test("an edit that cannot be read keeps what is held and does not ask in a loop", async () => {
  const state = { revision: 1, text: "Two things." };
  pages = edited(state);
  await open();
  await until(() => ids()[0] === "late" && !view.isLoadingOlder);
  await act(async () => { view.loadOlder(); });
  await until(() => ids()[0] === "asked");
  pages = () => { throw new Error("offline"); };
  calls.length = 0;
  await revise(2);
  await until(() => named("listCleanMessages").length > 0);
  await settle();
  await settle();
  expect(named("listCleanMessages")).toHaveLength(1);
  expect(words()).toEqual(["what is left?", "Two things."]);
  // The next edit is another try.
  Object.assign(state, { revision: 3, text: "Three things." });
  pages = edited(state);
  await revise(3);
  await until(() => words()[1] === "Three things.");
  expect(words()[1]).toBe("Three things.");
});

test("a message stored twice shows once in raw history read for a clean thread", async () => {
  pages = (args) => {
    if (args.before === undefined) return { rows: [wake(1010)], next_before: 500, until: 1011, drawable: 0 };
    throw new Error("Server Error");
  };
  rawPages = () => ({ messages: [asked, { ...asked, _id: "again" }, answered, wake(200)], has_more_above: false });
  await open();
  await until(() => ids()[0] === "asked" && !view.isLoadingOlder);
  expect(ids()).not.toContain("again");
});

test("the session view reads raw messages", async () => {
  await open(false);
  expect(named("listCleanMessages")).toEqual([]);
  expect(ids()).toEqual(tail.map((m) => m._id));
});
