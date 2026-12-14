// ct-111031: the session rail header's menus (Group by, Sort by, View options,
// Filter) must open and close without touching <body>. Radix's modal default
// puts pointer-events:none and a scroll-lock style on the body while a menu is
// open and takes them away on close; on a busy page (a long transcript, ~20k
// elements) each of those restyles the whole document, ~180ms apiece, and the
// page froze 1-2s per press. /priorities' menus already pass modal={false}
// (PrioritiesToolbar, 4c8c47bd6); the rail's must too.
//
// Run: bun test components/__tests__/railHeaderMenusNonModal.mount.test.tsx
import { test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let act: typeof import("react").act;
let menus: typeof import("../InboxArrangeMenus");
let viewOptions: typeof import("../InboxViewOptions");
let dom: import("jsdom").JSDOM;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "DOMRect", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  menus = await import("../InboxArrangeMenus");
  viewOptions = await import("../InboxViewOptions");
});

afterAll(() => closeDomWindow(dom));

/** Mount a menu, open it the way a person does, and report what the open did to <body>. */
async function bodyWhileOpen(el: React.ReactElement, trigger: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(el); });
  const before = { style: document.body.getAttribute("style") ?? "", attrs: document.body.getAttributeNames().sort().join(",") };
  const btn = host.querySelector(trigger) as HTMLElement;
  expect(btn).toBeTruthy();
  await act(async () => {
    btn.dispatchEvent(new (window as any).PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, ctrlKey: false, pointerType: "mouse" }));
  });
  const opened = document.querySelector("[role=menu]") !== null;
  const during = { style: document.body.getAttribute("style") ?? "", attrs: document.body.getAttributeNames().sort().join(",") };
  await act(async () => { root.unmount(); });
  host.remove();
  return { opened, before, during };
}

const cases: Array<[string, () => React.ReactElement, string]> = [
  ["Group by", () => React.createElement(menus.InboxGroupMenu, { value: "status", groups: ["none", "status", "plan"], onChange() {} }), "[data-sv-group-menu]"],
  ["Sort by", () => React.createElement(menus.InboxSortMenu, { value: "recent", sorts: ["recent", "created"], direction: true, oldestFirst: false, onChange() {}, onOldestFirst() {} }), "[data-sv-sort-menu]"],
  ["View options", () => React.createElement(viewOptions.InboxViewOptions, {
    subagentCount: 2, subagentRows: "rows", onSubagentRows() {}, subagentFilter: "active", onSubagentFilter() {},
    showCardBars: true, cardBars: "strip", onCardBars() {}, showFavorites: true, favorites: false, onFavorites() {},
  } as any), "[data-sv-view-options]"],
];

for (const [name, make, trigger] of cases) {
  test(`${name} menu opens without restyling <body>`, async () => {
    const { opened, before, during } = await bodyWhileOpen(make(), trigger);
    expect(opened).toBe(true);
    // Modal: body gains `pointer-events: none` (and react-remove-scroll's lock attribute/style).
    expect(during.style).not.toContain("pointer-events");
    expect(during).toEqual(before);
  });
}

// The Filter menu needs the whole inbox store to mount; its DropdownMenu is
// held to the same rule at the source, as /priorities' fix was.
test("Filter menu's DropdownMenu is non-modal", () => {
  const src = readFileSync(join(import.meta.dir, "..", "RailFilterMenu.tsx"), "utf8");
  const opens = [...src.matchAll(/<DropdownMenu(\s[^>]*)?>/g)].map((m) => m[0]);
  expect(opens.length).toBeGreaterThan(0);
  for (const tag of opens) expect(tag).toContain("modal={false}");
});
