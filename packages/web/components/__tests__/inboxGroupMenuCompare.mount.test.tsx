// ct-111032: comparing groupings in the session rail. Someone trying several
// groupings in a row opens the Group by menu once and picks one after another,
// watching the rail change under it, the way the view menu's radio rows stay
// open (InboxViewOptions). And the open menu itself shows the key that cycles
// the groupings, not only the face's hover tooltip.
//
// Run: bun test components/__tests__/inboxGroupMenuCompare.mount.test.tsx
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { InboxGroup } from "../../store/clientPrefsTypes";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let InboxGroupMenu: typeof import("../InboxArrangeMenus").InboxGroupMenu;
let cycleKeys: string[];
let dom: { window: { close(): void } };

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const d = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  dom = d;
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMRect", "MutationObserver"]) {
    const v = (d.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ InboxGroupMenu } = await import("../InboxArrangeMenus"));
  const { getShortcutsForAction, formatShortcutParts } = await import("../../shortcuts/registry") as any;
  cycleKeys = formatShortcutParts(getShortcutsForAction("inbox.toggleFlatView")[0]);
}, 60_000);

afterAll(() => {
  if (root) React.act(() => root!.unmount());
  closeDomWindow(dom);
});

let root: ReturnType<typeof createRoot> | null = null;
const picks: InboxGroup[] = [];
beforeEach(() => {
  picks.length = 0;
  if (root) React.act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "<div id='root'></div>";
});

const GROUPS = ["none", "status", "reports", "project"] as const satisfies readonly InboxGroup[];

// A parent that holds the value, as the rail does, so a pick re-renders the menu.
function Harness() {
  const [value, setValue] = React.useState<InboxGroup>("none" as InboxGroup);
  return React.createElement(InboxGroupMenu, { value, groups: GROUPS, onChange: (g: InboxGroup) => { picks.push(g); setValue(g); } });
}

function mount() {
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(Harness)));
}
const open = () => React.act(() => {
  document.querySelector<HTMLElement>("[data-sv-group-menu]")!.dispatchEvent(new (window as any).PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
});
const menu = () => document.querySelector("[role=menu]");
const option = (g: string) => document.querySelector<HTMLElement>(`[data-group-option="${g}"]`);
const click = (el: Element) => React.act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });

test("picking a grouping leaves the menu open, so the next one is one press away", () => {
  mount();
  open();
  expect(menu()).not.toBeNull();
  click(option("status")!);
  expect(picks).toEqual(["status"]);
  expect(menu()).not.toBeNull();
  // The next comparison needs no reopen.
  click(option("reports")!);
  click(option("project")!);
  expect(picks).toEqual(["status", "reports", "project"]);
  expect(menu()).not.toBeNull();
});

test("the open Group by menu shows the key that cycles groupings", () => {
  mount();
  open();
  expect(cycleKeys.length).toBeGreaterThan(0);
  const caps = [...menu()!.querySelectorAll("kbd")].map((k) => k.textContent);
  expect(caps).toEqual(cycleKeys);
});
