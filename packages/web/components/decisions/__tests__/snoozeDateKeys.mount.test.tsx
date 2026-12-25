import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { DecisionAnswerControls } from "../DecisionAnswerControls";
import { SnoozeDateForm } from "../../SnoozeDateForm";

// A decision page claims Enter on window (capture) to submit a form decision.
// Snooze's Pick date… form sits on that page, so Enter typed in its day field
// once answered the decision and snoozed nothing. The form owns its keys.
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

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("Enter in the snooze day or time field on a form decision never answers the decision", async () => {
  const answers: unknown[] = [];
  const decision: any = { _id: "d-form", kind: "form", status: "pending", options: [], form: { fields: [{ key: "ok", label: "OK", type: "bool" }] } };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <>
      <DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} keys />
      <SnoozeDateForm now={Date.now()} onPick={() => {}} onCancel={() => {}} />
    </>,
  ));
  for (const sel of ["[data-snooze-date]", "[data-snooze-time]"]) {
    const field = container.querySelector(sel) as HTMLInputElement;
    await act(async () => { field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  }
  expect(answers).toEqual([]);
  // The decision's own Enter still submits from outside the form, once its field is answered.
  await act(async () => { (container.querySelectorAll('[data-form-field="ok"] button')[1] as HTMLElement).click(); });
  await act(async () => { document.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(answers).toEqual([{ json: { ok: false }, chosen: true }]);
  await act(() => root.unmount());
}, 30_000);
