import { afterAll, expect, test } from "bun:test";
import { act, type ComponentType } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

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
const { AskUserQuestionBlock, PlanModeBlock } = await import("../conversation/blocks/interactiveBlocks");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// A card's answer names the call it answers. The daemon presses its keys only while
// that call is the one waiting, so an answer that lands late (a phone back online)
// never answers whatever is open by then.

const question = { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] };

/** The payloads a card sends as each of its buttons is pressed in turn. */
function pressEach(Card: ComponentType<{ tool: { id: string; name: string; input: string }; onSendMessage: (content: string) => void }>, tool: { id: string; name: string; input: string }, labels: string[]) {
  const sent: Array<Record<string, unknown>> = [];
  for (const label of labels) {
    const host = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(<Card tool={tool} onSendMessage={(content) => sent.push(JSON.parse(content))} />));
    const button = [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim().startsWith(label));
    expect(button, `a "${label}" button`).toBeDefined();
    act(() => { button!.click(); });
    act(() => root.unmount());
    host.remove();
  }
  return sent;
}

const plan = (id: string) => ({ id, name: "ExitPlanMode", input: JSON.stringify({ plan: "# Plan\n\n1. Do it." }) });
const ask = (id: string) => ({ id, name: "AskUserQuestion", input: JSON.stringify(question) });

test("every answer of a plan card names the plan's call", () => {
  const sent = pressEach(PlanModeBlock, plan("toolu_plan_1"), ["Start (clear context)", "Start (keep context)", "Request changes"]);
  expect(sent.map((p) => p.tool_use_id)).toEqual(["toolu_plan_1", "toolu_plan_1", "toolu_plan_1"]);
  expect(sent.map((p) => p.keys)).toEqual([["1"], ["3"], ["4"]]);
});

test("a question card's option names the question's call", () => {
  const [answer] = pressEach(AskUserQuestionBlock, ask("toolu_ask_1"), ["Blue"]);
  expect(answer).toEqual({ __cc_poll: true, keys: ["2"], display: "Blue", tool_use_id: "toolu_ask_1" });
});

test("a card for a dialog the daemon scraped from the terminal names no call, for it is none of the agent's", () => {
  const [answer] = pressEach(AskUserQuestionBlock, ask("interactive-prompt-abc123"), ["Blue"]);
  expect(answer).toEqual({ __cc_poll: true, keys: ["2"], display: "Blue" });
});
