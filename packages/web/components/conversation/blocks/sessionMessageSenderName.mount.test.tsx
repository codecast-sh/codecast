// A message card names its sender by title on every mount once the client has
// learned that title, not only while a server query for it is answering
// (ct-102746). The replay that found it: a card read "Message from Eval-cost
// backlog and deploy pipeline" on the first visit and "Message from jx71rra"
// on two later visits, because the sender session was in neither the
// `conversations` nor the `sessions` collection and the title the server sent
// back was kept nowhere once the card unmounted.
// Run: bun test components/conversation/blocks/sessionMessageSenderName.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const SENDER_SHORT = "jx71rra";
const SENDER = {
  _id: "jx71rrapbmmrmwcjqmhzawejsx8bq9gm",
  short_id: SENDER_SHORT,
  session_id: "sess-eval-cost",
  title: "Eval-cost backlog and deploy pipeline",
  short_title: "Eval-cost",
  status: "active",
  updated_at: Date.now(),
};

const { getFunctionName } = await import("convex/server");
// The server answers the sender's webGet only while `serverAnswers` is true:
// the later visit is drawn with the query still in flight.
let serverAnswers = true;
function fakeQuery(fn: unknown, args: any) {
  if (args === "skip") return undefined;
  const name = getFunctionName(fn as any);
  if (name === "conversations:webGet") {
    if (!serverAnswers) return undefined;
    return args?.short_id === SENDER_SHORT || args?.id === SENDER._id ? SENDER : null;
  }
  return undefined;
}
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useQuery: fakeQuery, useQueries: () => ({}), useMutation: () => async () => undefined }));
const noThrow = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: (fn: unknown, args: any) => ({ data: fakeQuery(fn, args) }) }));

let dom: any;
async function mount() {
  if (!dom) {
    const { JSDOM } = await import("jsdom");
    dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh" });
    for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
      Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
    }
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  }
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { SessionMessageBlock } = await import("./systemBlocks");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(<MemoryRouter><SessionMessageBlock from={SENDER_SHORT} body="Heads-up for the WS1 lane: I'm landing a one-line production change." timestamp={Date.now() - 60_000} /></MemoryRouter>);
  });
  const header = host.querySelector("[data-cc-row-head]")?.textContent ?? "";
  await React.act(async () => root.unmount());
  host.remove();
  return header;
}

afterAll(() => { if (dom) closeDomWindow(dom); });

test("a later visit names the sender by title while the server query is still in flight", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  // The sender is in neither collection the card's resolver reads.
  useInboxStore.setState({ conversations: {}, sessions: {} } as any);

  serverAnswers = true;
  const first = await mount();
  expect(first).toContain("Eval-cost");

  serverAnswers = false;
  const later = await mount();
  expect(later).not.toContain(SENDER_SHORT);
  expect(later).toContain("Eval-cost");
});

test("a sender the server never named still reads as its short id, never blank", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  useInboxStore.setState({ conversations: {}, sessions: {} } as any);
  serverAnswers = false;
  const header = await mount();
  expect(header).toContain("Message from");
  expect(header).toContain(SENDER_SHORT);
});
