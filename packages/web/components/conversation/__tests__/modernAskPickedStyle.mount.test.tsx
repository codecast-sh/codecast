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
const { forgetModernAskSent } = await import("../../../lib/modernAskSent");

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

const multi = {
  questions: [
    { question: "Which apply?", header: "Pick", multiSelect: true, options: [{ label: "Alpha (Recommended)" }, { label: "Beta" }, { label: "Gamma" }] },
  ],
};
const single = { questions: [{ question: "Ship it?", header: "Ship", options: [{ label: "Ship (Recommended)" }, { label: "Wait" }] }] };

function mount(id: string, parsed: any = input, sent: string[] = []) {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<ModernAskUserQuestion tool={{ id, name: "AskUserQuestion", input: JSON.stringify(parsed) } as any} parsedInput={parsed} onSendMessage={(m) => sent.push(m)} />);
  });
  const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  const startsWith = (prefix: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(prefix)) as HTMLButtonElement | undefined;
  const type = (qi: number, text: string) => {
    const field = host.querySelectorAll("input")[qi] as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    act(() => { setter.call(field, text); field.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
    act(() => { field.form!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  };
  const unmount = () => { act(() => root.unmount()); host.remove(); };
  return { host, button, startsWith, type, unmount };
}

test("picking the recommended option keeps its filled primary look", () => {
  const card = mount("ask-style");
  expect(card.button("Status unclear").className).toContain("cc-btn-primary");
  act(() => card.button("Status unclear").click());
  const picked = card.button("Status unclear");
  expect(picked.getAttribute("aria-pressed")).toBe("true");
  expect(picked.className).toContain("cc-btn-primary");
  expect(picked.className).not.toContain("cc-btn-secondary");
  expect(picked.querySelector("svg")).not.toBeNull();
  card.unmount();
});

test("on a multi-select card the recommended option stays primary picked and unpicked", () => {
  const card = mount("ask-multi-style", multi);
  const alpha = () => card.button("Alpha");
  act(() => alpha().click());
  expect(alpha().getAttribute("aria-pressed")).toBe("true");
  expect(alpha().className).toContain("cc-btn-primary");
  expect(alpha().querySelector("svg")).not.toBeNull();
  act(() => alpha().click());
  expect(alpha().getAttribute("aria-pressed")).toBe("false");
  expect(alpha().className).toContain("cc-btn-primary");
  expect(alpha().querySelector("svg")).toBeNull();
  card.unmount();
});

test("a picked plain option reads as picked, unlike its outline face and the recommended face", () => {
  const card = mount("ask-plain-style", multi);
  act(() => card.button("Beta").click());
  const beta = card.button("Beta");
  const gamma = card.button("Gamma");
  const alpha = card.button("Alpha");
  expect(beta.getAttribute("aria-pressed")).toBe("true");
  expect(beta.querySelector("svg")).not.toBeNull();
  expect(gamma.className).toContain("cc-btn-outline");
  expect(alpha.className).toContain("cc-btn-primary");
  expect(beta.className).not.toContain("cc-btn-outline");
  expect(beta.className).not.toContain("cc-btn-primary");
  expect(beta.className).not.toBe(gamma.className);
  expect(beta.className).not.toBe(alpha.className);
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

test("a two-question card keeps picks and a typed answer across a redraw, with Submit counting them", () => {
  const first = mount("ask-two-redraw");
  act(() => first.button("Clear enough").click());
  first.type(1, "Only after lunch");
  expect(first.startsWith("Submit answers")?.textContent).toBe("Submit answers 2/2");
  first.unmount();

  const again = mount("ask-two-redraw");
  expect(again.button("Clear enough").getAttribute("aria-pressed")).toBe("true");
  expect(again.host.textContent).toContain("Your answer: Only after lunch");
  expect(again.startsWith("Submit answers")?.textContent).toBe("Submit answers 2/2");
  again.unmount();
});

test("a multi-select card keeps picks and a typed answer across a redraw", () => {
  const first = mount("ask-multi-redraw", multi);
  act(() => first.button("Beta").click());
  act(() => first.button("Gamma").click());
  first.type(0, "Delta");
  expect(first.startsWith("Submit")?.textContent).toBe("Submit 3 selected");
  first.unmount();

  const again = mount("ask-multi-redraw", multi);
  expect(again.button("Beta").getAttribute("aria-pressed")).toBe("true");
  expect(again.button("Gamma").getAttribute("aria-pressed")).toBe("true");
  expect(again.button("Alpha").getAttribute("aria-pressed")).toBe("false");
  expect(again.host.textContent).toContain("Your answer: Delta");
  expect(again.startsWith("Submit")?.textContent).toBe("Submit 3 selected");
  again.unmount();

  const other = mount("ask-multi-other", multi);
  expect(other.button("Beta").getAttribute("aria-pressed")).toBe("false");
  expect(other.startsWith("Submit")?.textContent).toBe("Submit 0 selected");
  other.unmount();
});

test("a single-question single-select pick still sends at once", () => {
  const sent: string[] = [];
  const card = mount("ask-single", single, sent);
  act(() => card.button("Wait").click());
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0])).toMatchObject({ __cc_poll: true, display: "Wait" });
  expect(card.host.querySelector("[data-cc-ask-settled]")).not.toBeNull();
  card.unmount();
});

test("Submit folds the card to answered rows, and reopening shows no stale picks", () => {
  const sent: string[] = [];
  const card = mount("ask-submit", input, sent);
  act(() => card.button("Clear enough").click());
  act(() => card.button("Yes").click());
  act(() => card.startsWith("Submit answers")!.click());
  expect(sent).toHaveLength(1);
  expect(card.host.querySelector("[data-cc-ask-settled]")).not.toBeNull();
  expect(card.host.textContent).toContain("Clear enough");
  card.unmount();

  const redrawn = mount("ask-submit", input);
  expect(redrawn.host.querySelector("[data-cc-ask-settled]")).not.toBeNull();
  redrawn.unmount();

  forgetModernAskSent("ask-submit");
  const reopened = mount("ask-submit", input);
  expect(reopened.host.querySelector("[data-cc-ask-question-card]")).not.toBeNull();
  expect(reopened.button("Clear enough").getAttribute("aria-pressed")).toBe("false");
  expect(reopened.button("Yes").getAttribute("aria-pressed")).toBe("false");
  expect(reopened.startsWith("Submit answers")?.textContent).toBe("Submit answers 0/2");
  reopened.unmount();
});

test("reopening a card with unsent picks starts it empty", () => {
  const first = mount("ask-forget-draft");
  act(() => first.button("Clear enough").click());
  first.unmount();
  forgetModernAskSent("ask-forget-draft");
  const again = mount("ask-forget-draft");
  expect(again.button("Clear enough").getAttribute("aria-pressed")).toBe("false");
  again.unmount();
});
