import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// The Filter menu's ⇧ previews: ⇧ held flips the counts. A key released while
// the window is away never arrives, so blur and hiding release it; ⇧ typed in
// a text field (New label…, the folder search) is a capital, not a preview.

const dom = new JSDOM("<!doctype html><html><body><input id=search /><textarea id=note></textarea></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { useShiftHeld } = await import("../useShiftHeld");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function Probe() {
  return <span id="probe">{useShiftHeld(true) ? "held" : "up"}</span>;
}

test("⇧ is released by blur and by hiding the page, and never held while typing in a text field", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  const shown = () => host.textContent;
  const key = (type: "keydown" | "keyup", shiftKey: boolean, on: EventTarget = window) =>
    act(async () => { on.dispatchEvent(new dom.window.KeyboardEvent(type, { key: "Shift", shiftKey, bubbles: true })); });

  await key("keydown", true);
  expect(shown()).toBe("held");
  await act(async () => { window.dispatchEvent(new dom.window.Event("blur")); });
  expect(shown()).toBe("up");

  await key("keydown", true);
  expect(shown()).toBe("held");
  await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
  expect(shown()).toBe("up");

  await key("keydown", true, document.getElementById("search")!);
  expect(shown()).toBe("up");
  await key("keydown", true, document.getElementById("note")!);
  expect(shown()).toBe("up");
  await key("keydown", true);
  expect(shown()).toBe("held");
  await key("keyup", false);
  expect(shown()).toBe("up");

  await act(async () => root.unmount());
  host.remove();
});
