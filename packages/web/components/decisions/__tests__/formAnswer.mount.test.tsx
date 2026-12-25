import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { DecisionAnswerControls, DecisionRecordedAnswer } from "../DecisionAnswerControls";
import { StackChecklist } from "../StackChecklist";
import { TaskDecisions } from "../TaskDecisions";
import { useInboxStore } from "../../../store/inboxStore";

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
  const enter = (on: Element = document.body) => act(async () => { on.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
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

test("Return sends a whole form from the yes/no side just clicked, and only picks a side not picked yet", async () => {
  const w = await mount("d-form-2");
  const [yes, no] = [...w.container.querySelectorAll('[data-form-field="tell"] button')];
  await w.pick("region", "South");
  await w.pick("size", "Large");
  await w.side("tell", false);
  // On the other side Return is that button's own press, so the form is not sent under it.
  await w.enter(yes);
  expect(w.answers).toEqual([]);
  await w.enter(no);
  expect(w.answers).toEqual([{ json: { region: "South", size: "Large", tell: false }, chosen: true }]);
}, 30_000);

test("a task's and a stack's rows read a form answer by its labels and mark it when fields are not confirmed", async () => {
  const row: any = { _id: "d-form-3", task_id: "t-form", kind: "form", status: "answered", question: "Where should it go?", options: [], blocking: true, created_at: 1, resolved_at: 2, form: { fields: FIELDS }, answer_json: { region: "North", size: "Large", tell: false }, answer_unconfirmed: ["region", "tell"] };
  useInboxStore.setState({ sessionDecisions: { [row._id]: row } } as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const show = async (view: React.ReactNode) => {
    await act(() => root!.render(<MemoryRouter>{view}</MemoryRouter>));
    const toggle = container.querySelector<HTMLElement>("[data-resolved-toggle]");
    if (toggle) await act(async () => { toggle.click(); });
    return { text: container.textContent, mark: container.querySelector("[data-unconfirmed]")?.getAttribute("title") };
  };
  for (const view of [<TaskDecisions key="t" taskId="t-form" />, <StackChecklist key="s" stack={{ _id: "st", title: "s", decision_ids: [row._id], status: "open" } as any} />]) {
    const seen = await show(view);
    expect(seen.text).toContain("Region: North; Size: Large; Send a notice: No");
    expect(seen.mark).toBe("Not confirmed: Region, Send a notice");
  }
}, 30_000);
