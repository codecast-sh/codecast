// Text typed into a question card's free-text field is never silently dropped
// by Submit (ct-102922).
//
// A field's text became an answer only through its own Add/Enter. Submit sent
// `selections` alone, so a person who picked a button on every question, typed
// their own words into a field and pressed "Submit answers 4/4" sent only the
// picks: the agent never saw the words and nothing on screen said so. Submit
// must either carry the pending text to the agent or not send at all and keep
// the text in the field for the person to act on.
// Run: bun test components/conversation/blocks/askPendingText.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

let dom: any;

async function mount() {
  if (!dom) {
    const { JSDOM } = await import("jsdom");
    dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh" });
    for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
      Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
    }
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  }
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (node: React.ReactNode) => React.act(() => { root.render(node); });
  return { React, render, host, unmount: () => React.act(() => root.unmount()) };
}

afterAll(() => { if (dom) closeDomWindow(dom); });

const QUESTIONS = [
  { header: "Scope", question: "Which scope?", options: [{ label: "Small" }, { label: "Large" }] },
  { header: "Order", question: "Which first?", options: [{ label: "Web" }, { label: "Mobile" }] },
];
const TYPED = "only on Fridays";

test("Submit does not silently drop text still sitting in a free-text field", async () => {
  const { ModernAskUserQuestion } = await import("./ModernAskUserQuestion");
  const m = await mount();
  const sent: string[] = [];
  await m.render(
    <ModernAskUserQuestion
      tool={{ id: "toolu_pending_text", name: "AskUserQuestion", input: JSON.stringify({ questions: QUESTIONS }) } as any}
      parsedInput={{ questions: QUESTIONS }}
      onSendMessage={(c) => sent.push(c)}
    />,
  );
  const click = (el: Element) => m.React.act(() => { (el as HTMLElement).dispatchEvent(new window.Event("click", { bubbles: true })); });
  const button = (label: string, nth = 0) => {
    const found = [...m.host.querySelectorAll("button")].filter((b) => b.textContent?.trim().startsWith(label));
    expect(found.length).toBeGreaterThan(nth);
    return found[nth];
  };

  // A pick on every question, the way the reported card was answered.
  await click(button("Small"));
  await click(button("Web"));

  // Words typed into the second question's field; neither Add nor Enter pressed.
  const fields = [...m.host.querySelectorAll<HTMLInputElement>("input[aria-label='Answer in your own words']")];
  expect(fields.length).toBe(2);
  const field = fields[1];
  await m.React.act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(field, TYPED);
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  expect(field.value).toBe(TYPED);

  await click(button("Submit answers"));

  if (sent.length > 0) {
    // Submitted: the person's own words must reach the agent with the picks.
    expect(sent.join("\n")).toContain(TYPED);
  } else {
    // Held back: the words must still be there for the person to act on.
    const still = [...m.host.querySelectorAll<HTMLInputElement>("input[aria-label='Answer in your own words']")];
    expect(still.some((f) => f.value === TYPED)).toBe(true);
  }
  await m.unmount();
});
