import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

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
const { AskUserQuestionBlock, PlanModeBlock } = await import("../blocks/interactiveBlocks");
const { ThemeContext } = await import("../../ThemeProvider");
const { ModernAskUserQuestion } = await import("../blocks/ModernAskUserQuestion");
const { LateAnswerBlock } = await import("../blocks/lateAnswerBlock");
const { noteCallRefused, noteCallSent, resetLateRefusalsForTest } = await import("../../../lib/lateRefusals");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// A question the agent asked while a subagent's permission was on screen: the answer was sent, the daemon refused it
// (another dialog covered the question) and wrote the refusal into the session, and the question is still open. Its card
// read "Sent" until a reload, with no way to answer again.

const input = { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] };
const optionButton = (host: Element, label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim().startsWith(label));

const wait = (ms: number) => { const until = Date.now() + ms; while (Date.now() < until); };

function mount(render: () => React.ReactElement) {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(render()));
  return { host, done: () => { act(() => root.unmount()); host.remove(); } };
}

for (const [name, card] of [
  ["the question card", (id: string, send: (c: string) => void) => <AskUserQuestionBlock tool={{ id, name: "AskUserQuestion", input: JSON.stringify(input) }} onSendMessage={send} />],
  ["the modern card", (id: string, send: (c: string) => void) => <ModernAskUserQuestion tool={{ id, name: "AskUserQuestion", input: JSON.stringify(input) }} parsedInput={input} onSendMessage={send} />],
] as const) {
  test(`${name} reads as sent after its answer, opens again once the daemon refuses it, and sends again`, () => {
    resetLateRefusalsForTest();
    const id = `toolu_${name.replace(/\W/g, "")}`;
    const sent: string[] = [];
    const { host, done } = mount(() => card(id, (c) => sent.push(c)));
    act(() => { optionButton(host, "Blue")!.click(); });
    expect(sent).toHaveLength(1);
    expect(optionButton(host, "Red")).toBeUndefined();
    // Not a refusal of this answer: one for an older one, or another call's.
    act(() => noteCallRefused(id, Date.now() - 60_000));
    act(() => noteCallRefused("toolu_other", Date.now() + 1000));
    expect(optionButton(host, "Red")).toBeUndefined();
    // The refusal row is written after the answer was sent, and the person answers again after reading it.
    wait(5);
    act(() => noteCallRefused(id, Date.now()));
    expect(optionButton(host, "Red")).toBeDefined();
    wait(5);
    act(() => { optionButton(host, "Red")!.click(); });
    expect(sent).toHaveLength(2);
    expect(optionButton(host, "Blue")).toBeUndefined();
    done();
  });
}

test("a card with no answer sent is not affected by a refusal row", () => {
  resetLateRefusalsForTest();
  noteCallSent("toolu_unrelated");
  const { host, done } = mount(() => <AskUserQuestionBlock tool={{ id: "toolu_fresh", name: "AskUserQuestion", input: JSON.stringify(input) }} onSendMessage={() => {}} />);
  act(() => noteCallRefused("toolu_fresh", Date.now()));
  expect(optionButton(host, "Blue")).toBeDefined();
  done();
});

test("the refusal row itself opens the card of the call it names", () => {
  resetLateRefusalsForTest();
  const sent: string[] = [];
  const { host, done } = mount(() => <AskUserQuestionBlock tool={{ id: "toolu_row", name: "AskUserQuestion", input: JSON.stringify(input) }} onSendMessage={(c) => sent.push(c)} />);
  act(() => { optionButton(host, "Blue")!.click(); });
  expect(optionButton(host, "Red")).toBeUndefined();
  wait(5);
  const row = mount(() => <LateAnswerBlock notice={{ said: "Your answer \"Blue\" came too late and was not sent.", notes: "", call: "toolu_row" }} timestamp={Date.now()} />);
  expect(optionButton(host, "Red")).toBeDefined();
  row.done();
  done();
});

// A plan's answer the menu had no line for (the daemon presses a line by its words and says so when there is none) is refused
// like a late one, and the plan is still open: its card must offer the three answers again.
const plan = { plan: "# Plan\n\n1. Do it." };
const planButton = (host: Element, label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim().startsWith(label));

for (const [name, style, start] of [["the classic plan card", "classic", "Start (clear context)"], ["the modern plan card", "modern", "Start, clear context"]] as const) {
  test(`${name} reads as sent after its answer, opens again once the daemon refuses it, and sends again`, () => {
    resetLateRefusalsForTest();
    const id = `toolu_${name.replace(/\W/g, "")}`;
    const sent: string[] = [];
    const { host, done } = mount(() => (
      <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
        <PlanModeBlock tool={{ id, name: "ExitPlanMode", input: JSON.stringify(plan) }} onSendMessage={(c) => sent.push(c)} />
      </ThemeContext.Provider>
    ));
    act(() => { planButton(host, start)!.click(); });
    expect(sent).toHaveLength(1);
    expect(planButton(host, start)).toBeUndefined();
    // Not a refusal of this answer: one for an older one, or another call's.
    act(() => noteCallRefused(id, Date.now() - 60_000));
    act(() => noteCallRefused("toolu_other", Date.now() + 1000));
    expect(planButton(host, start)).toBeUndefined();
    wait(5);
    act(() => noteCallRefused(id, Date.now()));
    expect(planButton(host, start)).toBeDefined();
    wait(5);
    act(() => { planButton(host, start)!.click(); });
    expect(sent).toHaveLength(2);
    expect(planButton(host, start)).toBeUndefined();
    done();
  });
}

test("a plan menu's refusal draws its own sentence and keeps the words, and an answer with no words offers no Send again", () => {
  const said = "Your answer \"Requested changes\" was not sent: Claude's menu has no line that asks for changes. No key was pressed.";
  const withWords = mount(() => <LateAnswerBlock notice={{ said, notes: "tighten the error path", call: "toolu_p" }} timestamp={Date.now()} />);
  expect(withWords.host.textContent).toContain("not sent: Claude's menu has no line that asks for changes");
  expect(withWords.host.textContent).not.toContain("came too late");
  expect(withWords.host.textContent).toContain("tighten the error path");
  withWords.done();
  const bare = mount(() => <LateAnswerBlock notice={{ said: said.replace("Requested changes", "Start (clear context)"), notes: "", call: "toolu_q" }} timestamp={Date.now()} />);
  expect(bare.host.textContent).toContain("Not sent");
  expect([...bare.host.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Send again");
  bare.done();
});
