// A machine sessions wait on: the list of those sessions on Settings → Machines,
// showing plain-English status (Offline / Overloaded / Not picked up) and
// opening each session longest-wait first, and moving one to another machine.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { ConvexProvider } from "convex/react";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "NodeFilter", "DocumentFragment", "MutationObserver", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).PointerEvent ??= dom.window.MouseEvent;
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const { MachineWaitingSessions } = await import("../MachineWaitingSessions");
const { useInboxStore } = await import("../../../store/inboxStore");
const convex = offlineConvexClient("https://example.convex.cloud");

const HOUR = 3_600_000;
const now = Date.now();
const waiting = (id: string, hours: number, extra: Record<string, unknown> = {}): any => ({
  _id: id, title: `Session ${id}`, status: "active", agent_type: "claude_code", message_count: 9, owner_device_id: "desk",
  updated_at: now - hours * HOUR, agent_status: "stopped", last_heartbeat: now - hours * HOUR - HOUR,
  has_pending: true, pending_since: now - hours * HOUR - 60_000, is_unresponsive: true,
  thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - hours * HOUR - HOUR, ...extra,
});
const device = (id: string, extra: Record<string, unknown> = {}): any => ({
  device_id: id, label: id, display_name: "Studio Mac", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: [], online: true, ...extra,
});

let root: Root;
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!;

async function show(rows: any[], roster = [device("desk")]) {
  await act(async () => {
    useInboxStore.setState({
      currentUser: { _id: "u1", name: "Ada" }, machineRoster: roster, clientState: {}, settingsModalSection: null,
      sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    } as any);
  });
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter>
        <MachineWaitingSessions deviceId="desk" />
      </MemoryRouter>
    </ConvexProvider>,
  ));
}

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

test("labels a stalled, offline, or overloaded machine in plain English", async () => {
  await show([waiting("a", 5), waiting("b", 2)]);
  expect(text()).toContain("Not picked up");
  expect(text()).toContain("2 sessions waiting · 5h");

  await show([waiting("a", 5)], [device("desk", { online: false, last_seen: now - 6 * HOUR })]);
  expect(text()).toContain("Offline");
  expect(text()).toContain("1 session waiting · 5h");

  await show([waiting("a", 5)], [device("desk", { online: true, loop_freeze_1h_ms: 180_000 })]);
  expect(text()).toContain("Overloaded");
});

test("a short wait and another person's machine draw nothing", async () => {
  await show([waiting("a", 0), waiting("b", 5, { owner_device_id: "theirs" })]);
  expect(text()).toBe("");
});

test("the list opens each session, longest wait first, and unfolds past eight", async () => {
  await show(Array.from({ length: 10 }, (_, i) => waiting(`s${i}`, i + 1)));
  const titles = () => [...document.querySelectorAll("[data-machine-waiting] li")].map((li) => li.querySelector("button")!.textContent);
  expect(titles()).toHaveLength(8);
  expect(titles()[0]).toBe("Session s910h");
  await act(async () => button("Show all 10").click());
  expect(titles()).toHaveLength(10);
  await act(async () => useInboxStore.getState().openSettingsModal("devices"));
  await act(async () => button("Session s9").click());
  expect(useInboxStore.getState().settingsModalSection).toBeNull();
  expect(useInboxStore.getState().currentSessionId).toBe("s9");
});

test("Move opens the machine menu for that session and moves it there", async () => {
  const calls: any[] = [];
  const worker = device("ci-1", { display_name: "Union CI 1", platform: "linux", is_remote: true, reserved_for: "Union CI" });
  await show([waiting("a", 5), waiting("b", 2)], [device("desk"), device("laptop", { display_name: "Laptop" }), worker]);
  const owner = {};
  useInboxStore.getState()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return {}; }, { owner } as any);
  try {
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Move Session b"]')!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const items = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
    expect(items.some((i) => i.textContent?.includes("Union CI 1"))).toBe(false);
    await act(async () => items.find((i) => i.textContent?.startsWith("Move to Laptop"))!.click());
    expect(calls.map((c) => [c.action, ...c.args.slice(1)])).toEqual([["moveSessionToDevice", "b", "laptop", false, "Laptop"]]);
  } finally {
    useInboxStore.getState()._clearDispatch(owner);
  }
});
