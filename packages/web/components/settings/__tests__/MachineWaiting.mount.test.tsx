// A machine sessions wait on: the one notice that names it, and the list of
// those sessions on Settings → Machines, each opening itself.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { ConvexProvider } from "convex/react";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { MachineWaitNotices } = await import("../../MachineWaitNotices");
const { SidebarSlot, StatusNoticeStack } = await import("../../StatusNoticeStack");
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
        <MachineWaitNotices />
        <StatusNoticeStack />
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

test("one line names the machine, the count and the longest wait, and opens Machines", async () => {
  await show([waiting("a", 5), waiting("b", 2)]);
  expect(document.querySelectorAll("[role=status]")).toHaveLength(1);
  expect(document.querySelector("[role=status]")!.textContent).toContain("Studio Mac isn't delivering2 sessions waiting, 5h");
  await act(async () => button("See sessions").click());
  expect(useInboxStore.getState().settingsModalSection).toBe("devices");
});

test("an offline machine has the same line", async () => {
  await show([waiting("a", 5)], [device("desk", { online: false, last_seen: now - 6 * HOUR })]);
  expect(document.querySelector("[role=status]")!.textContent).toContain("Studio Mac isn't delivering1 session waiting, 5h");
});

test("a short wait and another person's machine draw nothing", async () => {
  await show([waiting("a", 0), waiting("b", 5, { owner_device_id: "theirs" })]);
  expect(text()).toBe("");
});

test("closing one machine's notice leaves its list on Machines and every other machine's notice", async () => {
  await show([waiting("a", 5), waiting("b", 2, { owner_device_id: "rack" })], [device("desk"), device("rack", { display_name: "Rack Mac" })]);
  expect(document.querySelectorAll("[role=status]")).toHaveLength(2);
  const desk = [...document.querySelectorAll("[role=status]")].find((n) => n.textContent!.includes("Studio Mac"))!;
  await act(async () => (desk.querySelector("[aria-label=Dismiss]") as HTMLButtonElement).click());
  expect([...document.querySelectorAll("[role=status]")].map((n) => n.textContent)).toEqual([expect.stringContaining("Rack Mac isn't delivering")]);
  expect(text()).toContain("Session a");
});

test("an open sidebar carries the notice at its foot, under the list; a hidden one carries none", async () => {
  await show([waiting("a", 5)]);
  const slot = async (hidden: boolean) => act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter><MachineWaitNotices /><SidebarSlot hidden={hidden}><nav>Inbox</nav></SidebarSlot></MemoryRouter>
    </ConvexProvider>,
  ));
  await slot(false);
  const list = document.querySelector("nav")!.parentElement!;
  const notices = document.querySelector("[data-status-notices]")!;
  expect(notices.getAttribute("data-status-notices")).toBe("rail");
  expect(notices.className).not.toContain("fixed");
  expect(notices.textContent).toContain("Studio Mac isn't delivering");
  expect(list.nextElementSibling).toBe(notices);
  await slot(true);
  expect(document.querySelector("nav")).not.toBeNull();
  expect(document.querySelector("[data-status-notices]")).toBeNull();
});

test("the list opens each session, longest wait first, and unfolds past eight", async () => {
  await show(Array.from({ length: 10 }, (_, i) => waiting(`s${i}`, i + 1)));
  const titles = () => [...document.querySelectorAll("[data-machine-waiting] li")].map((li) => li.textContent);
  expect(titles()).toHaveLength(8);
  expect(titles()[0]).toBe("Session s910h");
  await act(async () => button("Show all 10").click());
  expect(titles()).toHaveLength(10);
  await act(async () => useInboxStore.getState().openSettingsModal("devices"));
  await act(async () => button("Session s9").click());
  expect(useInboxStore.getState().settingsModalSection).toBeNull();
  expect(useInboxStore.getState().currentSessionId).toBe("s9");
});
