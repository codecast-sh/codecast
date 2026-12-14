import { afterAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-110836 (replay rp-38810): on a single-select question card a person
// clicked "Other tools" three times in half a second, clicked the folded row,
// then typed which tools in the main composer. The card changed shape after
// the first click but never said the answer had gone to the agent, and the
// field for their own words vanished, so the option and its detail went out
// as two messages. These checks hold both styles to: one click says "sent",
// an option goes out together with words already typed on the card, a plain
// pick stays one click, and repeated clicks send once.

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ThemeContext } = await import("../ThemeProvider");
const { AskUserQuestionBlock } = await import("../conversation/blocks/interactiveBlocks");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

type Style = "classic" | "modern";
const QUESTION = "Which integrations should the digest pull from?";
const input = {
  questions: [
    {
      question: QUESTION,
      header: "Integrations",
      options: [
        { label: "GitHub only (Recommended)", description: "Pull requests and issues." },
        { label: "Other tools", description: "Tell me which ones." },
      ],
    },
  ],
};
let n = 0;

function mount(style: Style) {
  const sends: string[] = [];
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const tool = { id: `ask-sent-${style}-${n++}`, name: "AskUserQuestion", input: JSON.stringify(input) };
  act(() => {
    root.render(
      <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
        <AskUserQuestionBlock tool={tool} onSendMessage={(c: string) => { sends.push(c); }} />
      </ThemeContext.Provider>,
    );
  });
  // An option's button carries its label (Classic's rich rows add an index
  // and the description around it); "Other" is Classic's own-words toggle.
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((b) => {
      const t = (b.textContent ?? "").replace(/^\+/, "").trim();
      return label === "Other" ? t === "Other" : t.includes(label);
    }) as HTMLButtonElement | undefined;
  const click = (el: Element | undefined) => act(() => { el?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  const typeOnCard = (text: string) => {
    // Classic keeps its field behind "Other"; Modern shows it under the options.
    let field = host.querySelector("input[type=text], input:not([type])") as HTMLInputElement | null;
    if (!field) { click(button("Other")); field = host.querySelector("input") as HTMLInputElement | null; }
    expect(field).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(field, text);
      field!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const text = () => host.textContent ?? "";
  const done = () => { act(() => root.unmount()); host.remove(); };
  return { host, sends, button, click, typeOnCard, text, done };
}

for (const style of ["modern", "classic"] as Style[]) {
  describe(`${style}: single-select question card`, () => {
    test("one click says the answer was sent and the agent has not replied yet", () => {
      const card = mount(style);
      card.click(card.button("Other tools"));
      expect(card.sends).toHaveLength(1);
      const after = card.text().replace(QUESTION, "");
      // Nothing came back from the agent, so the card must not read as settled
      // ("Answered") with no word that the answer went out.
      expect(after).toMatch(/\bsent\b/i);
      expect(after).not.toMatch(/^\s*Answered/);
      card.done();
    });

    test("an option and the words typed on the card go out as one answer", () => {
      const card = mount(style);
      card.typeOnCard("Datadog and Linear");
      card.click(card.button("Other tools"));
      expect(card.sends).toHaveLength(1);
      expect(card.sends[0]).toContain("Other tools");
      expect(card.sends[0]).toContain("Datadog and Linear");
      card.done();
    });

    test("a plain pick with nothing typed still sends on one click", () => {
      const card = mount(style);
      card.click(card.button("GitHub only"));
      expect(card.sends).toHaveLength(1);
      expect(JSON.parse(card.sends[0])).toMatchObject({ __cc_poll: true, keys: ["1"] });
      card.done();
    });

    test("three quick clicks and a click on the folded row send exactly once", () => {
      const card = mount(style);
      const opt = card.button("Other tools");
      card.click(opt);
      card.click(opt);
      card.click(opt);
      card.click(card.host.querySelector("[data-cc-row-head]") ?? undefined);
      expect(card.sends).toHaveLength(1);
      card.done();
    });
  });
}
