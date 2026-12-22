// What a Delete now names is what the window's loaded messages show, with the real hook mounted over the real server functions
// (the sim backend runs convex's own handlers over a fake db, on the real clock). A message dated ahead of the others (a machine whose
// clock runs fast) is the newest row, so the live tail and the recovery read ask only for rows after it: a question and an answer that
// arrive with the right time land below it and never reach the window, while the live count moves. The press must name what the
// window read, never the live count, and the window must read the end of the session again.
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.pressWitness.mount.test.tsx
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
const snapshots = { count: 0, hold: null as Promise<void> | null };
const user = {
  query: async (fn: any, args: any) => {
    if (getFunctionName(fn) === "conversations:listMessages") { snapshots.count++; if (snapshots.hold) await snapshots.hold; }
    return real.query(fn, args);
  },
  mutation: (fn: any, args: any) => real.mutation(fn, args),
};

const convexReal = { ...(await import("convex/react")) };
const realQuery = { ...(await import("../useQueryNoThrow")) };
// Live only while this file's tests run (beforeAll to afterAll), so a file that shares the process never sees them.
beforeAll(() => {
  mock.module("convex/react", () => ({ ...convexReal, useConvex: () => ({ query: (fn: any, args: any) => user.query(fn, args) }) }));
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
const { deleteWitness } = await import("../../store/temporarySlice");
const { act } = React;
const { createRoot } = await import("react-dom/client");

function Probe() {
  useConversationMessages(ID);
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
  throw new Error(`still waiting for ${what}: shown ${JSON.stringify(shown())}, live count ${(st().conversations[ID] as any)?.message_count}, witness ${JSON.stringify(st().pagination[ID]?.witness)}`);
};
const say = (uuid: string, content: string, timestamp: number, role = "assistant") =>
  user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: uuid, role, content, timestamp }] } as any);
const row = () => backend.db._tables.temporary_sessions.find((r: any) => r.conversation_id === ID);
const conv = () => backend.db._tables.conversations.find((c: any) => c._id === ID);
let seq = 0;
/** The press the window makes of what it holds right now (the store's own witness), sent to the server's own function. */
async function pressDelete() {
  useInboxStore.setState({ temporarySessions: { [ID]: { _id: row()._id, conversation_id: ID, phase: row().phase, created_at: row().created_at, rev: row().rev } } } as any);
  const press = { window: "w-test", seq: ++seq, ...deleteWitness(st() as any, ID) };
  return { press, answer: await user.mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: ID, press } as any) };
}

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
  await wait("the window to read the session", () => shown().length === rows.length && !!st().pagination[ID]?.witness);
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

// A machine whose clock runs ahead dated the newest message; the right clock dates everything after it.
for (const [label, ahead] of [["10 minutes", 10 * MIN], ["3 hours", 3 * HOUR]] as const) {
  describe(`the newest message is dated ${label} ahead`, () => {
    test("a question and an answer arrive below it: the press before the window reads them is refused, the window reads them once, and the next press deletes", async () => {
      await reset();
      const now = Date.now();
      await open([{ uuid: "f", content: "dated ahead", at: now + ahead }]);
      // Nothing new yet: a press would name what the window read.
      expect(deleteWitness(st() as any, ID)).toMatchObject({ messages: 1, transcript: 0 });
      // The window's reads of the end of the session wait, so the press below comes before the read, as a quick press does.
      let release!: () => void;
      snapshots.hold = new Promise<void>((r) => { release = r; });
      await say("q", "question", now, "user");
      await say("a", "answer", now + 1);
      await wait("the live count to reach the window", () => (st().conversations[ID] as any)?.message_count === 3);
      // The window still shows one message and the live row says three: a press names the one it read, and deletes nothing.
      expect(shown()).toEqual(["dated ahead"]);
      const early = await pressDelete();
      expect(early.press).toMatchObject({ messages: 1 });
      expect(early.answer).toMatchObject({ status: expect.stringMatching(/changed|revived/) });
      expect(row().phase).toBe("active");
      release();
      snapshots.hold = null;
      // One read of the end of the session shows them, and the press after it names three and applies.
      await wait("the window to read the new messages", () => shown().length === 3 && st().pagination[ID]?.witness?.count === 3);
      expect(shown().sort()).toEqual(["answer", "dated ahead", "question"]);
      const late = await pressDelete();
      expect(late.press).toMatchObject({ messages: 3 });
      expect(late.answer).toMatchObject({ status: "expired" });
      expect(row().phase).toBe("expired");
      await close();
    });

    test("the window reads once for a count it could not explain, and a count that stays one too high is not read forever", async () => {
      await reset();
      const now = Date.now();
      await open([{ uuid: "f", content: "dated ahead", at: now + ahead }]);
      await say("q", "question", now, "user");
      await wait("the window to read the question", () => shown().length === 2);
      const after = snapshots.count;
      // The stored count is one higher than the rows the session has: the read cannot close that gap and must not be repeated.
      conv().message_count += 1;
      await wait("the window to read once more", () => snapshots.count > after, 4000);
      const once = snapshots.count;
      await act(async () => { await new Promise((r) => setTimeout(r, 3500)); });
      expect(snapshots.count).toBe(once);
      await close();
    });
  });
}

describe("an answer that replaced two API errors", () => {
  test("a press within the second, while the window still shows the errors, is refused, and the window then shows the answer", async () => {
    await reset();
    const now = Date.now();
    await open([
      { uuid: "f", content: "dated ahead", at: now + 10 * MIN },
      { uuid: "q", content: "question", at: now, role: "user" },
      { uuid: "e1", content: "API Error: 529 Overloaded", at: now + 1 },
      { uuid: "e2", content: "API Error: 529 Overloaded", at: now + 2 },
    ]);
    expect(shown()).toContain("API Error: 529 Overloaded");
    let release!: () => void;
    snapshots.hold = new Promise<void>((r) => { release = r; });
    // The agent's real answer takes both errors away (two messages for two errors: the count ends where it was, the revision moves).
    await user.mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: "a1", role: "assistant", content: "answer one", timestamp: now + 3 }, { message_uuid: "a2", role: "assistant", content: "answer two", timestamp: now + 4 }] } as any);
    await wait("the revision to reach the window", () => ((st().conversations[ID] as any)?.transcript_revision ?? 0) > 0);
    expect(shown()).toContain("API Error: 529 Overloaded");
    const early = await pressDelete();
    expect(early.answer).toMatchObject({ status: expect.stringMatching(/changed|revived/) });
    expect(row().phase).toBe("active");
    release();
    snapshots.hold = null;
    await wait("the window to show the answer", () => shown().includes("answer two") && !shown().includes("API Error: 529 Overloaded"));
    const late = await pressDelete();
    expect(late.answer).toMatchObject({ status: "expired" });
    await close();
  });
});

describe("the plain case", () => {
  test("a message that arrives after the window opened is read by the live tail, and the press right after it applies at the first press", async () => {
    await reset();
    const now = Date.now();
    await open([{ uuid: "q", content: "question", at: now - 30_000, role: "user" }]);
    await say("a", "answer", now - 20_000);
    await wait("the window to show the answer", () => shown().length === 2 && st().pagination[ID]?.witness?.count === 2);
    const { press, answer } = await pressDelete();
    expect(press).toMatchObject({ messages: 2, transcript: 0 });
    expect(answer).toMatchObject({ status: "expired" });
    await close();
  });

  test("a window restored from the disk cache names the count it was written with, and is told the session has changed when it has", async () => {
    await reset();
    const now = Date.now();
    await open([{ uuid: "q", content: "question", at: now - 30_000, role: "user" }]);
    const cached = { messages: JSON.parse(JSON.stringify(st().messages[ID])), pagination: JSON.parse(JSON.stringify(st().pagination[ID])) };
    await close();
    // While the window was closed two messages arrived below nothing it held: its cache is the old one, witness included.
    await say("a", "answer", now - 20_000);
    await say("b", "another", now - 10_000);
    useInboxStore.setState({ messages: { [ID]: cached.messages }, pagination: { [ID]: cached.pagination }, conversations: {}, sessions: {} } as any);
    const old = await pressDelete();
    expect(old.press).toMatchObject({ messages: 1 });
    expect(old.answer).toMatchObject({ status: expect.stringMatching(/changed|revived/) });
    expect(row().phase).toBe("active");
  });
});
