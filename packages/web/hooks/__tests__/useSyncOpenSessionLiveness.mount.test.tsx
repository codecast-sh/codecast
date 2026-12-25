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
const ANSWER = { liveness: { [ID]: { agent_status: "permission_blocked", claude_backend: "sdk", is_connected: true } } };
const queryNoThrow = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({
  ...queryNoThrow,
  useQueryNoThrow: (fn: any, args: unknown) => {
    asked.push(args === "skip" ? "skip" : [getFunctionName(fn), args]);
    return { data: args === "skip" ? undefined : ANSWER, error: undefined };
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
    pending: {},
  } as any);
});

function Probe() {
  useSyncOpenSessionLiveness(ID);
  return <span>{useClaudeBackend(ID).backend}</span>;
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
  expect(asked).toContainEqual(["conversations:sessionLiveness", { conversation_id: ID }]);
  expect(useInboxStore.getState().sessions[ID].agent_status).toBe("permission_blocked");
});

test("a session the overlay covers is not asked for again", async () => {
  useInboxStore.setState({ sessionsProjection: { mine: { stamps: { [ID]: { bucket: "working" } } } } } as any);
  await open();
  expect(asked.every((a) => a === "skip")).toBe(true);
});

test("before the overlay has arrived, nothing is asked: it may cover the session", async () => {
  useInboxStore.setState({ sessionsProjection: {} } as any);
  await open();
  expect(asked.every((a) => a === "skip")).toBe(true);
});
