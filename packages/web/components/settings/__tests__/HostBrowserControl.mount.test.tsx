// "Agents use its browser" on Settings > Devices: more is reviewed before it is
// written, less is one press, and the store paints both rows a machine can have.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/settings/devices", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "CustomEvent", "KeyboardEvent", "NodeFilter", "getComputedStyle", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { HostBrowserControl } = await import("../HostBrowserControl");
const { useInboxStore } = await import("../../../store/inboxStore");
const { settingsDataKey } = await import("../../../lib/settingsData");
const realSet = useInboxStore.getState().setHostBrowser;

let root: Root;
let calls: unknown[][] = [];
const box = (extra: Record<string, unknown> = {}): any => ({ device_id: "box", label: "Box 1", platform: "linux", is_remote: true, local_project_roots: [], last_seen: 1, online: true, ...extra });
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const review = () => document.querySelector("[data-switch-review]");
const press = (el: Element) => act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
const show = (d: any, owner?: string) => act(async () => root.render(<HostBrowserControl d={d} ownerUserId={owner} />));

beforeEach(async () => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  calls = [];
  await act(async () => useInboxStore.setState({ setHostBrowser: (...a: unknown[]) => { calls.push(a); } } as any));
});
afterEach(async () => { await act(async () => root.unmount()); });

test("a machine with nothing stored is off, and turning it on writes only after the review", async () => {
  await show(box());
  expect(button("Off").getAttribute("aria-pressed")).toBe("true");
  await press(button("Its own pages"));
  expect(calls).toEqual([]);
  expect(review()?.textContent).toContain("Signed in as you, real data");
  await press(document.querySelector("[data-switch-cancel]")!);
  expect(review()).toBeNull();
  expect(calls).toEqual([]);
  await press(button("Every page"));
  await press(document.querySelector("[data-switch-confirm]")!);
  expect(calls).toEqual([["box", "every_page", undefined]]);
});

test("until the CLI reads the setting, every position says it is not enforced", async () => {
  for (const host_browser of [undefined, "own_pages", "every_page"]) {
    await show(box({ host_browser }));
    expect(document.querySelector("[data-host-browser-pending]")?.textContent).toBe("Not enforced yet");
  }
});

test("less is one press, and an agent box is written under its owner", async () => {
  await show(box({ host_browser: "every_page" }), "bot-1");
  await press(button("Its own pages"));
  await press(button("Off"));
  expect(review()).toBeNull();
  expect(calls).toEqual([["box", "own_pages", "bot-1"], ["box", "off", "bot-1"]]);
  await show(box(), "bot-1");
  await press(button("Its own pages"));
  expect(review()?.textContent).toContain("The bot's login, real data");
});

test("the store paints the machine's own row and an agent box's, and off clears it", () => {
  const key = settingsDataKey("agentBoxes", "u1")!;
  useInboxStore.setState({ setHostBrowser: realSet, currentUser: { _id: "u1" }, machineRoster: [box()], settingsData: { [key]: { value: [{ ...box(), device_id: "bot-box" }] } } } as any);
  const { setHostBrowser } = useInboxStore.getState();
  setHostBrowser("box", "own_pages");
  setHostBrowser("bot-box", "every_page", "bot-1");
  const s = useInboxStore.getState() as any;
  expect(s.machineRoster[0].host_browser).toBe("own_pages");
  expect(s.settingsData[key].value[0].host_browser).toBe("every_page");
  setHostBrowser("box", "off");
  expect((useInboxStore.getState() as any).machineRoster[0].host_browser).toBeUndefined();
});
