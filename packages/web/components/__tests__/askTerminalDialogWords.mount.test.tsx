import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// The daemon also posts a scraped terminal dialog into the conversation as an
// AskUserQuestion card. Typed words there would ride the same decline the
// daemon now refuses on a terminal dialog (Escape is Cancel on a
// confirmation: ct-112152), and the card would mark itself answered with
// words that never went in. So the in-conversation card, Classic and Modern,
// offers no box for words on a confirmation or any terminal dialog, while
// the agent's own question keeps it.
let modern = false;
const realStyle = { ...(await import("../../hooks/useVisualStyle")) };
mock.module("../../hooks/useVisualStyle", () => ({ ...realStyle, useIsModernStyle: () => modern }));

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
const { AskUserQuestionBlock } = await import("../conversation/blocks/interactiveBlocks");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const confirmation = {
  question: "This session belongs to another account",
  options: [{ label: "Continue" }, { label: "Cancel" }],
  isConfirmation: true,
};
const folderTrust = {
  question: "Do you trust the files in this folder?",
  options: [{ label: "Yes, proceed" }, { label: "No, exit" }],
  terminalDialog: true,
};
const agentQuestion = {
  question: "Which database should we use?",
  options: [{ label: "Postgres" }, { label: "SQLite" }],
};

let n = 0;
function offersWords(question: object): boolean {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<AskUserQuestionBlock tool={{ id: `ask${++n}`, name: "AskUserQuestion", input: JSON.stringify({ questions: [question] }) }} onSendMessage={() => {}} />);
  });
  const offered = modern
    ? !!host.querySelector('[aria-label="Answer in your own words"]')
    : [...host.querySelectorAll("button")].some((b) => b.textContent?.trim().endsWith("Other"));
  act(() => root.unmount());
  host.remove();
  return offered;
}

for (const style of ["Classic", "Modern"] as const) {
  test(`${style}: a terminal confirmation card offers no box for words`, () => {
    modern = style === "Modern";
    expect(offersWords(confirmation)).toBe(false);
  });
  test(`${style}: any other terminal dialog offers no box for words`, () => {
    modern = style === "Modern";
    expect(offersWords(folderTrust)).toBe(false);
  });
  test(`${style}: the agent's own question keeps its box for words`, () => {
    modern = style === "Modern";
    expect(offersWords(agentQuestion)).toBe(true);
  });
}
