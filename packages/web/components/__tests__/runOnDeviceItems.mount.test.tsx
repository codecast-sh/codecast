// The session's "Run on device" menu (RunOnDeviceItems) mounted in jsdom
// inside a forced-open Radix menu, with the roster a new member had on the
// Dec 7 setup call (cl-269): the laptop's current install, online, and the
// same laptop's install from months earlier, which minted its own device id
// and never reported again. Both read "Armens-MacBook-Air". The menu lists
// the machines a session can run on, so the old install stays out of it;
// Settings → Devices shows it as inactive and removes it. A dead machine the
// session already runs on is still listed, so the menu says where it is.
//
// Run: bun test components/__tests__/runOnDeviceItems.mount.test.tsx
import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";

restoreInboxStoreAfterAll();

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const current = {
  device_id: "937415a4dccdff9c", label: "macOS - Armens-MacBook-Air", hostname: "Armens-MacBook-Air",
  platform: "darwin", is_remote: false, online: true, last_seen: NOW, local_project_roots: ["/Users/armen/src/union-mobile"],
};
const oldInstall = {
  device_id: "5c0ffee000000001", label: "macOS - Armens-MacBook-Air.local", hostname: "Armens-MacBook-Air.local",
  platform: "darwin", is_remote: false, online: false, last_seen: NOW - 4650 * HOUR, local_project_roots: ["/Users/armen/src"],
};
const cloudBox = {
  device_id: "f1dfa382aaaaaaaa", label: "union-team-armen", hostname: "ip-172-31-1-1",
  platform: "linux", is_remote: true, online: true, last_seen: NOW, local_project_roots: [],
};

// A teammate's shared box, and Armen's own retired install, which the team
// list (devices.listAgentBoxes) can also carry.
const teamBox = {
  device_id: "a9e7c0de00000002", label: "team-mac-mini", hostname: "Team-Mac-mini", bot_name: "union-bot", routing_teams: ["t-union"],
  platform: "darwin", is_remote: true, online: true, last_seen: NOW, local_project_roots: [],
};

const storeState = {
  sessions: {} as Record<string, any>,
  conversations: {} as Record<string, any>,
  currentUser: { _id: "u-armen" },
  clientState: { ui: {} } as any,
  settingsData: { "u-armen:user:agentBoxes": { _id: "u-armen:user:agentBoxes", value: [teamBox, oldInstall] } } as Record<string, any>,
  localDevice: { viewer: "u-armen", deviceId: current.device_id },
  machineRoster: [current, oldInstall, cloudBox] as any[],
  migrationBatches: [] as any[],
  sessionCommands: {} as Record<string, any>,
  setMachineRoster() {},
  syncTable() {},
};

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let menu: typeof import("../ui/dropdown-menu");
let RunOnDeviceItems: typeof import("../DeviceBadge").RunOnDeviceItems;
let dom: any;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "DOMRect", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const useInboxStore = Object.assign((selector?: (s: typeof storeState) => unknown) => (selector ? selector(storeState) : storeState), {
    getState: () => storeState,
    setState() {},
    subscribe: () => () => {},
  });
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore }));
  const realQuery = await import("../../hooks/useQueryNoThrow");
  mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined }) }));
  const realSync = await import("../../hooks/useSyncCollection");
  mock.module("../../hooks/useSyncCollection", () => ({ ...realSync, useSyncCollection: () => ({}) }));

  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  menu = await import("../ui/dropdown-menu");
  ({ RunOnDeviceItems } = await import("../DeviceBadge"));
});

afterAll(() => closeDomWindow(dom));

async function renderMenu(ownerDeviceId: string | null): Promise<string[]> {
  const h = React.createElement;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(h(menu.DropdownMenu, { open: true, modal: false },
      h(menu.DropdownMenuTrigger, null, "machine"),
      h(menu.DropdownMenuContent, null, h(RunOnDeviceItems, { conversationId: "conv1", ownerDeviceId }))));
  });
  const rows = [...document.querySelectorAll("[role=menuitem]")].map((el) => (el.textContent ?? "").trim());
  await React.act(async () => root.unmount());
  host.remove();
  return rows;
}

test("an old install that has not reported in months is not offered beside the laptop it shares a name with", async () => {
  const rows = await renderMenu(cloudBox.device_id);
  expect(rows.some((r) => r.startsWith("Move to Armens-MacBook-Air"))).toBe(true);
  expect(rows.filter((r) => r.includes("Armens-MacBook-Air"))).toHaveLength(1);
  expect(rows.some((r) => r.includes("offline"))).toBe(false);
});

test("a dead machine the session runs on stays listed, so the menu still says where it is", async () => {
  const rows = await renderMenu(oldInstall.device_id);
  expect(rows.filter((r) => r.includes("Armens-MacBook-Air"))).toHaveLength(2);
  expect(rows.some((r) => r.includes("running"))).toBe(true);
});

test("a teammate's shared machine is offered to its team's session, and the old install never comes back as a team machine", async () => {
  storeState.sessions.conv1 = { _id: "conv1", team_id: "t-union" };
  try {
    const rows = await renderMenu(current.device_id);
    expect(rows.some((r) => r.startsWith("Continue on team-mac-mini"))).toBe(true);
    expect(rows.filter((r) => r.includes("Armens-MacBook-Air"))).toHaveLength(1);
  } finally {
    delete storeState.sessions.conv1;
  }
});

test("a shared machine is not offered to another team's session or a personal one, unless the session runs there", async () => {
  try {
    for (const team_id of ["t-family", undefined]) {
      storeState.sessions.conv1 = { _id: "conv1", team_id };
      expect((await renderMenu(current.device_id)).some((r) => r.includes("team-mac-mini"))).toBe(false);
      expect((await renderMenu(teamBox.device_id)).some((r) => r.includes("team-mac-mini"))).toBe(true);
    }
  } finally {
    delete storeState.sessions.conv1;
  }
});
