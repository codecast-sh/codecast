// A person typed an answer into the docked decision card and pressed its one
// button, which read "Ask": the words went to the session as a question, the
// decision stayed open, and they dismissed it by hand (ct-105493). Answering in
// their own words was only on a ⌘Return chord named in a hint line. A card that
// takes words as either a question or an answer must offer the answer as a
// control a person can see and press, not only as a chord.
// Run: bun test components/conversation/__tests__/decisionDockOwnWords.mount.test.tsx
import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ModernDecisionDock } = await import("../ModernDecisionDock");

type Sent = { text: string; mode: "ask" | "answer" };

function mount(sent: Sent[]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <ModernDecisionDock
      question="Widen the line?"
      options={[{ label: "Yes", index: 0 }]}
      held={() => false}
      onAnswer={() => {}}
      text="Only widen it on desktop"
      onText={() => {}}
      onAnswerText={(text, mode) => sent.push({ text, mode })}
      textKeys="ask-or-answer"
      answerable
    />,
  ));
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

// The buttons that act on the typed words: those in the words' form.
const wordButtons = (host: HTMLElement) => {
  const box = host.querySelector("[data-decision-words]");
  const form = box?.closest("form");
  if (!form) throw new Error("no own-words form on the card");
  return Array.from(form.querySelectorAll("button"));
};

describe("the docked decision card's own words, when they can ask or answer", () => {
  test("a visible button sends the typed words as the answer", () => {
    const probe = mount([]);
    const count = wordButtons(probe.host).length;
    const labels = wordButtons(probe.host).map((b) => b.textContent?.trim());
    probe.unmount();

    const modes: string[] = [];
    for (let i = 0; i < count; i++) {
      const sent: Sent[] = [];
      const { host, unmount } = mount(sent);
      const button = wordButtons(host)[i];
      act(() => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
      for (const s of sent) {
        expect(s.text).toBe("Only widen it on desktop");
        modes.push(s.mode);
      }
      unmount();
    }
    // Buttons beside the words: [labels]. One of them must answer.
    expect({ labels, modes }).toEqual({ labels, modes: expect.arrayContaining(["answer"]) });
  });
});
