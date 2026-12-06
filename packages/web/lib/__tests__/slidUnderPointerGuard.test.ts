// ct-106297: while a card leaves, a still pointer's click on a card below it is
// swallowed; a card above, the Close button, and an aimed (moved) click are not.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restore = replaceGlobals({ window: dom.window, document: dom.window.document });
afterAll(() => { closeDomWindow(dom); restore(); });
const { guardSlidUnderPointer } = await import("../slidUnderPointerGuard");

let clicked: string[] = [];
function list() {
  document.body.innerHTML = ["a", "b", "c"].map((id) =>
    `<div><div data-session-id="${id}"><div role="button">${id}</div><button data-mc-close>x</button></div></div>`).join("");
  clicked = [];
  for (const card of Array.from(document.querySelectorAll("[data-session-id]"))) {
    card.addEventListener("click", () => clicked.push(card.getAttribute("data-session-id")!));
  }
}
const card = (id: string) => document.querySelector(`[data-session-id="${id}"]`)!;
function press(el: Element, x = 300, y = 10) {
  el.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, clientX: x, clientY: y }));
  el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
}

beforeEach(list);

test("a still click on a card below the leaving one is swallowed; one above goes through", () => {
  const released = guardSlidUnderPointer([card("b")]);
  card("b").parentElement!.remove();
  released();
  press(card("c").querySelector("[role=button]")!);
  press(card("a").querySelector("[role=button]")!);
  expect(clicked).toEqual(["a"]);
});

test("the Close of the card that slid up still closes it", () => {
  guardSlidUnderPointer([card("a")])();
  press(card("b").querySelector("[data-mc-close]")!);
  expect(clicked).toEqual(["b"]);
});

test("a click after the pointer moves is aimed and goes through", () => {
  guardSlidUnderPointer([card("a")])();
  document.dispatchEvent(new dom.window.MouseEvent("mousemove", { clientX: 300, clientY: 10 }));
  document.dispatchEvent(new dom.window.MouseEvent("mousemove", { clientX: 300, clientY: 40 }));
  press(card("b").querySelector("[role=button]")!, 300, 40);
  expect(clicked).toEqual(["b"]);
});
