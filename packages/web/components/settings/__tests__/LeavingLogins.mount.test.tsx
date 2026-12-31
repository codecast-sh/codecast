// Settings > Machines: a login that is about to leave the machines, on its computer's row, and the presses on it.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { ConvexProvider } from "convex/react";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/settings/devices", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "NodeFilter", "MutationObserver", "Event", "CustomEvent", "KeyboardEvent", "FocusEvent", "sessionStorage", "localStorage", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { LeavingLogins } = await import("../LeavingLogins");
const { useInboxStore } = await import("../../../store/inboxStore");
const { useDevices } = await import("../../DeviceBadge");
const convex = offlineConvexClient("https://example.convex.cloud");

const mac = { device_id: "mac-1", label: "macOS - one", platform: "darwin", is_remote: false, last_seen: Date.now(), local_project_roots: [], online: true, login_report: { leaving: [{ login: "codex", since: 1, at: Date.now() + 3_600_000, machines: ["box-1"] }], refused: [] } };
const box = { device_id: "box-1", label: "Linux - box", platform: "linux", is_remote: true, last_seen: Date.now(), local_project_roots: [], online: true };
const Row = () => { const d = useDevices().byId.get("mac-1"); return d ? <LeavingLogins d={d} /> : null; };

let root: Root;
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")].map((b) => b.textContent);
const press = (label: string, scope: ParentNode = document) => act(async () => {
  [...scope.querySelectorAll("button")].find((b) => b.textContent === label)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
});
const answers = () => (useInboxStore.getState().machineRoster.find((d) => d.device_id === "mac-1") as any).login_answers;

beforeEach(async () => {
  document.body.innerHTML = "<div id='root'></div>";
  useInboxStore.setState({ machineRoster: [mac, box] } as any);
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<ConvexProvider client={convex}><MemoryRouter><Row /></MemoryRouter></ConvexProvider>));
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

test("Remove now asks first, and the confirm writes the press", async () => {
  expect(buttons()).toEqual(["Remove now", "Keep it there"]);
  await press("Remove now");
  expect(answers()).toBeUndefined();
  const dialog = document.querySelector("[role=dialog]")!;
  expect(dialog.textContent).toContain("Remove Codex now");
  const confirm = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Remove now"))!;
  await act(async () => { confirm.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  expect(answers()).toMatchObject([{ login: "codex", since: 1, says: "remove" }]);
  expect(document.querySelector("[data-leaving-login=remove]")!.textContent).toContain("is being removed from 1 machine");
});

test("Keep it there is one press, and the row shows it at once", async () => {
  await press("Keep it there");
  expect(answers()).toMatchObject([{ login: "codex", since: 1, says: "keep" }]);
  expect(document.querySelector("[data-leaving-login=keep]")!.textContent).toContain("Codex stays on 1 machine");
  expect(buttons()).toEqual(["Remove now"]);
});
