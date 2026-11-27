// ct-102516: a "daemon under load" pill must let the person act on the load in
// the app. Clicking it (the loud pill, the quiet glyph, and the per-session
// chip) opens Resources, and its hover panel carries an action that goes there.
// Other states keep their copy-a-command click. Runs in a process of its own
// (daemonLoadPill.mount.test.tsx), like daemonHealth.scenarios.tsx.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MouseEvent: dom.window.MouseEvent, FocusEvent: dom.window.FocusEvent, KeyboardEvent: dom.window.KeyboardEvent, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
// jsdom has no clipboard; the copy click records what it copied instead.
const copied: string[] = [];
Object.defineProperty(dom.window.navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { copied.push(t); } } });
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { MemoryRouter, useLocation } = await import("react-router");
const { DaemonStatusChip, SessionDaemonChip } = await import("../../DaemonStatusChip");
const { daemonHealthClient, seedDaemonHealth, healthRows, healthProbe } = await import("./daemonHealth");
const { useInboxStore } = await import("../../../store/inboxStore");

const realNow = Date.now;
const realFetch = globalThis.fetch;
const now = realNow();
const client = daemonHealthClient();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Where() {
  return <output data-path>{useLocation().pathname}</output>;
}

function Harness() {
  return <ConvexProvider client={client}><MemoryRouter initialEntries={["/inbox"]}>
    <Where />
    <div data-global><DaemonStatusChip /></div>
    <section data-session="mini"><SessionDaemonChip conversationId="mini" /></section>
  </MemoryRouter></ConvexProvider>;
}

const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const path = () => host.querySelector("[data-path]")!.textContent;
const pill = (scope: string) => host.querySelector<HTMLElement>(`${scope} [data-daemon-pill]`);
const click = (el: Element) => act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await Promise.resolve(); });
const setLaptop = (patch: object, others: Record<string, object> = {}) => act(() => useInboxStore.getState().setMachineRoster(
  healthRows(Date.now()).map(d => d.device_id === "laptop" ? { ...d, ...patch } : others[d.device_id] ? { ...d, ...others[d.device_id] } : d),
));
// Hover the pill and wait out the card's open delay; the card renders in a portal.
const hoverPanel = async (el: HTMLElement) => {
  await act(async () => { el.parentElement!.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true })); });
  await settle(400);
  return document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]");
};

beforeEach(async () => {
  seedDaemonHealth(); localStorage.clear(); sessionStorage.clear();
  sessionStorage.setItem("cast_term_endpoint", JSON.stringify({ port: 45123, token: "laptop", deviceId: "laptop", tmux: true }));
  globalThis.fetch = healthProbe as typeof fetch;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(() => root.render(<Harness />));
  await act(() => { Date.now = () => now + 61_000; document.dispatchEvent(new dom.window.Event("visibilitychange")); });
  await settle();
});
afterEach(async () => { await act(() => root.unmount()); host.remove(); globalThis.fetch = realFetch; });
afterAll(() => { Date.now = realNow; dom.window.close(); restore(); });

test("clicking the loud 'under load' pill opens Resources", async () => {
  await setLaptop({ loop_freeze_ms: 40_000 });
  const el = pill("[data-global]");
  expect(el?.getAttribute("aria-label")).toBe("macOS - MacBook: daemon under load");
  expect(el?.getAttribute("data-daemon-pill")).toBe("pill");
  await click(el!);
  expect(path()).toBe("/resources");
});

test("clicking the quiet 'under load' glyph (hour record only) opens Resources", async () => {
  await setLaptop({ loop_freeze_1h_ms: 150_000, loop_freeze_max_ms: 40_000 });
  const el = pill("[data-global]");
  expect(el?.getAttribute("data-daemon-pill")).toBe("quiet");
  expect(el?.getAttribute("aria-label")).toBe("macOS - MacBook: daemon under load");
  await click(el!);
  expect(path()).toBe("/resources");
});

test("the 'under load' hover panel offers an in-app action that opens Resources", async () => {
  await setLaptop({ loop_freeze_ms: 40_000 });
  const card = await hoverPanel(pill("[data-global]")!);
  expect(card?.textContent ?? "").toContain("under load");
  const action = [...(card?.querySelectorAll<HTMLElement>("a, button") ?? [])].find(b => /resources/i.test(b.textContent ?? ""));
  expect(action, `panel actions: ${[...(card?.querySelectorAll("a, button") ?? [])].map(b => JSON.stringify(b.textContent)).join(", ")}`).toBeDefined();
  await click(action!);
  expect(path()).toBe("/resources");
});

test("the per-session chip for another overloaded machine opens Resources too", async () => {
  await setLaptop({}, { mini: { online: true, last_seen: Date.now() - 1_000, loop_freeze_ms: 40_000 } });
  const el = pill('[data-session="mini"]');
  expect(el?.getAttribute("aria-label")).toContain("Mac-mini: daemon under load");
  await click(el!);
  expect(path()).toBe("/resources");
});

test("other states keep their copy click: a quiet daemon's pill does not navigate", async () => {
  await setLaptop({ last_seen: Date.now() - 8 * 60_000 });
  const el = pill("[data-global]");
  expect(el?.getAttribute("aria-label")).toContain("daemon quiet 8 min");
  await click(el!);
  expect(path()).toBe("/inbox");
  expect(copied).toContain("cast status");
});
