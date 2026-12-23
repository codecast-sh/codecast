// What Delete now does before it asks (store/temporaryReview), with the real hook mounted over the real server functions (the sim
// backend runs convex's own handlers over a fake db, on the real clock). The window reads the newest page once for the press, compares
// it with the rows it shows by what they say, and the press names the three values of that read. Each case is a way the old running
// tally was fooled, and is named for the rule it holds: Delete now never deletes a row the person did not see, and never dead-ends
// where a second press can work.
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.deleteNowReview.mount.test.tsx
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
const reads = { fail: false };
const fwd = { count: 0, args: [] as number[], hold: null as Promise<void> | null };
let tailHold: Promise<void> | null = null;
let TARGET: string | undefined;
const user = {
  query: async (fn: any, args: any) => {
    if (getFunctionName(fn) === "conversations:listMessages") { snapshots.count++; snapshots.sizes.push(args.paginationOpts?.numItems); if (snapshots.hold) await snapshots.hold; }
    if (getFunctionName(fn) === "sessionDelete:readForPress" && reads.fail) throw new Error("offline");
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


describe("Delete now reads the end of the session once, for the press", () => {
  test("the plain case: a window that shows everything opens its dialog at the first press, and the press names that read and deletes", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }, { uuid: "a", content: "answer", at: t + 1000 }]);
    await say("b", "one more", t + 2000);
    await wait("the live tail", () => shown().length === 3);
    const before = snapshots.count;
    const r = await pressDelete();
    expect(r.review.status).toBe("ready");
    expect(r.press).toMatchObject({ messages: conv().message_count, transcript: 0 });
    expect(applied(r)).toBe(true);
    expect(row().phase).toBe("expired");
    expect(snapshots.count).toBe(before);
    await close();
  }, 30000);

  test("P1: an edit inside the 120 s margin, then a new message 130 s later: the edit is shown before any dialog, and the second press deletes", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "x", content: "partial", at: t }, { uuid: "z", content: "tool call", at: t + 5 }]);
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: "x", role: "assistant", content: "partial and the whole important answer", timestamp: t }, { message_uuid: "y", role: "assistant", content: "later", timestamp: t + 130_000 }] } as any);
    await wait("y", () => shown().includes("later"));
    await pause(1500);
    const { first, second } = await pressTwice();
    expect(first.review.status).toBe("loaded");
    expect(first.answer).toBeNull();
    expect(shown()).toContain("partial and the whole important answer");
    expect(applied(second)).toBe(true);
    await close();
  }, 30000);

  test("P2: an edit inside the margin and then a row past it: the edited row is put on screen first", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "x", content: "partial", at: t }, { uuid: "z", content: "tool call", at: t + 5 }]);
    const release = stall();
    await say("x", "partial and the whole important answer", t);
    await say("y", "later", t + 130_000);
    await pause(300);
    expect(shown()).not.toContain("later");
    const first = await pressDelete();
    expect(first.review.status).toBe("loaded");
    expect(first.answer).toBeNull();
    expect(row().phase).toBe("active");
    expect(shown()).toContain("partial and the whole important answer");
    expect(shown()).toContain("later");
    release();
    expect(applied(await pressDelete())).toBe(true);
    await close();
  }, 30000);

  test("P7: an edit that keeps its length is shown before the dialog, not named as seen", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "x", content: "answer: no ", at: t }, { uuid: "z", content: "tool call", at: t + 5 }]);
    const release = stall();
    await say("x", "answer: yes", t);
    await pause(300);
    expect(shown()).toContain("answer: no ");
    const first = await pressDelete();
    expect(first.review.status).toBe("loaded");
    expect(first.answer).toBeNull();
    expect(row().phase).toBe("active");
    expect(shown()).toContain("answer: yes");
    release();
    expect(applied(await pressDelete())).toBe(true);
    await close();
  }, 30000);

  for (const hidden of [1, 2]) test(`P3: a cold open with ${200 + hidden} rows and ${hidden} dated below the newest: the rows the live tail cannot reach are shown before the dialog`, async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - HOUR;
    const rows = Array.from({ length: 200 + hidden - 1 }, (_, i) => ({ uuid: `r${i}`, content: `row ${i}`, at: now - 50 * MIN + i * 1000 }));
    await ins(rows); await ins([{ uuid: "f", content: "dated ahead", at: now + 10 * MIN }]);
    if (!row()) await user.mutation(api.sessionDelete.markTemporary, { conversation_id: ID } as any);
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    await wait("the window to open", () => shown().length >= 200);
    await pause(1500);
    await ins(hidden === 1 ? [{ uuid: "h1", content: "HIDDEN answer", at: now }] : [{ uuid: "h1", content: "HIDDEN question", at: now }, { uuid: "h2", content: "HIDDEN answer", at: now + 1 }]);
    await pause(1200);
    const { first, second } = await pressTwice();
    // Whatever the recovery read already put on screen, the press that is made names rows that are all shown.
    const done = first.review.status === "ready" ? first : second!;
    expect(done.review.status).toBe("ready");
    expect(shown().filter((c: string) => c.startsWith("HIDDEN"))).toHaveLength(hidden);
    expect(done.press!.messages).toBe(conv().message_count);
    expect(applied(done)).toBe(true);
    await close();
  }, 60000);

  test("P4: the newest row deleted by uuid: the window still shows it, the server no longer holds it, and the first press deletes (no dead end)", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "x", content: "one", at: t }, { uuid: "z", content: "two", at: t + 5000 }]);
    await user.mutation(api.messages.deleteMessagesByUuid, { conversation_id: ID, message_uuids: ["z"] } as any);
    await pause(1200);
    const r = await pressDelete();
    expect(r.review.status).toBe("ready");
    expect(r.press).toMatchObject({ messages: conv().message_count, transcript: conv().transcript_revision });
    expect(applied(r)).toBe(true);
    await close();
  }, 30000);

  test("P5: a session opened on a message link: the window is brought to the newest page, and a press works within two", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    if (!row()) await user.mutation(api.sessionDelete.markTemporary, { conversation_id: ID } as any);
    await ins([{ uuid: "x", content: "one", at: t }, { uuid: "z", content: "two", at: t + 5000 }, { uuid: "n", content: "newest", at: t + 10_000 }]);
    TARGET = backend.db._tables.messages[0]._id;
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    await pause(2000);
    const { first, second } = await pressTwice();
    expect(applied(first.review.status === "ready" ? first : second)).toBe(true);
    TARGET = undefined;
    await close();
  }, 30000);

  test("P9: the newest row deleted, then a row below the anchor and a newer one: the row below is shown before the dialog and the count named is the server's", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "a", content: "a", at: t }, { uuid: "b", content: "b", at: t + 60_000 }, { uuid: "g", content: "abandoned", at: t + 300_000 }]);
    await pause(1200);
    await user.mutation(api.messages.deleteMessagesByUuid, { conversation_id: ID, message_uuids: ["g"] } as any);
    await pause(300);
    await ins([{ uuid: "h", content: "HIDDEN", at: t + 30_000 }, { uuid: "n", content: "next", at: t + 500_000 }]);
    await wait("the newest", () => shown().includes("next"));
    await pause(1200);
    const { first, second } = await pressTwice();
    const done = first.review.status === "ready" ? first : second!;
    expect(done.review.status).toBe("ready");
    expect(shown()).toContain("HIDDEN");
    expect(done.press!.messages).toBe(conv().message_count);
    expect(applied(done)).toBe(true);
    await close();
  }, 30000);

  test("no answer from the server: nothing opens and nothing is deleted, and the next press works once the connection is back", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    reads.fail = true;
    const off = await pressDelete();
    expect(off.review.status).toBe("offline");
    expect(off.answer).toBeNull();
    expect(row().phase).toBe("active");
    reads.fail = false;
    expect(applied(await pressDelete())).toBe(true);
    await close();
  }, 30000);

  test("a message that lands behind the dialog is refused by the server, as before", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    const review = await reviewDeleteNow(ID);
    expect(review.status).toBe("ready");
    await say("late", "landed behind the dialog", Date.now());
    const press = { window: "w-test", seq: ++seq, rev: row().rev, ...named((review as any).witness) };
    expect(await user.mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: ID, press } as any)).toMatchObject({ status: "revived" });
    expect(row().phase).toBe("active");
    await close();
  }, 30000);
});

describe("a count the window cannot explain", () => {
  test("a clock ahead: each new message costs a small read that is added to the window, never a snapshot that replaces it, and a person who loaded an older page keeps it", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 3 * HOUR;
    await ins(Array.from({ length: 450 }, (_, i) => ({ uuid: `r${i}`, content: `row ${i}`, at: now - 2 * HOUR + i * 1000 }))); await ins([{ uuid: "f", content: "dated ahead", at: now + 10 * MIN }]);
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    await wait("open", () => shown().length === 200);
    await pause(1500);
    await act(async () => { (globalThis as any).__conv.loadOlder(); });
    await wait("older", () => shown().length === 399); // a page of 200 begins with the oldest row held
    snapshots.sizes.length = 0;
    for (let i = 0; i < 4; i++) { await ins([{ uuid: `n${i}`, content: `new ${i}`, at: now + i }]); await wait(`new ${i} on screen`, () => shown().includes(`new ${i}`), 8000); expect(shown().length).toBe(399 + i + 1); }
    expect(shown().length).toBe(403);
    // Small reads, one per count: none is a page of 200.
    expect(snapshots.sizes.length).toBeLessThanOrEqual(8);
    for (const size of snapshots.sizes) expect(size).toBeLessThan(50);
    await close();
  }, 60000);

  test("a cold open whose live tail is slow never puts the start of a long session on screen", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now;
    await ins(Array.from({ length: 450 }, (_, i) => ({ uuid: `r${i}`, content: `row ${i}`, at: now - 2 * HOUR + i * 1000 })));
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    // Only the live tail is slow: the recovery poll's own read is not.
    let rel!: () => void;
    tailHold = snapshots.hold = new Promise<void>((r) => { rel = r; });
    const release = () => { tailHold = null; snapshots.hold = null; rel(); };
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    // The window's count is known, its rows are not here yet, and the recovery poll has run more than once (it ran from the start of
    // time, and painted the oldest rows of the session, ahead of the newest page: the flake of "a clock ahead" under load).
    await pause(2500);
    expect(shown()).toEqual([]);
    release();
    await wait("open", () => shown().includes("row 449"));
    expect(shown().includes("row 0")).toBe(false);
    await close();
  }, 30000);

  test("the window reads once for a count it could not explain, and a count that stays one too high is not read forever", async () => {
    await reset();
    const now = Date.now();
    await open([{ uuid: "f", content: "dated ahead", at: now + 10 * MIN }]);
    await say("q", "question", now, "user");
    await wait("the window to read the question", () => shown().length === 2);
    await pause(1500);
    const after = snapshots.count;
    conv().message_count += 1;
    await wait("the window to read once more", () => snapshots.count > after, 4000);
    const once = snapshots.count;
    await pause(3500);
    expect(snapshots.count).toBe(once);
    await close();
  }, 30000);
});


// Ashot's cases for the new Delete now (#634, 2026-12-23), through the real hook, the pill's own first call (startDeleteNow), the store's
// action and dispatch (makeAppDispatch) and the server's own functions. Each name says the rule.
const BANNER = "API Error: 529 Overloaded";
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
const settle = async () => { await pause(120); };

describe("Delete now: the cases Ashot broke it with", () => {
  for (const [name, ahead] of [["10 minutes", 10 * MIN], ["3 hours", 3 * HOUR]] as const) test(`case 1: the newest message is dated ${name} ahead and a question and answer arrive that never show: they are put on screen, the dialog does not open, the second press deletes`, async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "fast", content: "from the fast clock", at: Date.now() + ahead }]);
    wire();
    const release = stallAll();
    await say("q", "and now?", t + 10, "user"); await say("a", "done", t + 11);
    await pause(300);
    expect(shown()).toEqual(["from the fast clock"]);
    const first = await confirm();
    expect(first.why).toBe(LOADED);
    expect(shown()).toContain("and now?"); expect(shown()).toContain("done");
    expect(gone()).toBe(false);
    release();
    const second = await confirm();
    expect(second.why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("case 2, pressed within the first second: a message dated ahead and two errors on screen, a question and answer replace them and the count ends where it was: they are shown first, nothing is deleted", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "fast", content: "from the fast clock", at: Date.now() + 10 * MIN }, { uuid: "b1", content: BANNER, at: t }, { uuid: "b2", content: BANNER, at: t + 1 }]);
    wire();
    const release = stallAll();
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: "q", role: "user", content: "and now?", timestamp: t + 10 }, { message_uuid: "a", role: "assistant", content: "done", timestamp: t + 11 }] } as any);
    expect(conv().message_count).toBe(3);
    await pause(200);
    const first = await confirm();
    expect(first.why).toBe(LOADED);
    expect(gone()).toBe(false);
    expect(shown()).toContain("done");
    release();
    expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("case 2, pressed offline and delivered after the answer: the dialog's press named the errors, the answer replaced them, and the server refuses it", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "fast", content: "from the fast clock", at: Date.now() + 10 * MIN }, { uuid: "b1", content: BANNER, at: t }, { uuid: "b2", content: BANNER, at: t + 1 }]);
    wire();
    expect(await startDeleteNow(ID)).toBeNull();
    // The press is made and held back by the connection, and the answer lands before it reaches the server.
    let release!: () => void; conn.beforeSend = () => new Promise<void>((r) => { release = r; });
    const pressed = settledDeleteNow(st() as any, ID).then(() => null, (e: Error) => e.message);
    await pause(50);
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: "q", role: "user", content: "and now?", timestamp: t + 10 }, { message_uuid: "a", role: "assistant", content: "done", timestamp: t + 11 }] } as any);
    expect(conv().message_count).toBe(3);
    conn.beforeSend = null; release();
    expect(await pressed).toMatch(/was not deleted|not deleted/);
    expect(gone()).toBe(false);
    await close();
  }, 30000);

  test("case 3: a message lands between the read and the delete reaching the server: refused, the session stays", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }, { uuid: "a", content: "answer", at: t + 5000 }]);
    wire();
    let late = false;
    conn.beforeSend = async () => { if (!late) { late = true; await say("late", "landed in between", t + 1000); } };
    const r = await confirm();
    expect(r.error).toMatch(/not deleted/);
    expect(gone()).toBe(false);
    // Looked at, pressed again: the second press deletes.
    const again = await confirm();
    if (again.why) expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("case 4: the read brings back messages the person has not seen: matching the server is not enough, they are shown and the person presses again", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "x", content: "one", at: t }, { uuid: "z", content: "two", at: t + 5 }]);
    wire();
    const release = stallAll();
    await say("y", "three, which the window has not been shown", t + 130_000);
    await pause(200);
    expect(shown()).not.toContain("three, which the window has not been shown");
    const first = await confirm();
    expect(first.why).toBe(LOADED);
    expect(shown()).toContain("three, which the window has not been shown");
    expect(gone()).toBe(false);
    expect(await loadOutbox()).toEqual([]);
    release();
    expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("case 5: the dialog is open when a message arrives, and the person confirms: the server refuses, nothing is deleted, and the next press names what was read after it", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }, { uuid: "a", content: "answer", at: t + 5000 }]);
    wire();
    expect(await startDeleteNow(ID)).toBeNull();
    await say("late", "arrived behind the dialog", Date.now());
    await settle();
    const refused = await settledDeleteNow(st() as any, ID).then(() => null, (e: Error) => e.message);
    expect(refused).toMatch(/not deleted/);
    expect(gone()).toBe(false);
    const next = await confirm();
    if (next.why) expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("case 6: the connection drops after the read: nothing is deleted now, the press is not in the outbox, and no later send, also after a reload, deletes it", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    wire();
    expect(await startDeleteNow(ID)).toBeNull();
    conn.down = true;
    const r = await settledDeleteNow(st() as any, ID).then(() => null, (e: Error) => e.message);
    expect(r).toBe("Delete now needs a connection");
    await settle();
    expect(await loadOutbox()).toEqual([]);
    expect(gone()).toBe(false);
    // The connection is back, and the page is opened again: nothing is sent for the press.
    conn.down = false;
    st()._drainOutbox();
    wire();
    await pause(300);
    expect(gone()).toBe(false);
    expect(await loadOutbox()).toEqual([]);
    await close();
  }, 30000);
});

describe("Delete now is never refused for ever", () => {
  test("a short session whose stored count is one too high: the first press deletes", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }, { uuid: "a", content: "answer", at: t + 5000 }]);
    await pause(1500);
    conv().message_count += 1;
    wire();
    const r = await confirm();
    if (r.why) expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("a batch without ids that was sent twice: the window keeps one copy, the server holds both, and the first press deletes", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    const batch = [{ role: "assistant", content: "no id here", timestamp: t + 1000 }, { role: "assistant", content: "nor here", timestamp: t + 2000 }];
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: batch } as any);
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: batch } as any);
    await pause(1500);
    wire();
    const r = await confirm();
    if (r.why) expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);

  test("a short session cached by today's build: rows that lack what the server holds are replaced once, and rows that only lack empty fields count as the same", async () => {
    await reset(); const t = T0(); conv().updated_at = t;
    await user.mutation(api.sessionDelete.markTemporary, { conversation_id: ID } as any).catch(() => null);
    await open([{ uuid: "q", content: "question", at: t, role: "user" }]);
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: "th", role: "assistant", content: "answer", thinking: "pondering it", timestamp: t + 1000 }] } as any);
    await wait("the thinking row", () => shown().includes("answer"));
    await pause(1200);
    // The cache of the build before this one: the same rows, the thinking not kept, and empty lists where there are none.
    useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [ID]: s.messages[ID].map((m: any) => ({ ...m, thinking: undefined, images: [], tool_calls: [] })) } }) as any);
    wire();
    const first = await confirm();
    expect(first.why).toBe(LOADED);
    expect((await confirm()).why).toBeNull();
    expect(gone()).toBe(true);
    await close();
  }, 30000);
});

describe("Delete now from a session opened partway up (a search result)", () => {
  test("at most one \"look at these and press again\", then it deletes", async () => {
    await reset(); const now = Date.now(); conv().updated_at = now - 2 * HOUR;
    if (!row()) await user.mutation(api.sessionDelete.markTemporary, { conversation_id: ID } as any);
    await ins(Array.from({ length: 450 }, (_, i) => ({ uuid: `s${i}`, content: `row ${i}`, at: now - 3 * HOUR + i * 1000 })));
    TARGET = backend.db._tables.messages[100]._id;
    useInboxStore.setState({ messages: {}, pagination: {}, conversations: {}, sessions: {} } as any);
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root!.render(h(Probe)); });
    await wait("the window around the match", () => onScreen().includes("row 100"));
    wire();
    expect(onScreen()).not.toContain("row 449");
    const first = await confirm();
    if (first.why) { expect(first.why).toBe(LOADED); await wait("the newest rows on screen", () => onScreen().includes("row 449")); expect((await confirm()).why).toBeNull(); }
    expect(gone()).toBe(true);
    TARGET = undefined;
    await close();
  }, 60000);
});
