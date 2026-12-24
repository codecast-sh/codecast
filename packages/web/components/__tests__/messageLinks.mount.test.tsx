import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// The Share menu's message links: only this session's, each turned off on the
// press, with no wait for the server.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
const realSync = { ...(await import("../../hooks/useSyncCollection")) };
mock.module("../../hooks/useSyncCollection", () => ({ ...realSync, useSyncCollection: () => ({ ready: true }) }));
const { createRoot } = await import("react-dom/client");
const { MessageLinks } = await import("../MessageLinks");
const { useInboxStore } = await import("../../store/inboxStore");

let root: Root | null = null;
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); mock.restore(); });

const row = (id: string, conversation_id: string, created_at: number) => ({ _id: id, conversation_id, message_id: `m-${id}`, messages: 1, preview: `text ${id}`, created_at });
const button = (box: HTMLElement, name: string) => [...box.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;

test("lists this session's links newest first, and turning them off paints at once", async () => {
  const sent: unknown[][] = [];
  useInboxStore.setState({
    messageLinks: { a: row("a", "c1", 1), b: row("b", "c1", 2), c: row("c", "c1", 3), z: row("z", "c2", 4) },
  } as any);
  const owner = Symbol("test");
  (useInboxStore.getState() as any)._setDispatch(async (name: string, args: unknown[]) => { sent.push([name, ...args]); }, { owner });
  const box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(() => root!.render(<MessageLinks conversationId="c1" />));
  expect([...box.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["text cTurn off", "text bTurn off", "text aTurn off"]);

  await act(() => button(box, "Turn off the link to text b").click());
  expect(box.textContent).not.toContain("text b");
  await act(() => button(box, "Turn off all").click());
  expect(box.textContent).toBe("");
  expect(Object.keys(useInboxStore.getState().messageLinks)).toEqual(["z"]);
  expect(sent.map((s) => s.slice(0, 3))).toEqual([["turnOffMessageLinks", "c1", ["b"]], ["turnOffMessageLinks", "c1"]] as any);
});
