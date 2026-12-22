// Settings › Profile › Privacy: the telemetry opt-out switch, off until turned on (users.telemetry_opt_out).
// Run: cd packages/web && bun test --isolate components/settings/TelemetryOptOutSection.mount.test.tsx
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

const { TelemetryOptOutSection } = await import("./TelemetryOptOutSection");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const LABEL = "Turn off telemetry";

async function mount(on: boolean | undefined) {
  useInboxStore.setState({ currentUser: { _id: "users_me", ...(on ? { telemetry_opt_out: true } : {}) } as any });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<TelemetryOptOutSection />));
  const sw = () => container.querySelector(`[aria-label="${LABEL}"]`) as HTMLButtonElement;
  const stored = () => (useInboxStore.getState().currentUser as any).telemetry_opt_out;
  return { container, sw, stored, click: () => act(async () => { sw().click(); }), unmount: () => act(() => root.unmount()) };
}

describe("TelemetryOptOutSection", () => {
  test("off by default, and says what stays on", async () => {
    const m = await mount(undefined);
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    expect(m.container.textContent).toContain("Deletes your stored replays, error reports and daemon logs. Sync, heartbeats and what the product needs to work stay on.");
    await m.unmount();
  });

  test("turning it on opens the review, which says what is deleted, and only its button writes", async () => {
    const m = await mount(undefined);
    await m.click();
    expect(m.stored()).toBeUndefined();
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    const review = document.querySelector("[data-switch-review]")!;
    expect(review.querySelector('[data-switch-row="Deletes"]')!.textContent).toContain("replays, error reports and daemon logs");
    // Backing out writes nothing.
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
    await m.click();
    expect(document.querySelector("[data-switch-review]")).toBeNull();
    expect(m.stored()).toBeUndefined();
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    await m.unmount();
  });

  test("a person who already opted out sees it on", async () => {
    const m = await mount(true);
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    await m.unmount();
  });
});
