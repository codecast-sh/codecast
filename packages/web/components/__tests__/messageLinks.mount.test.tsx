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
const { MemoryRouter } = await import("react-router");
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
  await act(() => root!.render(<MemoryRouter><MessageLinks conversationId="c1" /></MemoryRouter>));
  expect([...box.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["text cTurn off", "text bTurn off", "text aTurn off"]);

  await act(() => button(box, "Turn off the link to text b").click());
  expect(box.textContent).not.toContain("text b");
  await act(() => button(box, "Turn off all").click());
  expect(box.textContent).toBe("");
  expect(Object.keys(useInboxStore.getState().messageLinks)).toEqual(["z"]);
  expect(sent.map((s) => s.slice(0, 3))).toEqual([["turnOffMessageLinks", "c1", ["b"]], ["turnOffMessageLinks", "c1"]] as any);
});

test("pressing a link closes the menu, jumps on a thread, and is a plain link on the session's diff page", async () => {
  useInboxStore.setState({ messageLinks: { a: { ...row("a", "c1", 1), by: "Ada" } }, pendingNavigateId: null } as any);
  const box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  let closed = 0;
  await act(() => root!.render(<MemoryRouter><MessageLinks conversationId="c1" onNavigate={() => { closed++; }} /></MemoryRouter>));
  expect(box.querySelector("li")!.textContent).toBe("text aAdaTurn off");
  const link = box.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("/conversation/c1#msg-m-a");
  const press = async (path: string) => {
    dom.reconfigure({ url: `http://localhost${path}` });
    useInboxStore.setState({ pendingNavigateId: null } as any);
    await act(() => { link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    return useInboxStore.getState().pendingNavigateId;
  };
  expect(await press("/conversation/c1")).toBe("c1");
  expect(closed).toBe(1);
  expect(await press("/conversation/c1/diff")).toBeNull();
  expect(closed).toBe(2);
});

test("a link just turned off stays off when an answer computed before that arrives", async () => {
  const rows = [row("a", "c1", 1), row("b", "c1", 2), row("c", "c1", 3)];
  useInboxStore.setState({ messageLinks: Object.fromEntries(rows.map((r) => [r._id, r])), pending: {} } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => null, { owner: Symbol("test") });
  const box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(() => root!.render(<MemoryRouter><MessageLinks conversationId="c1" /></MemoryRouter>));
  const answer = (...ids: string[]) => act(() => realSync.applyCollectionFeed("messageLinks", rows.filter((r) => ids.includes(r._id)), undefined, { pruneAbsentScope: (r: any) => r.conversation_id === "c1" }));
  const listed = () => [...box.querySelectorAll("li a")].map((a) => a.textContent);
  await act(() => button(box, "Turn off the link to text a").click());
  await act(() => button(box, "Turn off the link to text b").click());
  expect(listed()).toEqual(["text c"]);
  await answer("b", "c"); // the first press's answer, computed before the second
  expect(Object.keys(useInboxStore.getState().messageLinks)).toEqual(["c"]);
  expect(listed()).toEqual(["text c"]);
  await answer("c");
  expect(listed()).toEqual(["text c"]);
});
