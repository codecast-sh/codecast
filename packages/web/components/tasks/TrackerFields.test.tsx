// What an opened synced task shows of its tracker's own fields: only the ones that hold a value, one renderer per
// type, a link out in a new tab, and nothing at all for a task with no row or a value from a newer server.
// The store is read through a mounted tree (a server render would read its initial state).
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { isDetailPinned } from "../../lib/detailRows";

const feeder = { ...(await import("../../hooks/useSyncCollection")) };
mock.module("../../hooks/useSyncCollection", () => ({ ...feeder, useSyncCollection: () => ({ ready: true, error: undefined }) }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let TrackerFields: typeof import("./TrackerFields").TrackerFields;
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let dom: import("jsdom").JSDOM;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "localStorage"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ TrackerFields } = await import("./TrackerFields"));
  ({ useInboxStore } = await import("../../store/inboxStore"));
}, 60_000);
afterAll(() => {
  mock.module("../../hooks/useSyncCollection", () => feeder);
  closeDomWindow(dom);
});

const html = (task: any): string => {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(React.createElement(TrackerFields, { task })));
  const out = host.innerHTML;
  act(() => root.unmount());
  return out;
};
const held = (id: string, fields: any[]) => useInboxStore.setState({ trackerFields: { [id]: { _id: id, fields, _cachedAt: 1 } } } as any);
beforeEach(() => useInboxStore.setState({ trackerFields: {} } as any));

test("a task with no row draws nothing", () => {
  expect(html({ _id: "t1", external: { provider: "github" } })).toBe("");
});

test("a task that is not synced draws nothing even if a row exists", () => {
  held("t1", [{ key: "milestone", type: "link", text: "v2" }]);
  expect(html({ _id: "t1" })).toBe("");
});

test("GitHub: the milestone is a link that opens outside, the issue type a chip", () => {
  held("t1", [
    { key: "issue_type", type: "choice", text: "Bug" },
    { key: "milestone", type: "link", text: "v2", url: "https://github.com/acme/w/milestone/2" },
  ]);
  const out = html({ _id: "t1", external: { provider: "github" } });
  expect(out).toContain('data-tracker-field="milestone"');
  expect(out).toContain('href="https://github.com/acme/w/milestone/2"');
  expect(out).toContain('target="_blank"');
  expect(out).toContain('rel="noopener noreferrer"');
  expect(out).toContain("Bug");
  // the description's order, not the row's
  expect(out.indexOf('data-tracker-field="milestone"')).toBeLessThan(out.indexOf('data-tracker-field="issue_type"'));
});

test("Linear: number, date and choice each in their own form", () => {
  held("t1", [
    { key: "cycle", type: "choice", text: "#12" },
    { key: "estimate", type: "number", number: 5 },
    { key: "due_date", type: "date", date: "2026-12-31" },
  ]);
  const out = html({ _id: "t1", external: { provider: "linear" } });
  expect(out).toContain("#12");
  expect(out).toContain('class="tabular-nums">5<');
  expect(out).toContain('datetime="2026-12-31">Dec 31, 2026</time>');
});

test("a link with no address is text, and an address that is not a web one never becomes a link", () => {
  held("t1", [{ key: "milestone", type: "link", text: "v2", url: "javascript:alert(1)" }]);
  expect(html({ _id: "t1", external: { provider: "github" } })).not.toContain("<a ");
});

test("a field or a type from a newer server is skipped, the rest still draw", () => {
  held("t1", [
    { key: "sprint_goal", type: "choice", text: "newer key" },
    { key: "milestone", type: "rating", text: "newer type" },
    { key: "issue_type", type: "choice", text: "Bug" },
  ]);
  const out = html({ _id: "t1", external: { provider: "github" } });
  expect(out).not.toContain("newer");
  expect(out).toContain("Bug");
});

test("an open task pins its row so the cap never evicts it, and lets go when it closes", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(React.createElement(TrackerFields, { task: { _id: "t9", external: { provider: "github" } } })));
  expect(isDetailPinned("trackerFields", "t9")).toBe(true);
  act(() => root.unmount());
  expect(isDetailPinned("trackerFields", "t9")).toBe(false);
});
