// Settings → General → Interface: the two clear-on-pr switches over one stored mode.
// Run: cd packages/web && bun test --isolate components/settings/ClearOnPrRows.mount.test.tsx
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

const { ClearOnPrRows } = await import("./ClearOnPrRows");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const MERGE = "Close sessions that committed to a pull request once it merges";
const CLOSE = "Also when it closes without merging";

async function mount(mode: string | undefined) {
  useInboxStore.setState({ currentUser: { _id: "users_me", ...(mode ? { clear_sessions_on_pr: mode } : {}) } as any });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ClearOnPrRows />));
  const sw = (name: string) => container.querySelector(`[aria-label="${name}"]`) as HTMLButtonElement;
  const stored = () => (useInboxStore.getState().currentUser as any).clear_sessions_on_pr;
  return { sw, stored, click: (name: string) => act(async () => { sw(name).click(); }), unmount: () => act(() => root.unmount()) };
}

describe("ClearOnPrRows", () => {
  test("off by default, and the second switch is not drawn until the first is on", async () => {
    const m = await mount(undefined);
    expect(m.sw(MERGE).getAttribute("aria-checked")).toBe("false");
    expect(m.sw(CLOSE)).toBeNull();
    await m.unmount();
  });

  test("the first switch writes merged, the second widens it, turning the first off clears both", async () => {
    const m = await mount(undefined);
    await m.click(MERGE);
    expect(m.stored()).toBe("merged");
    expect(m.sw(CLOSE).getAttribute("aria-checked")).toBe("false");
    await m.click(CLOSE);
    expect(m.stored()).toBe("merged_or_closed");
    expect(m.sw(CLOSE).getAttribute("aria-checked")).toBe("true");
    await m.click(CLOSE);
    expect(m.stored()).toBe("merged");
    await m.click(CLOSE);
    await m.click(MERGE);
    expect(m.stored()).toBeUndefined();
    expect(m.sw(CLOSE)).toBeNull();
    await m.unmount();
  });
});
