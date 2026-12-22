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
    expect(m.container.textContent).toContain("Sync, heartbeats and anything the product needs to work stay on.");
    await m.unmount();
  });

  test("the switch writes true to the viewer's row at once, and turning it off removes the field", async () => {
    const m = await mount(undefined);
    await m.click();
    expect(m.stored()).toBe(true);
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    await m.click();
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
