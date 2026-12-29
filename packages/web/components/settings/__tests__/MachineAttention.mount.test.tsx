// Settings > Machines: a machine that needs its person says so on its closed
// row, and its closed pool counts it; opened, what to do about it comes first.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { ConvexProvider } from "convex/react";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/settings/devices", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { MachinePoolRow } = await import("../../../app/settings/devices/page");
const convex = offlineConvexClient("https://example.convex.cloud");

const worker = (n: number, extra: Record<string, unknown> = {}): any => ({
  device_id: `w${n}`, label: `Linux - ip-10-0-0-${n}`, display_name: `Codecast Worker ${n}`, platform: "linux", is_remote: true,
  last_seen: Date.now(), local_project_roots: [], online: true, ...extra,
});
const blocked = { git_pubkey: "ssh-ed25519 AAAA box", git_plane: [{ root: "/home/u/src/app", origin_ok: false, needs_access: true }] };

let root: Root;
const text = () => document.body.textContent ?? "";
const press = (label: string) => act(async () => {
  [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
});
const show = (machines: any[]) => act(async () => root.render(
  <ConvexProvider client={convex}><MemoryRouter><MachinePoolRow pool={{ name: "Codecast Worker", machines }} names={new Map()} /></MemoryRouter></ConvexProvider>,
));

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

test("a healthy pool shows no warning, closed or open", async () => {
  await show([worker(1), worker(2)]);
  expect(document.querySelector("[data-pool-attention]")).toBeNull();
  await press("Codecast Worker");
  expect(document.querySelector("[data-machine-attention]")).toBeNull();
});

test("a closed pool counts the machines that need the person, and each closed row says why", async () => {
  await show([worker(1, { ...blocked, loop_freeze_1h_ms: 900_000 }), worker(2), worker(3, { loop_freeze_1h_ms: 900_000 })]);
  expect(document.querySelector("[data-pool-attention]")!.getAttribute("aria-label")).toBe("2 need attention");
  await press("Codecast Worker");
  expect([...document.querySelectorAll("[data-machine-attention]")].map((e) => e.textContent)).toEqual(["Needs access to app", "frozen 900s/h", "frozen 900s/h"]);
  expect(text()).not.toContain("ssh-ed25519");
});

test("opening the machine shows the key to copy ahead of its settings", async () => {
  await show([worker(1, blocked)]);
  expect(document.querySelector("[data-pool-attention]")!.getAttribute("aria-label")).toBe("1 needs attention");
  await press("Codecast Worker");
  await press("Codecast Worker 1");
  expect(text()).toContain("This machine needs access to app");
  expect(text().indexOf("ssh-ed25519")).toBeLessThan(text().indexOf("SSH host"));
});
