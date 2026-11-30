// ct-104006: in the pinned state panel only the amber ask box opened the
// decision; the "You" label beside it and the gaps in the row grid did nothing
// when clicked. A press anywhere on the ask's row must open the decision.
// Run: bun test components/__tests__/threadStatePanelAskHitArea.mount.test.tsx
import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ThreadStatePanelView } = await import("../ThreadStatePanel");

function mount(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(el));
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const click = (el: Element | null) => {
  if (!el) throw new Error("nothing to click");
  act(() => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
};

describe("the pinned state's ask row opens the decision across its whole row", () => {
  const state = "Waiting on Alex: widen the line?\nYou: answer the card on widening the line\nDone: copy fix live";
  const panel = (onOpenDecision: () => void) => (
    <ThreadStatePanelView conversationId="c1" threadState={state} threadStateAt={Date.now()} threadStateMsgCount={10} threadStateStatus="blocked" messageCount={10} now={Date.now()} collapsed={false} prStatus={null} onToggle={() => {}} onOpenDecision={onOpenDecision} />
  );
  const youLabel = (host: HTMLElement) =>
    [...host.querySelectorAll("span")].find((s) => s.textContent === "You" && s.children.length === 0) ?? null;

  test("a click on the 'You' label opens the decision", () => {
    let opened = 0;
    const { host, unmount } = mount(panel(() => { opened++; }));
    click(youLabel(host));
    expect(opened).toBe(1);
    unmount();
  });

  test("a click in the ask row's gap (on the row grid itself) opens the decision", () => {
    let opened = 0;
    const { host, unmount } = mount(panel(() => { opened++; }));
    const label = youLabel(host);
    expect(label).not.toBeNull();
    // The gap between the label and the amber box belongs to the grid element.
    click(label!.parentElement);
    expect(opened).toBe(1);
    unmount();
  });
});
