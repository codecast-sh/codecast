import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-102923: on a card that needs Submit, picking the "(Recommended)" option
// restyled it from filled primary to the quieter secondary, so the pick read as
// turned off; and picks made before Submit lived only in component state, so a
// redraw of the card lost them.
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ModernAskUserQuestion } = await import("../blocks/ModernAskUserQuestion");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const input = {
  questions: [
    { question: "Is the status clear?", header: "Status", options: [{ label: "Status unclear (Recommended)" }, { label: "Clear enough" }] },
    { question: "Proceed?", header: "Go", options: [{ label: "Yes" }, { label: "No" }] },
  ],
};

function mount(id: string) {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<ModernAskUserQuestion tool={{ id, name: "AskUserQuestion", input: JSON.stringify(input) } as any} parsedInput={input} onSendMessage={() => {}} />);
  });
  const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  const unmount = () => { act(() => root.unmount()); host.remove(); };
  return { host, button, unmount };
}

test("picking the recommended option keeps its filled primary look", () => {
  const card = mount("ask-style");
  expect(card.button("Status unclear").className).toContain("cc-btn-primary");
  act(() => card.button("Status unclear").click());
  const picked = card.button("Status unclear");
  expect(picked.getAttribute("aria-pressed")).toBe("true");
  expect(picked.className).toContain("cc-btn-primary");
  expect(picked.className).not.toContain("cc-btn-secondary");
  card.unmount();
});

test("picks made before Submit survive the card being drawn again", () => {
  const first = mount("ask-redraw");
  act(() => first.button("Clear enough").click());
  expect(first.button("Clear enough").getAttribute("aria-pressed")).toBe("true");
  first.unmount();

  const again = mount("ask-redraw");
  expect(again.button("Clear enough").getAttribute("aria-pressed")).toBe("true");
  again.unmount();

  const other = mount("ask-other");
  expect(other.button("Clear enough").getAttribute("aria-pressed")).toBe("false");
  other.unmount();
});
