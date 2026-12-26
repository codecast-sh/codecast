import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const names: Record<string, string> = { a: "Linux A", b: "Linux B", c: "Worker 1" };
const byId = new Map(Object.entries(names).map(([device_id, display_name]) => [device_id, { device_id, display_name, label: "", platform: "linux", is_remote: true }]));
const realDeviceBadge = await import("../DeviceBadge");
mock.module("../DeviceBadge", () => ({ ...realDeviceBadge, useDevices: () => ({ devices: [...byId.values()], byId }) }));
const realLoads = await import("../../hooks/useHostLoads");
mock.module("../../hooks/useHostLoads", () => ({ ...realLoads, useHostLoads: () => new Map() }));
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { CloudPlacementStrip } = await import("../CloudPlacementStrip");

let container: HTMLElement;
beforeEach(() => { container = document.createElement("div"); });
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const base = { token: "t", host_id: "i-a", host_device_id: "a", steps: [{ step: "host", at: 0 }], started_at: 0, lines: [], at: 1 };
async function show(row: Record<string, unknown>, onPickMachine?: (id: string) => void) {
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, conv1: { _id: "conv1", ...row } } }));
  await act(async () => { createRoot(container).render(<CloudPlacementStrip sessionId="conv1" onPickMachine={onPickMachine} />); });
}

test("a full host offers the machines with room, and a press starts the session there", async () => {
  const picked: string[] = [];
  const failed = { cloud_placement: "pending", owner_device_id: "a", cloud_placement_progress: { ...base, failed_at: 2, no_room: { why: "2.0 GB of memory free", rooms: [{ host_id: "i-b", host_device_id: "b", free_gb: 12 }, { host_id: "i-c", host_device_id: "c" }] } } };
  await show(failed, (id) => picked.push(id));
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=machines-with-room] button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["Linux B12 GB free", "Worker 1"]);
  await act(async () => { buttons[0]!.click(); });
  expect(picked).toEqual(["b"]);
  // Someone who may not start the session sees no buttons.
  container = document.createElement("div");
  await show(failed);
  expect(container.querySelector("[data-testid=machines-with-room]")).toBeNull();
});

test("a session placed elsewhere keeps its line while it runs there, and only then", async () => {
  const cloud_placement_progress = { ...base, host_id: "i-b", host_device_id: "b", moved_from: { host_id: "i-a", host_device_id: "a", why: "swap full" }, placed_at: 5 };
  await show({ owner_device_id: "b", cloud_placement_progress });
  expect(container.textContent).toBe("Linux Binstead of Linux A · swap full");
  container = document.createElement("div");
  await show({ owner_device_id: "c", cloud_placement_progress });
  expect(container.textContent).toBe("");
});
