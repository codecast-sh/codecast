// ct-102507: a rage click (three clicks in under a second) on the header's
// "daemon under load" pill. Clicking the pill copied `cast status` silently and
// the panel that explains the state opened only on hover, so a click looked
// like nothing happened. A click on the pill must open its status panel, and
// must not write to the clipboard behind the person's back.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, FocusEvent: dom.window.FocusEvent, KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0), cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true });

const copies: string[] = [];
const realUtils = { ...(await import("../../lib/utils")) };
mock.module("../../lib/utils", () => ({ ...realUtils, copyToClipboard: async (t: string) => { copies.push(t); } }));
const realLocal = { ...(await import("../../hooks/useLocalDaemonHealth")) };
mock.module("../../hooks/useLocalDaemonHealth", () => ({
  ...realLocal,
  useLocalDaemonHealth: () => ({ kind: "overloaded", freezeMs: 45_000, device: "macOS - Rahuls-MacBook-Pro" }),
}));
const realSync = { ...(await import("../../hooks/useSyncDevices")) };
mock.module("../../hooks/useSyncDevices", () => ({ ...realSync, useSyncDevices: () => {} }));
const realOffline = { ...(await import("../../hooks/useAppOffline")) };
mock.module("../../hooks/useAppOffline", () => ({ ...realOffline, useAppOffline: () => ({ offline: false, online: true }) }));

const { createRoot } = await import("react-dom/client");
const { DaemonStatusChip } = await import("../DaemonStatusChip");

afterAll(() => { restore(); closeDomWindow(dom); });

test("clicking the daemon pill opens its status panel and copies nothing", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(<DaemonStatusChip />));
  const pill = host.querySelector<HTMLElement>("[data-daemon-pill]");
  expect(pill?.getAttribute("aria-label")).toBe("macOS - Rahuls-MacBook-Pro: daemon under load");

  // The replay: three clicks in 950 ms, no hover dwell before them.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      pill!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
    });
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });

  // The panel (its kicker and its explanation) is on screen after the clicks.
  expect(document.body.textContent).toContain("CLI daemon");
  expect(document.body.textContent).toContain("Deliveries and echoes are delayed");
  // And the pill itself did not copy a command silently.
  expect(copies).toEqual([]);

  await act(() => root.unmount());
  host.remove();
});
