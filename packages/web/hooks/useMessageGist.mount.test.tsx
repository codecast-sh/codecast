// The one-line summary of a machine's message: asked for once per batch when
// the rows have been on screen a moment, kept in the store, and the message's
// own first sentence until then.
import { afterAll, expect, test } from "bun:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { useMessageGist } = await import("./useMessageGist");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const id = (c: string) => c.repeat(32);
const LONG = "The queue still lets a stale holder land. ".repeat(6);
const Row = ({ body, m }: { body: string; m: string }) => createElement("p", null, useMessageGist(body, m, id("c")));
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

test("rows on screen ask together, a short message asks for nothing, and the answer replaces the first sentence", async () => {
  const calls: any[] = [];
  const client = { action: async (_ref: unknown, args: any) => { calls.push(args); return [{ message_id: id("a"), gist: "A stale worker can still merge" }]; } };
  const host = document.createElement("div");
  const draw = () => createElement(ConvexProvider as any, { client }, createElement(Row, { body: LONG, m: id("a") }), createElement(Row, { body: LONG, m: id("b") }), createElement(Row, { body: "Merged, thanks.", m: id("d") }));
  const root = createRoot(host);
  await act(async () => root.render(draw()));
  const lines = () => [...host.querySelectorAll("p")].map((p) => p.textContent);
  expect(lines()).toEqual(["The queue still lets a stale holder land.", "The queue still lets a stale holder land.", "Merged, thanks."]);
  await wait(700);
  expect(calls).toEqual([{ conversation_id: id("c"), message_ids: [id("a"), id("b")] }]);
  expect(lines()).toEqual(["A stale worker can still merge", "The queue still lets a stale holder land.", "Merged, thanks."]);
  // Drawn again, the kept line paints at once and nothing is asked twice.
  await act(async () => root.unmount());
  await act(async () => createRoot(host).render(draw()));
  expect(lines()[0]).toBe("A stale worker can still merge");
  await wait(700);
  expect(calls).toHaveLength(1);
});

test("a message still queued for the session is asked for by its own id", async () => {
  const calls: any[] = [];
  const client = { action: async (_ref: unknown, args: any) => { calls.push(args); return [{ message_id: id("e"), gist: "The queued trigger's job." }]; } };
  const host = document.createElement("div");
  await act(async () => createRoot(host).render(createElement(ConvexProvider as any, { client }, createElement(Row, { body: LONG, m: `serverpending_${id("e")}` }))));
  await wait(700);
  expect(calls).toEqual([{ conversation_id: id("c"), message_ids: [id("e")] }]);
  expect(host.textContent).toBe("The queued trigger's job.");
});

test("losing access to a conversation's messages drops the summaries written from them, and no others", async () => {
  const { useInboxStore } = await import("../store/inboxStore");
  const st = () => useInboxStore.getState() as any;
  await act(async () => {
    st().syncTable("messageGists", [{ _id: id("1"), conversation_id: "conv-x", gist: "one" }, { _id: id("2"), conversation_id: "conv-y", gist: "two" }]);
    st().dropConversationContent("conv-x");
  });
  expect(st().messageGists[id("1")]).toBeUndefined();
  expect(st().messageGists[id("2")]?.gist).toBe("two");
});
