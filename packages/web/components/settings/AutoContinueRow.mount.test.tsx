// Settings → General → Interface: continue stalled sessions, off until turned on (users.auto_continue_stalled).
// Run: cd packages/web && bun test --isolate components/settings/AutoContinueRow.mount.test.tsx
import { afterAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/settings/profile" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  DocumentFragment: dom.window.DocumentFragment,
  KeyboardEvent: dom.window.KeyboardEvent,
  CustomEvent: dom.window.CustomEvent,
  NodeFilter: dom.window.NodeFilter,
  requestAnimationFrame: (f: any) => setTimeout(f, 0),
  cancelAnimationFrame: clearTimeout,
  sessionStorage: dom.window.sessionStorage,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { AutoContinueRow } = await import("./AutoContinueRow");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const LABEL = "Continue stalled sessions";

async function mount(on: boolean | undefined) {
  useInboxStore.setState({ currentUser: { _id: "users_me", ...(on ? { auto_continue_stalled: true } : {}) } as any });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<AutoContinueRow />));
  const sw = () => container.querySelector(`[aria-label="${LABEL}"]`) as HTMLButtonElement;
  const stored = () => (useInboxStore.getState().currentUser as any).auto_continue_stalled;
  return { container, sw, stored, click: () => act(async () => { sw().click(); }), unmount: () => act(() => root.unmount()) };
}

describe("AutoContinueRow", () => {
  test("off by default, and turning it on writes only from the review's own button", async () => {
    const m = await mount(undefined);
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    await m.click();
    expect(m.stored()).toBeUndefined();
    expect(document.querySelector('[data-switch-review] [data-switch-row="Stops again"]')!.textContent).toContain("Goes to Needs You");
    await act(async () => { (document.querySelector("[data-switch-cancel]") as HTMLButtonElement).click(); });
    expect(m.stored()).toBeUndefined();
    await m.click();
    await act(async () => { (document.querySelector("[data-switch-confirm]") as HTMLButtonElement).click(); });
    expect(m.stored()).toBe(true);
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    await m.unmount();
  });

  test("turning it off is one press and removes the field", async () => {
    const m = await mount(true);
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    await m.click();
    expect(document.querySelector("[data-switch-review]")).toBeNull();
    expect(m.stored()).toBeUndefined();
    await m.unmount();
  });
});
