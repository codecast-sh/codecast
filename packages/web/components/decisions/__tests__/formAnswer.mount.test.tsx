import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { DecisionAnswerControls, DecisionRecordedAnswer } from "../DecisionAnswerControls";

// A form's menu once started on its first choice and a yes/no on No, and Send took them as answers. Each now starts
// unanswered, Send holds until the form is whole, and a press before that marks the fields still missing.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => { await act(() => root?.unmount()); root = null; });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const FIELDS = [
  { key: "region", label: "Region", type: "select", options: ["North", "South"] },
  { key: "size", label: "Size", type: "select", options: ["Small", "Large"] },
  { key: "tell", label: "Send a notice", type: "bool" },
];
async function mount(id: string) {
  const answers: unknown[] = [];
  const decision: any = { _id: id, kind: "form", status: "pending", options: [], form: { fields: FIELDS } };
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root!.render(<DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} keys />));
  const menu = (key: string) => container.querySelector(`[data-form-field="${key}"] select`) as HTMLSelectElement;
  const pick = (key: string, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!.call(menu(key), value);
    menu(key).dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  const side = (key: string, yes: boolean) => act(async () => { (container.querySelectorAll(`[data-form-field="${key}"] button`)[yes ? 0 : 1] as HTMLElement).click(); });
  const send = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Send this answer"))!;
  const press = () => act(async () => { send().click(); });
  const enter = () => act(async () => { document.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  const missing = () => [...container.querySelectorAll<HTMLElement>("[data-missing]")].map((el) => el.dataset.formField);
  return { answers, container, menu, pick, side, send, press, enter, missing };
}

test("menus and a yes/no start unanswered, and neither Send nor Enter sends the form until each is answered", async () => {
  const w = await mount("d-form-1");
  expect([w.menu("region").value, w.menu("size").value]).toEqual(["", ""]);
  expect(w.container.querySelectorAll('[aria-checked="true"]')).toHaveLength(0);
  expect(w.missing()).toEqual([]);
  expect(w.send().getAttribute("aria-disabled")).toBe("true");

  await w.pick("region", "South");
  await w.press();
  await w.enter();
  expect(w.answers).toEqual([]);
  expect(w.missing()).toEqual(["size", "tell"]);
  expect(document.activeElement).toBe(w.menu("size"));

  // The first choice is an answer once it is picked, and so is No.
  await w.pick("size", "Small");
  expect(w.missing()).toEqual(["tell"]);
  await w.side("tell", false);
  expect(w.missing()).toEqual([]);
  expect(w.send().getAttribute("aria-disabled")).toBeNull();
  await w.press();
  expect(w.answers).toEqual([{ json: { region: "South", size: "Small", tell: false }, chosen: true }]);
}, 30_000);

test("an answer on record marks the fields nobody is known to have chosen", async () => {
  const container = document.createElement("div");
  root = createRoot(container);
  await act(() => root!.render(<DecisionRecordedAnswer decision={{ kind: "form", status: "answered", options: [], form: { fields: FIELDS } as any, answer_json: { region: "North", size: "Large", tell: false }, answer_unconfirmed: ["region", "tell"] }} />));
  expect([...container.querySelectorAll("dd")].map((d) => d.textContent)).toEqual(["NorthNot confirmed", "Large", "NoNot confirmed"]);
}, 30_000);
