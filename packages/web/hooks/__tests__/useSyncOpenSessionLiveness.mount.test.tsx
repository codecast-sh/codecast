import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// An open conversation the inbox overlay does not cover subscribes to its own
// status, so its header and its "Runs in" say what is true; one the overlay
// covers does not ask twice.

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const ID = "jx7open".padEnd(32, "0");
const asked: unknown[] = [];
const answers = new Map<string, unknown>();
const answer = (id: string) => {
  if (!answers.has(id)) answers.set(id, { liveness: { [id]: { agent_status: "permission_blocked", claude_backend: "sdk", is_connected: true } } });
  return answers.get(id);
};
const queryNoThrow = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({
  ...queryNoThrow,
  useQueryNoThrow: (fn: any, args: unknown) => {
    asked.push(args === "skip" ? "skip" : [getFunctionName(fn), args]);
    return { data: args === "skip" ? undefined : answer((args as any).conversation_id), error: undefined };
  },
}));
const authSettled = { ...(await import("../useServerAuthSettled")) };
mock.module("../useServerAuthSettled", () => ({ ...authSettled, useServerAuthSettled: () => true }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { useClaudeBackend } = await import("../useSessionCommands");
const { useSyncOpenSessionLiveness } = await import("../useSyncOpenSessionLiveness");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});
beforeEach(() => {
  asked.length = 0;
  // The base row as the list sends it: every liveness field stripped to null.
  useInboxStore.setState({
    currentUser: { _id: "me" },
    sessions: { [ID]: { _id: ID, user_id: "me", agent_status: null, claude_backend: null, updated_at: 1, message_count: 3 } },
    sessionsProjection: { mine: { stamps: {} } },
    clientState: { ui: {} },
    pending: {},
  } as any);
});

function Probe({ id = ID }: { id?: string }) {
  useSyncOpenSessionLiveness(id);
  return <span>{useClaudeBackend(id).backend}</span>;
}
async function open() {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const text = host.textContent;
  await act(async () => root.unmount());
  return text;
}

test("outside the overlay, the open session's own status lands on its row", async () => {
  expect(await open()).toBe("sdk");
  expect(asked).toContainEqual(["sessionLiveness:forOpen", { conversation_id: ID }]);
  expect(useInboxStore.getState().sessions[ID].agent_status).toBe("permission_blocked");
});

test("a teammate's session takes the row its answer brings: a question replaces an old Sleeping", async () => {
  const theirs = { _id: ID, user_id: "them", owned_by_me: false, title: "Theirs", updated_at: 1, message_count: 3, thread_state: "Waiting", thread_state_status: "dormant", is_pinned: true };
  useInboxStore.setState({ sessions: { [ID]: theirs } } as any);
  answers.set(ID, { liveness: { [ID]: { agent_status: "idle" } }, row: { ...theirs, updated_at: 2, thread_state: "Which one?", thread_state_status: "blocked", is_pinned: false } });
  await open();
  answers.delete(ID);
  expect(useInboxStore.getState().sessions[ID]).toMatchObject({ thread_state: "Which one?", thread_state_status: "blocked", is_pinned: false, agent_status: "idle" });
});

test("a session the overlay covers is not asked for again", async () => {
  useInboxStore.setState({ sessionsProjection: { mine: { stamps: { [ID]: { bucket: "working" } } } } } as any);
  await open();
  expect(asked.every((a) => a === "skip")).toBe(true);
});

// What the feeds send, through the store's own applier.
const feed = (scope: string, row: Record<string, unknown>) =>
  useInboxStore.getState().applyInboxLivenessPayload(scope, { liveness: { [ID]: row }, projection: { v: 1, epoch: 60_000, tally: {}, set_digest: null, truncated: [] } });

test("a live worker of a shown lead is carried without a placement: the feed covers it all the same", async () => {
  feed("mine", { agent_status: "working", claude_backend: "sdk" });
  await open();
  expect(asked.every((a) => a === "skip")).toBe(true);
});

test("the team feed covers a session while the team board runs, and stops when it does not", async () => {
  feed("team:t1", { agent_status: "working", bucket: "working" });
  useInboxStore.setState({ clientState: { ui: { inbox_scope: "team", active_team_id: "t1" } } } as any);
  await open();
  expect(asked.every((a) => a === "skip")).toBe(true);
  useInboxStore.setState({ clientState: { ui: { inbox_scope: "mine", active_team_id: "t1" } } } as any);
  await open();
  expect(asked).toContainEqual(["sessionLiveness:forOpen", { conversation_id: ID }]);
});

test("its answer leaves alone what only the feeds say: the workers' rollup stands", async () => {
  useInboxStore.setState((st: any) => ({ sessions: { [ID]: { ...st.sessions[ID], producing_until: 9e15, child_live: true, child_asking: true } } }));
  expect(await open()).toBe("sdk");
  expect(useInboxStore.getState().sessions[ID]).toMatchObject({ agent_status: "permission_blocked", producing_until: 9e15, child_live: true, child_asking: true });
});

test("before the overlay has arrived, nothing is asked: it may cover the session", async () => {
  useInboxStore.setState({ sessionsProjection: {} } as any);
  await open();
  expect(asked.every((a) => a === "skip")).toBe(true);
});

// The store tells mounted readers of a bulk write in a batch, a moment later.
const toldOfRows = () => act(async () => { await new Promise((r) => setTimeout(r, 400)); });

test("two open conversations whose rows land last each get their own status", async () => {
  const OTHER = "jx7other".padEnd(32, "0");
  const row = (id: string) => ({ _id: id, user_id: "me", agent_status: null, claude_backend: null, updated_at: 1, message_count: 3 });
  useInboxStore.setState({ sessions: {} } as any);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<><Probe /><Probe id={OTHER} /></>));
  await act(async () => { useInboxStore.getState().syncTable("sessions", [row(ID), row(OTHER)] as any); });
  await toldOfRows();
  const { sessions } = useInboxStore.getState();
  expect([sessions[ID].agent_status, sessions[OTHER].agent_status]).toEqual(["permission_blocked", "permission_blocked"]);
  await act(async () => root.unmount());
});

test("a feed that starts to carry the session before its row lands has the only word", async () => {
  const base = useInboxStore.getState().sessions[ID];
  useInboxStore.setState({ sessions: {} } as any);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => { feed("mine", { agent_status: "working", claude_backend: "sdk" }); });
  await act(async () => { useInboxStore.getState().syncTable("sessions", [base]); });
  await toldOfRows();
  expect(useInboxStore.getState().sessions[ID].agent_status).toBe("working");
  expect(asked.every((a) => a === "skip")).toBe(true);
  await act(async () => root.unmount());
});
