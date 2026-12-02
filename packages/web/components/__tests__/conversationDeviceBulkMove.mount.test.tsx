// ct-104811: the conversation's device menu (RunOnDeviceItems, opened from the
// header machine pill) offers only per-session "Move to X" rows. When the open
// conversation is part of a ticked inbox multi-selection, the menu must offer
// the existing bulk move for the whole selection ("Move N selected sessions…"),
// so moving several sessions to one machine is one pass, not one menu each.
// When the conversation is not in a selection, single-session rows stay.
//
// Run: bun test --timeout 120000 components/__tests__/conversationDeviceBulkMove.mount.test.tsx
import { test, expect, beforeAll, afterEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../DeviceBadge");
let menu: typeof import("../ui/dropdown-menu");
let selection: typeof import("../../lib/inboxSelection");

const device = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  _id: id, device_id: id, hostname: name, name, display_name: name, device_name: name, platform: "darwin", is_remote: false, online: true, last_seen: 1, local_project_roots: [], ...extra,
});

const storeState: Record<string, any> = {
  sessions: {
    conv1: { _id: "conv1", title: "One", owner_device_id: "lap" },
    conv2: { _id: "conv2", title: "Two", owner_device_id: "lap" },
    conv3: { _id: "conv3", title: "Three", owner_device_id: "lap" },
  },
  conversations: {},
  currentUser: { _id: "u1" },
  clientState: { ui: {} },
  machineRoster: [device("lap", "Laptop"), device("aws", "Union AWS 128GB", { is_remote: true })],
  migrationBatches: [],
  sessionCommands: {},
  localDeviceId: "lap",
  getConvexId: (id: string) => id,
  setMachineRoster() {},
  syncTable() {},
  openPalette() {},
};

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "DOMRect", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");

  const useInboxStore = Object.assign((selector?: (s: typeof storeState) => unknown) => (selector ? selector(storeState) : storeState), {
    getState: () => storeState,
    setState() {},
    subscribe: () => () => {},
  });
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore }));
  const realQnt = await import("../../hooks/useQueryNoThrow");
  mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQnt, useQueryNoThrow: () => ({ data: undefined, error: undefined }) }));
  const realSyncDevices = await import("../../hooks/useSyncDevices");
  mock.module("../../hooks/useSyncDevices", () => ({ ...realSyncDevices, useSyncDevices: () => ({ ready: true }) }));
  const realSyncCollection = await import("../../hooks/useSyncCollection");
  mock.module("../../hooks/useSyncCollection", () => ({ ...realSyncCollection, useSyncCollection: () => ({ ready: true }) }));
  mock.module("convex/react", () => ({ useMutation: () => () => Promise.resolve(), useQuery: () => undefined, useConvex: () => ({}) }));

  ({ createRoot } = await import("react-dom/client"));
  menu = await import("../ui/dropdown-menu");
  selection = await import("../../lib/inboxSelection");
  mod = await import("../DeviceBadge");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => { if (root) React.act(() => root!.unmount()); root = null; selection.useInboxSelection.getState().clear(); });

function mount(conversationId: string) {
  const h = React.createElement;
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(
    h(menu.DropdownMenu, { open: true, modal: false },
      h(menu.DropdownMenuTrigger, { asChild: true }, h("button", null, "machine")),
      h(menu.DropdownMenuContent, null,
        h(mod.RunOnDeviceItems, { conversationId, ownerDeviceId: "lap" }),
      ),
    ),
  ));
}
const items = () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].map((el) => el.textContent ?? "");
const menuText = () => document.body.textContent ?? "";

test("with the open conversation among 3 ticked sessions, the device menu offers the bulk move for all 3", () => {
  selection.useInboxSelection.getState().set(["conv1", "conv2", "conv3"]);
  mount("conv1");
  // Single-session rows render (sanity: the menu mounted).
  expect(items().some((t) => t.includes("Union AWS 128GB"))).toBe(true);
  // The miss: no entry moves the whole selection from here.
  expect(menuText()).toMatch(/Move 3 selected sessions/);
});

test("with no selection, single-session rows stay and a multi-session entry is offered", () => {
  mount("conv1");
  expect(items().some((t) => t.includes("Move to Union AWS 128GB"))).toBe(true);
  expect(items().some((t) => /\bsessions\b/i.test(t))).toBe(true);
});
