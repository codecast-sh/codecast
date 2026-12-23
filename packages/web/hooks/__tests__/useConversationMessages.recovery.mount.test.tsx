// The real hook mounted over the real server functions (the sim backend runs convex's own handlers over a fake db, on the real clock):
// what the window does when its reads fail or come back late (each conversation's failed read is its own, and is sent again once),
// the rules the review keeps (a fresh nonce for every read, the connection read from the Convex client), a session that is mounted
// twice, and a cached copy that the server replaced.
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.recovery.mount.test.tsx
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/org", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const h = React.createElement;
const { api } = await import("@codecast/convex/convex/_generated/api");
const { inboxEpoch } = await import("@codecast/shared/contracts");
const { convexIdFor } = await import("@codecast/shared/contracts/__fixtures__/inboxProjectionGen");
const { genTeamWorld } = await import("@codecast/shared/contracts/__fixtures__/teamWorldGen");
const { makeSimBackend } = await import("@codecast/convex/convex/simBackend.testing");

const MIN = 60_000;
const HOUR = 60 * MIN;
const ID = convexIdFor("conversations:probe");
const ID2 = convexIdFor("conversations:probe2");
const gen = genTeamWorld({ users: ["ada"], teams: [], rowsPerUser: 1, seed: 3, epoch: inboxEpoch(Date.now()) });
const userId = gen.users[0]._id;
const per = gen.perUser.ada as any;
const tables: Record<string, any[]> = {
  users: gen.users, teams: gen.teams, team_memberships: gen.team_memberships, ...per,
  conversations: [...(per.conversations ?? []), { _id: ID, _creationTime: Date.now() - 5e6, user_id: userId, agent_type: "claude_code", session_id: "probe-session", started_at: Date.now() - 5e6, updated_at: Date.now() - 60_000, message_count: 0, status: "active", is_private: true, team_visibility: "private", title: "Probe", workspace: `user:${userId}` }, { _id: ID2, _creationTime: Date.now() - 5e6, user_id: userId, agent_type: "claude_code", session_id: "probe-session2", started_at: Date.now() - 5e6, updated_at: Date.now() - 60_000, message_count: 0, status: "active", is_private: true, team_visibility: "private", title: "Probe2", workspace: `user:${userId}` }],
  messages: [], pending_messages: [], inbox_hides: [], temporary_sessions: [], temporary_session_settings: [], deleted_sessions: [],
};
const backend = makeSimBackend({ tables, now: Date.now, rngFor: () => Math.random, modules: { sessionDelete: () => import("@codecast/convex/convex/sessionDelete") }, mintId: (t, n) => convexIdFor(`${t}:${n}`) });
const real = backend.clientFor({ kind: "user", userId });
const { getFunctionName } = await import("convex/server");
/** Every read of a newest page (a snapshot) goes through here, so a test can count them and hold them back. */
const snapshots = { count: 0, hold: null as Promise<void> | null, sizes: [] as number[] };
const snapFail: Record<string, Promise<void>[]> = {};
let CUR = "";
let setCur: (s: string) => void = () => {};
let setTwo: (b: boolean) => void = () => {};
const reads = { fail: false };
const nonces: unknown[] = [];
const fwd = { count: 0, args: [] as number[], hold: null as Promise<void> | null };
let tailHold: Promise<void> | null = null;
let TARGET: string | undefined;
const user = {
  query: async (fn: any, args: any) => {
    if (getFunctionName(fn) === "conversations:listMessages") { snapshots.count++; snapshots.sizes.push(args.paginationOpts?.numItems); if (snapshots.hold) await snapshots.hold; const f = snapFail[args.conversation_id]; if (f?.length) { await f.shift()!; throw new Error("server error"); } }
    if (getFunctionName(fn) === "sessionDelete:readForPress") { nonces.push(args.nonce); if (reads.fail) throw new Error("offline"); }
    if (getFunctionName(fn) === "conversations:getNewMessages") { fwd.count++; fwd.args.push(args.after_timestamp); if (fwd.hold) { const r = await real.query(fn, args); await fwd.hold; return r; } }
    if (getFunctionName(fn) === "conversations:listMessagesTail" && tailHold) await tailHold;
    return real.query(fn, args);
  },
  mutation: (fn: any, args: any) => real.mutation(fn, args),
};

const link = { up: true };
const STABLE = { query: (fn: any, args: any) => user.query(fn, args), connectionState: () => ({ isWebSocketConnected: link.up }) };
const convexReal = { ...(await import("convex/react")) };
const realQuery = { ...(await import("../useQueryNoThrow")) };
// Live only while this file's tests run (beforeAll to afterAll), so a file that shares the process never sees them.
beforeAll(() => {
  mock.module("convex/react", () => ({ ...convexReal, useConvex: () => STABLE }));
  // A live query: asks the real function again every few ms and hands the component a changed answer, as convex pushes one.
  mock.module("../useQueryNoThrow", () => ({
    useQueryNoThrow: (fn: any, args: any) => {
      const [data, setData] = React.useState<any>(undefined);
      const key = args === "skip" ? "skip" : JSON.stringify(args);
      React.useEffect(() => {
        if (args === "skip") { setData(undefined); return; }
        let stopped = false;
        let last = "";
        const ask = async () => {
          const answer = await user.query(fn, args);
          const text = JSON.stringify(answer ?? null);
          if (!stopped && text !== last) { last = text; setData(answer); }
        };
        void ask();
        const timer = setInterval(() => void ask(), 15);
        return () => { stopped = true; clearInterval(timer); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [key]);
      return { data };
    },
  }));
});
afterAll(() => {
  mock.module("convex/react", () => convexReal);
  mock.module("../useQueryNoThrow", () => realQuery);
  closeDomWindow(dom);
});

const { useConversationMessages } = await import("../useConversationMessages");
const { useInboxStore } = await import("../../store/inboxStore");
const { reviewConnected, reviewDeleteNow, startDeleteNow } = await import("../../store/temporaryReview");
const { serverTimeNow } = await import("../../store/temporaryDelete");
/** The press a window makes from a ready review: its three values, and its own time on the server's clock (what the slice adds). */
const named = (w: any) => { const { stamp, ...rest } = w; return { ...rest, ...(stamp ? { at: serverTimeNow(stamp) } : {}) }; };
const { settledDeleteNow } = await import("../../store/temporaryDelete");
const { makeAppDispatch } = await import("../../lib/hostedKick");
const { enqueueDispatch, loadOutbox, removeDispatch, _reopenForTests } = await import("../../store/idbCache");
const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
await _reopenForTests({ indexedDB, IDBKeyRange });
const { act } = React;
const { createRoot } = await import("react-dom/client");

function Warm() { useConversationMessages(ID); return null; }
function Probe() {
  const [cur, sc] = React.useState(ID); setCur = sc; const [two, s2] = React.useState(false); setTwo = s2;
  const r = useConversationMessages(cur, TARGET); (globalThis as any).__conv = r;
  return h("div", null, two ? h(Warm) : null);
}

const st = () => useInboxStore.getState();
const shown = () => (st().messages[ID] ?? []).map((m: any) => m.content);
const wait = async (what: string, ok: () => boolean, ms = 6000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (ok()) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }
  throw new Error(`still waiting for ${what}: shown ${JSON.stringify(shown())}, live count ${(st().conversations[ID] as any)?.message_count}`);
};
const say = (uuid: string, content: string, timestamp: number, role = "assistant") =>
  user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: uuid, role, content, timestamp }] } as any);
const row = () => backend.db._tables.temporary_sessions.find((r: any) => r.conversation_id === ID);
const conv = () => backend.db._tables.conversations.find((c: any) => c._id === ID);
let seq = 0;
/** What the pill does when pressed: the review, and when it is ready the press that names its three values, sent to the server's own function. */
async function pressDelete() {
  const review = await reviewDeleteNow(ID);
  if (review.status !== "ready") return { review, press: null, answer: null as any };
  const press = { window: "w-test", seq: ++seq, rev: row().rev, ...named(review.witness) };
  return { review, press, answer: await user.mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: ID, press } as any) };
}
/** The pill's first press and, when it only loaded rows, its second. */
async function pressTwice() {
  const first = await pressDelete();
  return first.review.status === "ready" ? { first, second: null } : { first, second: await pressDelete() };
}
/** The window's live reads (the tail and the read forward) stop answering until the returned function is called: a late answer. */
const stall = () => {
  let rel!: () => void;
  tailHold = fwd.hold = new Promise<void>((r) => { rel = r; });
  return () => { tailHold = null; fwd.hold = null; rel(); };
};
const applied = (r: { answer: any } | null) => r?.answer?.status === "expired";

let root: ReturnType<typeof createRoot> | null = null;
let started = false;
/** A session with its messages, marked temporary, open in a window that has read them. */
async function open(rows: Array<{ uuid: string; content: string; at: number; role?: string }>) {
  if (!started) {
    started = true;
    await user.mutation(api.sessionDelete.markTemporary, { conversation_id: ID } as any);
  }
  for (const r of rows) await say(r.uuid, r.content, r.at, r.role);
  useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
  root = createRoot(document.getElementById("root")!);
  await act(async () => { root!.render(h(Probe)); });
  await wait("the window to read the session", () => shown().length === rows.length);
}
async function close() {
  await act(async () => { root?.unmount(); });
  root = null;
}
async function reset() {
  backend.db._tables.messages.length = 0;
  const c = conv();
  c.message_count = 0;
  c.transcript_revision = 0;
  delete c.temporary_expired_at;
  const r = row();
  if (r) { r.phase = "active"; r.created_at = Date.now(); delete r.expired_at; }
}


const pause = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const T0 = () => Date.now() - 30 * MIN;
const ins = async (rows: Array<{ uuid: string; content: string; at: number }>) => {
  for (let i = 0; i < rows.length; i += 25) await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: rows.slice(i, i + 25).map((r) => ({ message_uuid: r.uuid, role: "assistant", content: r.content, timestamp: r.at })) } as any);
};



describe("the review window and the recovery of a failed read", () => {
  test("A: the same session mounted twice, the second view closes: Delete now still works", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    await act(async () => { setTwo(true); }); await pause(200);
    expect((await reviewDeleteNow(ID)).status).toBe("ready");
    await act(async () => { setTwo(false); }); await pause(500);
    const r = await reviewDeleteNow(ID);
    await close();
    expect(r.status).toBe("ready");
  }, 30000);
  test("B: switch from A (read pending) to B, B's read fails, then A's read fails: B is not left empty", async () => {
    await reset(); const now = Date.now();
    for (let i = 0; i < 3; i++) await user.mutation(api.messages.addMessages, { conversation_id: ID2, messages: [{ message_uuid: "z" + i, role: "assistant", content: "b" + i, timestamp: now - 1000 * (10 - i) }] } as any);
    await ins([{ uuid: "a", content: "a", at: now - 5000 }]);
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    let failA!: () => void; let failB!: () => void;
    snapFail[ID] = [new Promise<void>((r) => { failA = r; })]; snapFail[ID2] = [new Promise<void>((r) => { failB = r; })];
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); }); await pause(300);
    await act(async () => { setCur(ID2); }); await pause(300);
    failB(); await pause(20); failA();
    await pause(5000);
    const got = (st().messages[ID2] ?? []).map((m: any) => m.content);
    // and a live message
    await user.mutation(api.messages.addMessages, { conversation_id: ID2, messages: [{ message_uuid: "live", role: "assistant", content: "live", timestamp: Date.now() }] } as any);
    await pause(3000);
    const got2 = (st().messages[ID2] ?? []).map((m: any) => m.content);
    await close();
    expect({ got, got2 }).toEqual({ got: ["b0", "b1", "b2"], got2: ["b0", "b1", "b2", "live"] });
  }, 30000);
  test("B2: a single failed first read recovers", async () => {
    await reset(); const now = Date.now(); await ins([{ uuid: "a", content: "a", at: now - 5000 }]);
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    snapFail[ID] = [Promise.resolve()];
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); }); await pause(5000);
    const got = shown(); await close(); expect(got).toEqual(["a"]);
  }, 30000);
  test("B3: 0 messages then some", async () => {
    await reset(); useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); }); await pause(1500);
    await say("n1", "first", Date.now()); await pause(1500); await say("n2", "second", Date.now()); await pause(1500);
    const got = shown(); await close(); expect(got).toEqual(["first", "second"]);
  }, 30000);
  test("every read for a press carries its own nonce", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    nonces.length = 0;
    await reviewDeleteNow(ID); await reviewDeleteNow(ID);
    await close();
    expect(nonces).toHaveLength(2);
    expect(nonces.every((n) => typeof n === "string" && n.length > 0)).toBe(true);
    expect(nonces[0]).not.toBe(nonces[1]);
  }, 30000);
  test("the window reports the Convex client's own connection, and the last window mounted is the one asked", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    expect(reviewConnected(ID)).toBe(true);
    link.up = false;
    expect(reviewConnected(ID)).toBe(false);
    // A second window of the same session, up: it answers for the session while it is mounted, and the first one again when it goes.
    await act(async () => { setTwo(true); }); await pause(200);
    expect(reviewConnected(ID)).toBe(false);
    link.up = true;
    expect(reviewConnected(ID)).toBe(true);
    await act(async () => { setTwo(false); }); await pause(200);
    expect(reviewConnected(ID)).toBe(true);
    await close();
  }, 30000);
  test("a window over a page of messages whose rows were dropped fills again", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await ins(Array.from({ length: 260 }, (_, i) => ({ uuid: `m${i}`, content: `row ${i}`, at: t + i * 1000 })));
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    await wait("the newest page", () => shown().length > 0);
    // Long enough for the recovery poll to settle the count (the window holds a page, the rest is older).
    await pause(3500);
    const held = shown().length;
    expect(held).toBeLessThan(260);
    await act(async () => { st().dropConversationContent(ID); });
    await wait("the window to fill again", () => shown().length > 0, 8000);
    const got = shown(); await close();
    expect(got.at(-1)).toBe("row 259");
  }, 60000);
  test("a read that keeps failing is asked again after a growing wait, not every second", async () => {
    await reset(); const now = Date.now(); await ins([{ uuid: "a", content: "a", at: now - 5000 }]);
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    snapFail[ID] = Array.from({ length: 20 }, () => Promise.resolve());
    snapshots.count = 0;
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); }); await pause(6000);
    const asked = snapshots.count; snapFail[ID] = []; await close();
    // The first read, then 2 s later, then 4 s after that: three in six seconds, not six.
    expect(asked).toBeLessThanOrEqual(3);
    expect(asked).toBeGreaterThanOrEqual(2);
  }, 30000);
  test("another session's unanswered read does not hold this one's isLoadingNewer", async () => {
    await reset(); const now = Date.now();
    for (let i = 0; i < 3; i++) await user.mutation(api.messages.addMessages, { conversation_id: ID2, messages: [{ message_uuid: "y" + i, role: "assistant", content: "c" + i, timestamp: now - 1000 * (10 - i) }] } as any);
    await ins([{ uuid: "a", content: "a", at: now - 5000 }]);
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    let release!: () => void;
    snapFail[ID] = [new Promise<void>((r) => { release = r; })];
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); }); await pause(300);
    expect((globalThis as any).__conv.isLoadingNewer).toBe(true);
    await act(async () => { setCur(ID2); });
    await wait("the second session's rows", () => (st().messages[ID2] ?? []).length === 3);
    await pause(300);
    const loading = (globalThis as any).__conv.isLoadingNewer;
    release(); await pause(300); await close();
    expect(loading).toBe(false);
  }, 30000);
  test("D: the window's rows are dropped while it is open (summary then full again)", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "u", content: "one", at: t }, { uuid: "z", content: "two", at: t + 300_000 }]);
    await pause(1200);
    await act(async () => { st().dropConversationContent(ID); });
    await pause(4000);
    const got = shown(); await close(); expect(got).toEqual(["one", "two"]);
  }, 30000);

  test("C2: real flow: closed window, row deleted by uuid and synced again with other text, reopened from cache", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "u", content: "part", at: t }, { uuid: "z", content: "tail", at: t + 1000 }]);
    await pause(1200); await close();
    await user.mutation(api.messages.deleteMessagesByUuid, { conversation_id: ID, message_uuids: ["u"] } as any);
    await say("u", "whole answer", t);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); }); await pause(2500);
    const a = await reviewDeleteNow(ID), b = await reviewDeleteNow(ID);
    const got = shown(); await close();
    expect([b.status, got]).toEqual(["ready", ["whole answer", "tail"]]);
  }, 30000);
});
