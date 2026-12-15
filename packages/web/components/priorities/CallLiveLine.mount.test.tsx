// The /priorities live line (components/priorities/CallLiveLine): the
// viewer's newest call that feeds their priorities, "listening" while it is
// on its way, then what the listener did with it, and gone once twelve hours
// have passed since it ended. Nothing to dismiss.
// Run: cd packages/web && bun test --isolate components/priorities/CallLiveLine.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/priorities", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

let answer: any = undefined;
const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: () => ({ data: answer, error: undefined, retry() {} }),
}));
const realPill = { ...(await import("../EntityIdPill")) };
mock.module("../EntityIdPill", () => ({
  ...realPill,
  EntityIdPill: ({ shortId }: { shortId: string }) => <span data-pill={shortId}>{shortId}</span>,
}));
const { MemoryRouter } = await import("react-router");
const { CallLiveLine } = await import("./CallLiveLine");

const H = 3600_000;
let root: Root;
const render = () => act(async () => root.render(<MemoryRouter initialEntries={["/priorities"]}><CallLiveLine /></MemoryRouter>));
const line = () => document.querySelector("[data-call-live-line]");
const call = { _id: "t1", short_id: "cl-9", title: "Weekly sync", room_key: "session:c1", started_at: Date.now() - 2 * H };

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
afterAll(() => closeDomWindow(dom));

test("listening while the call is on its way; the title opens the call", async () => {
  answer = { call, ended_at: Date.now() - H, until: Date.now() + H, heard: null };
  await render();
  expect(line()?.getAttribute("data-call-live-line")).toBe("listening");
  expect(line()?.textContent).toBe("Weekly syncended ·listening");
  expect(line()?.querySelector("a")?.getAttribute("href")).toBe("/calls/cl-9");
});

test("what the listener did: the priorities it noted the call on, and the one it started", async () => {
  answer = { call, ended_at: Date.now() - H, until: null, heard: { noted: ["pri-3", "pri-5"], started: ["pri-7"] } };
  await render();
  expect(line()?.getAttribute("data-call-live-line")).toBe("heard");
  expect(line()?.textContent).toBe("Weekly syncended ·noted on pri-3pri-5·started pri-7");
  expect([...line()!.querySelectorAll("[data-pill]")].map((p) => p.getAttribute("data-pill"))).toEqual(["pri-3", "pri-5", "pri-7"]);
});

test("nothing for your priorities, when the listener took nothing from it", async () => {
  answer = { call, ended_at: Date.now() - H, until: null, heard: { noted: [], started: [] } };
  await render();
  expect(line()?.textContent).toBe("Weekly syncended ·nothing for your priorities");
});

test("gone after the window; gone once a wait ran out with nothing heard (a pass, or a run that never came); gone with no call", async () => {
  answer = { call, ended_at: Date.now() - 13 * H, until: null, heard: { noted: ["pri-3"], started: [] } };
  await render();
  expect(line()).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(document.getElementById("root")!);
  answer = { call, ended_at: Date.now() - H, until: Date.now() - 1, heard: null };
  await render();
  expect(line()).toBeNull();
  answer = null;
  await render();
  expect(line()).toBeNull();
});
