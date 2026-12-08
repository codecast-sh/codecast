import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// A decision's thread on the card docked above the composer is one row: how
// many comments, who spoke last, the start of their words, what is new. The
// dock shares the pane with the transcript, so the thread never draws whole
// there (a five-comment thread once stood 1,956px in a 1,118px pane and left
// the transcript no height); the row opens the sheet, which holds all of it.
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));

import { useInboxStore } from "../../../store/inboxStore";
import { DecisionThreadPeek } from "../DecisionThreadPeek";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const now = Date.now();
const long = `**Alex, on "what check":** I worded that wrongly.\n\n- **The check:** it is the security review.\n${"- another line of the reply\n".repeat(60)}`;
const rows: Record<string, any> = {
  k1: { _id: "k1", decision_id: "d1", content: "where can I see this security review?", created_at: now - 3_600_000, author_kind: "user", author_user_id: "u2", author_name: "Amey" },
  k2: { _id: "k2", decision_id: "d1", content: long, created_at: now - 60_000, author_kind: "agent", agent_status: "done", author_name: "Slackbot work", decision_session_id: "c1" },
  other: { _id: "other", decision_id: "d2", content: "another card's comment", created_at: now, author_kind: "user", author_user_id: "u2", author_name: "Amey" },
};

beforeEach(() => {
  useInboxStore.setState({ decisionComments: { ...rows }, threadInbox: {} } as any);
});

async function mount(decisionId: string, onOpen = () => {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(() => root.render(<DecisionThreadPeek decisionId={decisionId} onOpen={onOpen} />));
  return { host, row: () => host.querySelector<HTMLButtonElement>("[data-decision-thread-peek]"), unmount: () => act(() => root.unmount()) };
}

test("the row counts the thread, names who spoke last, and starts their words without the markup", async () => {
  const { host, row, unmount } = await mount("d1");
  expect(row()!.getAttribute("data-decision-thread-peek")).toBe("2");
  expect(row()!.textContent).toContain("Slackbot work");
  const words = host.querySelector("[data-decision-thread-peek-words]")!.textContent!;
  expect(words.startsWith('Alex, on "what check": I worded that wrongly.')).toBe(true);
  expect(words).not.toContain("**");
  expect(words).not.toContain("\n");
  // One row whatever the reply's length: the whole of it is never in the dock.
  expect(words.length).toBeLessThanOrEqual(240);
  expect(host.querySelector("[data-decision-thread-peek-unread]")).toBeNull();
  await unmount();
});

test("pressing the row opens the thread, and what is new is counted on it", async () => {
  useInboxStore.setState({ threadInbox: { "decision:decision:d1": { _id: "decision:decision:d1", unread: 2 } } } as any);
  let opened = 0;
  const { host, row, unmount } = await mount("d1", () => { opened++; });
  expect(host.querySelector("[data-decision-thread-peek-unread]")!.textContent).toBe("2 new");
  await act(() => { row()!.click(); });
  expect(opened).toBe(1);
  await unmount();
});

test("a mention reads as its title and an image as the word, never as their markup", async () => {
  useInboxStore.setState({ decisionComments: {
    m1: { _id: "m1", decision_id: "d6", content: "see @[Fix the auth race ct-4102] and ![shot](https://x.test/a.png) before you pick", created_at: now - 5_000, author_kind: "user", author_user_id: "u2", author_name: "Amey" },
  } } as any);
  const { host, unmount } = await mount("d6");
  expect(host.querySelector("[data-decision-thread-peek-words]")!.textContent).toBe("see Fix the auth race and image before you pick");
  await unmount();
});

test("a thread with nothing in it draws nothing", async () => {
  const { row, unmount } = await mount("d3");
  expect(row()).toBeNull();
  await unmount();
});

test("a session still answering says so, and a hand-off reads as its event", async () => {
  useInboxStore.setState({ decisionComments: {
    a1: { _id: "a1", decision_id: "d4", content: "", created_at: now - 5_000, author_kind: "agent", agent_status: "thinking", author_name: "Slackbot work" },
    e1: { _id: "e1", decision_id: "d5", content: "You own the parser now.", created_at: now - 5_000, author_kind: "user", author_user_id: "u1", author_name: "Ashot", decision_event: "passed", event_to_names: ["Samvit"] },
  } } as any);
  const answering = await mount("d4");
  expect(answering.host.querySelector("[data-decision-thread-peek-words]")!.textContent).toBe("answering…");
  await answering.unmount();
  const handoff = await mount("d5");
  expect(handoff.host.querySelector("[data-decision-thread-peek-words]")!.textContent).toBe("passed to Samvit");
  await handoff.unmount();
});
