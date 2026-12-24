// Delete now compares the window with the server along its WHOLE length, not only the newest page (store/temporaryReview judgeRead,
// sessionDelete.readForPress `from` and `range`). The cases are Ashot's of 2026-12-23 and the ones the fix has to think about, through the
// real hook and the server's own functions (the sim backend runs convex's handlers over a fake db). Each name says the rule the case
// holds: no press deletes while a row the server holds at or after the oldest row on screen is missing or different on screen, and a
// second press always works (never a dead end, never an exception, never an open dialog over a window that was not compared).
// Run: bun test --isolate --timeout 240000 hooks/__tests__/useConversationMessages.deleteNowRange.mount.test.tsx
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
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
const gen = genTeamWorld({ users: ["ada"], teams: [], rowsPerUser: 1, seed: 3, epoch: inboxEpoch(Date.now()) });
const userId = gen.users[0]._id;
const per = gen.perUser.ada as any;
const tables: Record<string, any[]> = {
  users: gen.users, teams: gen.teams, team_memberships: gen.team_memberships, ...per,
  conversations: [...(per.conversations ?? []), { _id: ID, _creationTime: Date.now() - 5e6, user_id: userId, agent_type: "claude_code", session_id: "probe-session", started_at: Date.now() - 5e6, updated_at: Date.now() - 60_000, message_count: 0, status: "active", is_private: true, team_visibility: "private", title: "Probe", workspace: `user:${userId}` }],
  messages: [], pending_messages: [], inbox_hides: [], temporary_sessions: [], temporary_session_settings: [], deleted_sessions: [],
};
const backend = makeSimBackend({ tables, now: Date.now, rngFor: () => Math.random, modules: { sessionDelete: () => import("@codecast/convex/convex/sessionDelete") }, mintId: (t, n) => convexIdFor(`${t}:${n}`) });
const real = backend.clientFor({ kind: "user", userId });
const { getFunctionName } = await import("convex/server");
/** Every read of a newest page (a snapshot) goes through here, so a test can count them and hold them back. */
const snapshots = { count: 0, hold: null as Promise<void> | null, sizes: [] as number[] };
const reads = { fail: false, noRange: false, args: [] as any[] };
const fwd = { count: 0, args: [] as number[], hold: null as Promise<void> | null };
let tailHold: Promise<void> | null = null;
let TARGET: string | undefined;
const user = {
  query: async (fn: any, args: any) => {
    if (getFunctionName(fn) === "conversations:listMessages") { snapshots.count++; snapshots.sizes.push(args.paginationOpts?.numItems); if (snapshots.hold) await snapshots.hold; }
    if (getFunctionName(fn) === "sessionDelete:readForPress") {
      if (reads.fail) throw new Error("offline");
      reads.args.push(args);
      // A server older than the field: it answers with no range, whatever the window asked.
      if (reads.noRange) { const { range, ...older } = (await real.query(fn, args)) as any; return older; }
    }
    if (getFunctionName(fn) === "conversations:getNewMessages") { fwd.count++; fwd.args.push(args.after_timestamp); if (fwd.hold) { const r = await real.query(fn, args); await fwd.hold; return r; } }
    if (getFunctionName(fn) === "conversations:listMessagesTail" && tailHold) await tailHold;
    return real.query(fn, args);
  },
  mutation: (fn: any, args: any) => real.mutation(fn, args),
};

const convexReal = { ...(await import("convex/react")) };
const realQuery = { ...(await import("../useQueryNoThrow")) };
// Live only while this file's tests run (beforeAll to afterAll), so a file that shares the process never sees them.
beforeAll(() => {
  mock.module("convex/react", () => ({ ...convexReal, useConvex: () => ({ query: (fn: any, args: any) => user.query(fn, args), connectionState: () => ({ isWebSocketConnected: !conn.down }) }) }));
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
const { reviewDeleteNow, startDeleteNow } = await import("../../store/temporaryReview");
const { serverTimeNow } = await import("../../store/temporaryDelete");
/** The press a window makes from a ready review: its three values, and its own time on the server's clock (what the slice adds). */
const named = (w: any) => { const { stamp, ...rest } = w; return { ...rest, ...(stamp ? { at: serverTimeNow(stamp) } : {}) }; };
const { settledDeleteNow } = await import("../../store/temporaryDelete");
const { requestTailRefetch } = await import("../../store/temporarySlice");
const { makeAppDispatch } = await import("../../lib/hostedKick");
const { enqueueDispatch, loadOutbox, removeDispatch, _reopenForTests } = await import("../../store/idbCache");
const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
await _reopenForTests({ indexedDB, IDBKeyRange });
const { act } = React;
const { createRoot } = await import("react-dom/client");

function Probe() {
  const r = useConversationMessages(ID, TARGET); (globalThis as any).__conv = r;
  return h("div", null);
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


// Ashot's cases for the new Delete now (#634, 2026-12-23), through the real hook, the pill's own first call (startDeleteNow), the store's
// action and dispatch (makeAppDispatch) and the server's own functions. Each name says the rule.
const conn = { down: false, beforeSend: null as null | (() => Promise<void>) };
/** The dispatch the app builds, its call going to the server's deleteTemporaryNow with the press the store made, and the real outbox. */
function wire() {
  conn.down = false; conn.beforeSend = null;
  st()._setOutbox(enqueueDispatch, removeDispatch, loadOutbox);
  st()._setDispatch(makeAppDispatch(async (a) => {
    if (conn.beforeSend) await conn.beforeSend();
    if (conn.down) throw new Error("Network connection lost");
    if (a.action !== "deleteTemporaryNow") return null;
    return user.mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: ID, press: (a.result as any).press } as any);
  }, async () => {}));
  const r = row();
  useInboxStore.setState({ temporarySessions: { [ID]: { _id: r._id, conversation_id: ID, phase: r.phase, created_at: r.created_at, delete_at: Date.now() + HOUR, rev: r.rev } } } as any);
}
/** What the pill does, then the dialog's confirm: the line that says why no dialog opened, or what the press came to. */
async function confirm(): Promise<{ why: string | null; error?: string; outcome?: any }> {
  const why = await startDeleteNow(ID);
  if (why) return { why };
  try { return { why: null, outcome: await settledDeleteNow(st() as any, ID) }; } catch (e) { return { why: null, error: String((e as Error).message) }; }
}
const gone = () => row().phase === "expired";
/** Nothing live reaches the window: the tail, the read forward and the snapshot a raised revision asks for all wait. */
const stallAll = () => {
  const back = stall();
  let rel!: () => void;
  snapshots.hold = new Promise<void>((r) => { rel = r; });
  return () => { snapshots.hold = null; rel(); back(); };
};
/** What the screen draws (a window opened on a message link draws rows the store's own window does not hold). */
const onScreen = () => ((globalThis as any).__conv?.conversation?.messages ?? []).map((m: any) => m.content);
const LOADED = "New messages just loaded. Look at them, then press Delete now again";


/** The session's rows as the server serves them, oldest first (the server's own order, ties included). */
const serverOrder = async () => [...((await real.query(api.conversations.listMessages, { conversation_id: ID, paginationOpts: { numItems: 5000, cursor: null } } as any)) as any).page].reverse();
/** The rows a press would delete unseen: every server row from the oldest row on screen up, that the screen does not show. */
const unseen = async () => {
  const on = st().messages[ID] ?? [];
  const all = await serverOrder();
  const at = all.findIndex((m: any) => String(m._id) === String(on[0]?._id));
  const ids = new Set(on.map((m: any) => String(m._id)));
  return (at >= 0 ? all.slice(at) : all.filter((m: any) => m.timestamp >= (on[0]?.timestamp ?? Infinity))).filter((m: any) => !ids.has(String(m._id)));
};
const clear = () => useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
const markIfNeeded = async () => { if (!row()) await user.mutation(api.sessionDelete.markTemporary, { conversation_id: ID } as any); };
async function mount(minRows: number) {
  root = createRoot(document.getElementById("root")!);
  await act(async () => { root!.render(h(Probe)); });
  await wait("the window", () => shown().length >= minRows);
}
const flat = (n: number, at: (i: number) => number, tag = "r") => Array.from({ length: n }, (_, i) => ({ uuid: `${tag}${i}`, content: `${tag} ${i}`, at: at(i) }));
/** The press the way the pill makes it: the line that says why no dialog opened (null when it did), and whether it deleted. After every
 *  press that deleted, no row from the oldest on screen up was missing from the screen: the rule itself. */
async function press() {
  const before = await unseen();
  const r = await confirm();
  if (r.why === null) expect(before.map((m: any) => m.content)).toEqual([]);
  return r;
}
const more = async () => { await act(async () => { (globalThis as any).__conv.loadOlder(); }); await pause(400); };

// A case that fails leaves nothing behind for the next: the window unmounted and every held read let go.
afterEach(async () => { tailHold = null; fwd.hold = null; snapshots.hold = null; reads.noRange = false; await close(); });

describe("Delete now compares the rows the window shows behind the newest page", () => {
  test("case 1: a row dated ahead, the window closed while 320 messages arrive, then reopened: the 120 it never showed are put on screen first, and the second press deletes", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins([...flat(199, (i) => now - 5 * HOUR + i * 1000), { uuid: "fast", content: "dated ahead", at: now + 10 * MIN }]);
    clear(); await mount(200); await close();
    await ins(flat(320, (i) => now - 4 * HOUR + i * 1000, "late"));
    wire(); const release = stall();
    await mount(200); await pause(300);
    expect(shown().some((c: string) => c.startsWith("late"))).toBe(false);
    const first = await press();
    expect(first.why).toBe(LOADED);
    expect(gone()).toBe(false);
    expect(await unseen()).toEqual([]);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
    release();
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("case 2: the window is open and its live reads stall while 320 messages arrive: the rows behind the page are put on screen first", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins([...flat(199, (i) => now - 5 * HOUR + i * 1000), { uuid: "fast", content: "dated ahead", at: now + 10 * MIN }]);
    clear(); await mount(200); await pause(1200);
    const release = stall();
    await ins(flat(320, (i) => now - 4 * HOUR + i * 1000, "late")); await pause(300);
    expect((await press()).why).toBe(LOADED);
    expect(gone()).toBe(false);
    release();
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("case 3: 250 rows loaded and a late one lands behind the newest 200: it is behind the page, the window is replaced, the second press deletes, and paging up brings the late row", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(250, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await more(); await wait("250 rows", () => shown().length === 250);
    wire(); const release = stallAll();
    await ins([{ uuid: "behind", content: "LATE BEHIND", at: now - 5 * HOUR + 20_500 }]); await pause(200);
    expect(shown()).not.toContain("LATE BEHIND");
    expect((await press()).why).toBe(LOADED);
    expect(gone()).toBe(false);
    expect(shown().length).toBe(200);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
    release();
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("case 4: 250 rows loaded, a row behind the newest 200 is edited and Delete now pressed at once: the old words are not on screen at the press, and nothing is deleted before the person looked", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(250, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await more(); await wait("250 rows", () => shown().length === 250);
    wire(); const release = stallAll();
    await say("r10", "NEW WORDS", now - 5 * HOUR + 10_000); await pause(100);
    expect(shown()).toContain("r 10");
    const first = await press();
    expect(first.why).toBe(LOADED);
    expect(gone()).toBe(false);
    expect(shown()).not.toContain("r 10");
    release();
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("rows of one time: a page that begins in the middle of ten rows with one timestamp opens its dialog at the first press and deletes (the rows before it are older, not missing)", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    const same = Array.from({ length: 10 }, (_, i) => ({ uuid: `s${i}`, content: `same ${i}`, at: now - 4 * HOUR }));
    await ins([...same, ...flat(195, (i) => now - 3 * HOUR + i * 1000)]);
    clear(); await mount(200); await pause(500);
    expect(shown().filter((c: string) => c.startsWith("same"))).toHaveLength(5);
    wire();
    const r = await press();
    expect(r.why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("rows of one time shown whole: a new row shifts the page into the middle of them, the rows before the page are the window's own and not missing", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    const same = Array.from({ length: 10 }, (_, i) => ({ uuid: `s${i}`, content: `same ${i}`, at: now - 4 * HOUR }));
    await ins([...same, ...flat(190, (i) => now - 3 * HOUR + i * 1000)]);
    clear(); await mount(200); await more(); await wait("all", () => shown().length === 200);
    wire(); const release = stall();
    await ins(flat(3, (i) => now - 2 * HOUR + i * 1000, "new")); await pause(200);
    const first = await press();
    expect(first.why).toBe(LOADED);
    // Added, not replaced: the window keeps the rows behind the page.
    expect(shown().length).toBe(203);
    release();
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("the window's oldest row is gone from the server, or is the window's own: the range starts at the oldest row the server knows, and the first press opens", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(250, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await more(); await wait("250 rows", () => shown().length === 250);
    wire();
    await user.mutation(api.messages.deleteMessagesByUuid, { conversation_id: ID, message_uuids: ["r0"] } as any);
    // A row the window wrote that the server has not echoed, older than every other.
    useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [ID]: [{ _id: "local-1", message_uuid: "local-1", role: "user", content: "mine", timestamp: now - 9 * HOUR, _isOptimistic: true }, ...s.messages[ID]] } }) as any);
    reads.args.length = 0;
    const r = await press();
    expect(r.why).toBeNull();
    expect(reads.args[0].from).toMatchObject({ timestamp: now - 5 * HOUR });
    expect(gone()).toBe(true);
    await close();
  }, 120000);

  test("a very long window (3,000 rows loaded) is not read to its end: the answer says the range was not read, the page replaces the window, the second press deletes, and nothing throws", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(3000, (i) => now - 6 * HOUR + i * 1000));
    clear(); await mount(200);
    const all = await serverOrder();
    useInboxStore.getState().setMessages(ID, all as any, { hasMoreAbove: false, initialized: true });
    expect(shown().length).toBe(3000);
    wire();
    const first = await press();
    expect(first.why).toBe(LOADED);
    expect(gone()).toBe(false);
    expect(shown().length).toBe(200);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 240000);

  test("a server older than the field sends no range: a window that holds more than the page is replaced, and one that does not goes on", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(250, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await more(); await wait("250 rows", () => shown().length === 250);
    wire(); reads.noRange = true;
    expect((await press()).why).toBe(LOADED);
    expect(shown().length).toBe(200);
    // The window now shows the page and no more: nothing lies behind it that was not compared.
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    reads.noRange = false;
    await close();
  }, 120000);

  test("after a replace, paging up from the window brings every missing row, one page at a time, and has_more_above ends false", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(450, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await more(); await wait("older rows", () => shown().length >= 399); // a page of 200 begins with the oldest row held
    wire(); const release = stallAll();
    await ins([{ uuid: "behind", content: "LATE BEHIND", at: now - 5 * HOUR + 100_500 }]); await pause(200);
    expect((await press()).why).toBe(LOADED);
    expect(shown().length).toBe(200);
    release();
    await more(); await more(); await wait("everything", () => shown().length === 451);
    expect(shown()).toContain("LATE BEHIND");
    expect(st().pagination[ID]?.hasMoreAbove).toBe(false);
    expect(await unseen()).toEqual([]);
    await close();
  }, 120000);

  test("rows read for rows that landed below the newest one are added only where they join the window: a read that does not reach it goes on, and past its bound it replaces the window", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins([...flat(199, (i) => now - 5 * HOUR + i * 1000), { uuid: "fast", content: "dated ahead", at: now + 10 * MIN }]);
    clear(); await mount(200); await pause(1200);
    const release = stall();
    await ins(flat(320, (i) => now - 4 * HOUR + i * 1000, "late")); await pause(200);
    await act(async () => { requestTailRefetch(ID); });
    await wait("joined", () => shown().length === 520);
    expect(await unseen()).toEqual([]);
    expect(shown()).toContain("late 0");
    // Past the bound (five pages), the newest rows take the window's place and the older ones wait behind "load older".
    await ins(flat(1100, (i) => now - 3 * HOUR + i * 1000, "huge")); await pause(200);
    await act(async () => { requestTailRefetch(ID); });
    await wait("replaced", () => shown().length === 1000);
    expect(await unseen()).toEqual([]);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
    release();
    await close();
  }, 240000);

  test("rows read for a window that holds only the newest few, all of them newer than the read's oldest row, join it at the first page", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(700, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await pause(500);
    const release = stall();
    await act(async () => { st().setMessages(ID, (st().messages[ID] ?? []).slice(-5), { hasMoreAbove: false, initialized: true }); }); // false: nothing else fills the window from above
    const before = snapshots.count;
    await act(async () => { requestTailRefetch(ID); });
    await wait("joined", () => shown().length === 200);
    await pause(300);
    expect(snapshots.count - before).toBe(1);
    expect(shown().length).toBe(200);
    expect(await unseen()).toEqual([]);
    release();
    await close();
  }, 120000);

  test("a message the server wrote again under a new id, with the uuid of the row on screen: its new words are put on screen, and the second press deletes", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(60, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(60); await pause(500);
    wire(); const release = stallAll();
    await user.mutation(api.messages.deleteMessagesByUuid, { conversation_id: ID, message_uuids: ["r30"] } as any);
    await say("r30", "NEW WORDS", now - 5 * HOUR + 30_000);
    await pause(200);
    expect(shown()).toContain("r 30");
    expect((await press()).why).toBe(LOADED);
    expect(gone()).toBe(false);
    expect(shown()).toContain("NEW WORDS");
    expect(shown()).not.toContain("r 30");
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    release();
    await close();
  }, 120000);

  test("a window that begins in the middle of rows with one timestamp: load older brings the rest of them, not only what is older than that time", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins([...flat(20, (i) => now - 5 * HOUR + i * 1000, "old"), ...flat(10, () => now - 4 * HOUR, "same"), ...flat(195, (i) => now - 3 * HOUR + i * 1000)]);
    clear(); await mount(200); await pause(500);
    expect(shown().filter((c: string) => c.startsWith("same")).length).toBe(5);
    await more(); await wait("everything", () => shown().length === 225);
    expect(await serverOrder().then((all) => all.map((m: any) => m.content))).toEqual(shown());
    expect(st().pagination[ID]?.hasMoreAbove).toBe(false);
    await close();
  }, 120000);

  test("a window opened on a message link: the page does not join the older rows the store kept for the session, which the link's window never showed", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(320, (i) => now - 5 * HOUR + i * 1000));
    const all = await serverOrder();
    TARGET = String(all[290]._id);
    try {
      useInboxStore.setState({ messages: { [ID]: all.slice(0, 50) }, pagination: { [ID]: { hasMoreAbove: false, initialized: true } }, conversations: {}, sessions: {} } as any);
      const release = stall();
      root = createRoot(document.getElementById("root")!);
      await act(async () => { root!.render(h(Probe)); });
      await wait("the link's window", () => onScreen().includes("r 290"));
      await pause(300);
      expect(onScreen()).not.toContain("r 130");
      expect((await confirm()).why).toBe(LOADED);
      expect(await unseen()).toEqual([]);
      expect(shown().length).toBe(200);
      expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
      release();
    } finally { TARGET = undefined; }
    await close();
  }, 120000);

  // The window loaded all 250 rows (it says nothing is above), then a message dated before the first landed, which neither the live tail
  // nor the range from the window's oldest row reaches: the server says an older row exists, and the page replaces the window.
  test("a message dated before every row the window loaded: the window that said nothing is above is replaced by the page at the first press, and the second press deletes", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins(flat(250, (i) => now - 5 * HOUR + i * 1000));
    clear(); await mount(200); await pause(300);
    await more(); await wait("every row", () => shown().length === 250);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(false);
    wire(); const release = stall();
    await ins([{ uuid: "early", content: "dated before the first", at: now - 6 * HOUR }]);
    expect((await press()).why).toBe(LOADED);
    expect(shown().length).toBe(200);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
    expect((await press()).why).toBeNull();
    expect(gone()).toBe(true);
    // Paging up from the replaced window brings the rows behind it, the early one last.
    release();
    await close();
  }, 120000);

  // The window began at the 6th of ten rows with one timestamp; a page added later put the 4th and 5th below the 10th (the window orders
  // rows of one time as they arrived). The 6th is the window's first row and not the server's: naming it left the 4th and 5th out of the
  // comparison, and an edit to the 5th went unseen.
  test("rows of one time that the window holds out of the server's order: the oldest it names is the server's first of them, so an edit to one of the later-placed rows is not missed", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR; await markIfNeeded();
    await ins([...flat(10, () => now - 4 * HOUR, "same"), ...flat(195, (i) => now - 3 * HOUR + i * 1000)]);
    const all = await serverOrder();
    const win = [...all.slice(5, 10), all[3], all[4], ...all.slice(10)];
    useInboxStore.setState({ messages: { [ID]: win }, pagination: { [ID]: { hasMoreAbove: true, initialized: true } }, conversations: {}, sessions: {} } as any);
    const release = stallAll();
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    await pause(300);
    // The 5th row is edited behind the window's back (its live reads are held).
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: all[4].message_uuid, role: "assistant", content: "the fifth, edited", timestamp: all[4].timestamp }] } as any);
    wire();
    expect(st().messages[ID]).toHaveLength(win.length);
    const first = await press();
    expect(first.why).toBe(LOADED);
    // The window held the 5th row as it was; the read that named the 4th compared it, and the page took the window's place.
    expect(shown()).not.toContain("same 4");
    expect(shown().length).toBe(200);
    expect(await unseen()).toEqual([]);
    expect((await press()).why).toBeNull();
    release();
    await close();
  }, 120000);
});
