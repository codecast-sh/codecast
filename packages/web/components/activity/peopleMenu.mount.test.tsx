// The Activity header's +N people menu (ct-107910), mounted in jsdom on a feed
// shaped like the one in replay rp-37896: eight people fill the header, and the
// menu holds live and idle people whose session counts read 32, 95, 66, 1528,
// 137. A person scanning that list needs a reason for its order and a way to
// jump to a name: each live person carries the same green live mark the header
// faces wear, the order explains itself (live first, then the number on each
// row never goes up), and the menu opens with a search field that narrows it.
//
// Run: bun test components/activity/peopleMenu.mount.test.tsx
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { ActivityItem } from "./activityModel";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let ActivityFilterRow: typeof import("./ActivityFilters").ActivityFilterRow;
let peopleFacets: typeof import("./activityModel").peopleFacets;
let dom: { window: { close(): void } };

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const d = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/team/activity", pretendToBeVisual: true });
  dom = d;
  const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
  Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
  for (const key of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "InputEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMRect", "MutationObserver"]) {
    const v = (d.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ ActivityFilterRow } = await import("./ActivityFilters"));
  ({ peopleFacets } = await import("./activityModel"));
}, 60_000);

let root: ReturnType<typeof createRoot> | null = null;
afterAll(async () => {
  if (root) React.act(() => root!.unmount());
  // Let the menu's positioning frames settle before the window goes.
  await new Promise((r) => setTimeout(r, 50));
  closeDomWindow(dom);
});
beforeEach(() => {
  if (root) React.act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "<div id='root'></div>";
});

// Eight busy live people take the header; the five after them fold into +N.
type Person = { id: string; name: string; sessions: number; live: number };
const PEOPLE: Person[] = [
  ...Array.from({ length: 8 }, (_, i) => ({ id: `top${i}`, name: `Top ${i}`, sessions: 200 + i, live: 10 + i })),
  { id: "alex", name: "Alexander Green", sessions: 32, live: 3 },
  { id: "nihal", name: "Nihal", sessions: 95, live: 2 },
  { id: "rzk", name: "rzk-ca", sessions: 66, live: 1 },
  { id: "krithik", name: "Krithik Suvarna", sessions: 1528, live: 0 },
  { id: "phil", name: "phil", sessions: 137, live: 0 },
];
const LIVE_IN_MENU = new Set(["alex", "nihal", "rzk"]);

function feed(): ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const p of PEOPLE) {
    for (let n = 0; n < p.sessions; n++) {
      items.push({ id: `${p.id}-${n}`, status: n < p.live ? "working" : "idle", actor: { id: p.id, name: p.name, image: null } } as unknown as ActivityItem);
    }
  }
  return items;
}

const picked: string[][] = [];
function mount() {
  picked.length = 0;
  const view = { scope: "team", people: [], project: null, needs: false, dir: null, group: "person" } as any;
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(ActivityFilterRow, {
    view,
    set: (patch: any) => { if (patch.people) picked.push(patch.people); },
    hasTeam: true,
    faces: peopleFacets(feed()),
    projects: [],
    needsCount: 0,
  })));
}

function openMenu() {
  const trigger = [...document.querySelectorAll<HTMLElement>("[data-activity-filters] [role=group] button")].find((b) => /^\+\d+$/.test(b.textContent?.trim() ?? ""));
  expect(trigger, "the +N trigger is drawn").toBeTruthy();
  React.act(() => {
    trigger!.dispatchEvent(new (window as any).PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
  });
  expect(document.querySelector("[role=menu]"), "the menu opens").toBeTruthy();
}

const menuRows = () => [...document.querySelectorAll<HTMLElement>("[role=menu] [role=menuitemcheckbox], [role=menu] [role=menuitem], [role=menu] [role=option]")];
const rowFor = (name: string) => menuRows().find((r) => r.textContent?.includes(name));
const rowNumber = (r: HTMLElement) => Number((r.textContent ?? "").match(/(\d+)\D*$/)?.[1]);
// The header faces' live mark is a green dot; a menu row carries the same one
// (or names it for a screen reader).
const hasLiveMark = (r: HTMLElement) => !!r.querySelector(".bg-sol-green, [data-live]") || /\blive\b/i.test(r.getAttribute("aria-label") ?? "");

test("every live person in the +N menu carries the green live mark, and no idle one does", () => {
  mount();
  openMenu();
  for (const p of PEOPLE.slice(8)) {
    const row = rowFor(p.name);
    expect(row, `${p.name} is in the menu`).toBeTruthy();
    expect(hasLiveMark(row!), `${p.name} ${LIVE_IN_MENU.has(p.id) ? "is live and shows" : "is idle and shows no"} live mark`).toBe(LIVE_IN_MENU.has(p.id));
  }
});

test("the +N menu's order explains itself: live first, then the number on each row never goes up", () => {
  mount();
  openMenu();
  const rows = menuRows().filter((r) => PEOPLE.slice(8).some((p) => r.textContent?.includes(p.name)));
  const read = rows.map((r) => ({ live: LIVE_IN_MENU.has(PEOPLE.find((p) => r.textContent?.includes(p.name))!.id), n: rowNumber(r) }));
  const firstIdle = read.findIndex((x) => !x.live);
  expect(read.slice(firstIdle).every((x) => !x.live), "nobody live after the first idle row").toBe(true);
  for (const group of [read.slice(0, firstIdle), read.slice(firstIdle)]) {
    const ns = group.map((x) => x.n);
    expect(ns, "within a group the printed number never goes up").toEqual([...ns].sort((a, b) => b - a));
  }
});

test("the +N menu opens with focus in a search field, and typing narrows it to matching names", () => {
  mount();
  openMenu();
  const input = document.querySelector<HTMLInputElement>("[role=menu] input, [data-radix-popper-content-wrapper] input");
  expect(input, "the menu has a search field").toBeTruthy();
  expect(document.activeElement, "focus starts in the search field").toBe(input);
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  React.act(() => {
    setValue.call(input, "KRI");
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const names = menuRows().map((r) => PEOPLE.find((p) => r.textContent?.includes(p.name))?.name).filter(Boolean);
  expect(names).toEqual(["Krithik Suvarna"]);
});
