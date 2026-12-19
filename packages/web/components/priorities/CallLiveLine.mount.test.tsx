// The /priorities call banner (components/priorities/CallLiveLine): the
// viewer's newest call that feeds their priorities, "Reading it" while it is
// on its way, then the priorities it changed as one flat list, each opening
// that priority's page at the call; closed for good with its X, and gone once
// twelve hours have passed since the call ended.
// Run: cd packages/web && bun test --isolate components/priorities/CallLiveLine.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/priorities", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "MouseEvent"]) {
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
const titles: Record<string, { title: string; rank: number | null }> = {
  "pri-3": { title: "Market feedback from brokers", rank: 1 },
  "pri-5": { title: "Deploys as one system", rank: 2 },
};
const realDetail = { ...(await import("../../hooks/usePriorityDetail")) };
mock.module("../../hooks/usePriorityDetail", () => ({
  ...realDetail,
  usePriorityDetail: (id: string) => titles[id],
  useSyncPriorityDetail: (id: string | null) => { if (id) fed.push(id); return { refused: false, ready: false }; },
}));
const fed: string[] = [];
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { CallLiveLine } = await import("./CallLiveLine");

const H = 3600_000;
let root: Root;
const render = () => act(async () => root.render(<MemoryRouter initialEntries={["/priorities"]}><CallLiveLine /></MemoryRouter>));
const banner = () => document.querySelector("[data-call-live-line]");
const call = { _id: "t1", short_id: "cl-9", title: "Weekly sync", room_key: "session:c1", started_at: Date.now() - 2 * H };
const dismissed = (value: number | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, dismissed: { ...s.clientState?.dismissed, priority_call_line: value } } }));

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  dismissed(undefined);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
afterAll(() => closeDomWindow(dom));

test("reading while the call is on its way; the title opens the call", async () => {
  answer = { call, ended_at: Date.now() - H, until: Date.now() + H, heard: null };
  await render();
  expect(banner()?.getAttribute("data-call-live-line")).toBe("listening");
  expect(banner()?.textContent).toContain("Weekly sync");
  expect(banner()?.textContent).toContain("ended 1h ago");
  expect(banner()?.textContent).toContain("Reading it for your priorities");
  expect(banner()?.querySelector("[data-call-title]")?.getAttribute("href")).toBe("/calls/cl-9");
});

test("the priorities it changed, one flat list: noted ones then started ones marked New, each opening its page at the call", async () => {
  answer = { call, ended_at: Date.now() - H, until: null, heard: { noted: ["pri-3", "pri-5"], started: ["pri-7"] } };
  await render();
  expect(banner()?.getAttribute("data-call-live-line")).toBe("heard");
  const rows = [...banner()!.querySelectorAll("[data-call-changed-priority]")];
  expect(rows.map((r) => r.textContent)).toEqual(["1Market feedback from brokers", "2Deploys as one system", "pri-7New"]);
  expect(rows.map((r) => r.getAttribute("href"))).toEqual(["/priorities/pri-3?call=cl-9", "/priorities/pri-5?call=cl-9", "/priorities/pri-7?call=cl-9"]);
  expect(banner()?.textContent).toContain("ended 1h ago · changed 3 priorities");
  // Only the one the store does not hold is fed.
  expect([...new Set(fed)]).toEqual(["pri-7"]);
});

test("nothing in it for your priorities, when the listener took nothing from it", async () => {
  answer = { call, ended_at: Date.now() - H, until: null, heard: { noted: [], started: [] } };
  await render();
  expect(banner()?.textContent).toContain("Nothing in it for your priorities");
});

test("under the page's filters: only the changed priorities they keep, and gone when they keep none", async () => {
  answer = { call, ended_at: Date.now() - H, until: null, heard: { noted: ["pri-3", "pri-5"], started: ["pri-7"] } };
  const renderWith = (keeps: (id: string) => boolean) =>
    act(async () => root.render(<MemoryRouter initialEntries={["/priorities"]}><CallLiveLine keeps={keeps} /></MemoryRouter>));
  await renderWith((id) => id === "pri-5");
  const rows = [...banner()!.querySelectorAll("[data-call-changed-priority]")];
  expect(rows.map((r) => r.getAttribute("data-call-changed-priority"))).toEqual(["pri-5"]);
  expect(banner()?.textContent).toContain("changed 1 priority");
  await renderWith(() => false);
  expect(banner()).toBeNull();
  // Still reading the call: nothing to filter yet, so it stays.
  answer = { call, ended_at: Date.now() - H, until: Date.now() + H, heard: null };
  await renderWith(() => false);
  expect(banner()?.getAttribute("data-call-live-line")).toBe("listening");
});

test("closing it keeps that call gone, and a later call shows", async () => {
  const ended = Date.now() - H;
  answer = { call, ended_at: ended, until: null, heard: { noted: ["pri-3"], started: [] } };
  await render();
  await act(async () => (banner()!.querySelector("[data-call-live-close]") as HTMLButtonElement).click());
  expect((useInboxStore.getState() as any).clientState.dismissed.priority_call_line).toBe(ended);
  expect(banner()).toBeNull();
  answer = { call: { ...call, short_id: "cl-10" }, ended_at: ended + 60_000, until: null, heard: { noted: ["pri-5"], started: [] } };
  await render();
  expect(banner()?.querySelector("[data-call-changed-priority]")?.getAttribute("href")).toBe("/priorities/pri-5?call=cl-10");
});

test("Discuss in every state opens the composer on the call's draft, in the call's team folder", async () => {
  const opened: Array<[string | undefined, any]> = [];
  const realOpen = (useInboxStore.getState() as any).openCompose;
  useInboxStore.setState({ openCompose: (q: string | undefined, ctx: any) => opened.push([q, ctx]) } as any);
  try {
    for (const heard of [null, { noted: [], started: [] }, { noted: ["pri-3"], started: [] }]) {
      answer = { call: { ...call, team_id: "team1" }, ended_at: Date.now() - H, until: heard ? null : Date.now() + H, heard };
      await render();
      expect(banner()?.querySelector("[data-call-discuss]")?.textContent).toBe("Discuss");
    }
    // No folder mapped to the team: where a new session usually opens.
    await act(async () => (banner()!.querySelector("[data-call-discuss]") as HTMLButtonElement).click());
    expect(opened.map(([, ctx]) => ctx)).toEqual([undefined]);
    expect(opened[0][0]).toContain("`cast call cl-9 --transcript`");
    // Wherever the session opens, it reads the call's team's priorities.
    expect(opened[0][0]).toContain("`cast priorities ls --team team1`");
    expect(opened[0][0]!.endsWith("What I want to reshape: ")).toBe(true);
  } finally {
    useInboxStore.setState({ openCompose: realOpen } as any);
  }
});

test("gone after the window; gone once a wait ran out with nothing heard (a pass, or a run that never came); gone with no call", async () => {
  answer = { call, ended_at: Date.now() - 13 * H, until: null, heard: { noted: ["pri-3"], started: [] } };
  await render();
  expect(banner()).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(document.getElementById("root")!);
  answer = { call, ended_at: Date.now() - H, until: Date.now() - 1, heard: null };
  await render();
  expect(banner()).toBeNull();
  answer = null;
  await render();
  expect(banner()).toBeNull();
});
