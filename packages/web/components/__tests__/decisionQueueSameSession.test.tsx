import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, describe, expect, mock, test } from "bun:test";

// ct-102700: answering one of a session's questions in the stepper moved on
// through the whole cross-session queue, past that same session's other open
// question, so the person had to click back to it by hand. Answering must land
// on the same session's remaining question first, wherever it sits in the queue.

import { JSDOM } from "jsdom";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/questions",
  pretendToBeVisual: true,
});
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_A = "convaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CONV_B = "convbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const item = (key: string, conversationId: string) => ({
  key,
  source: "decide" as const,
  conversationId,
  question: `question ${key}`,
  options: [{ label: "yes" }, { label: "no" }],
  blocking: true,
  createdAt: 1,
  decisionId: `id-${key}`,
  shortId: `sd-${key}`,
});

let queue: Array<ReturnType<typeof item>> = [];
let lastStepper: any = null;

const realQueueModule = { ...(await import("../../hooks/useDecisionQueue")) };
mock.module("../../hooks/useDecisionQueue", () => ({
  ...realQueueModule,
  useDecisionQueue: () => queue,
}));
mock.module("../decisions/DecisionDocument", () => ({
  DecisionDocument: ({ id, nav }: { id: string; nav?: any }) => <div data-decision-doc={id}>{nav}</div>,
}));
mock.module("../../app/inbox/QueuePageClient", () => ({
  InboxConversation: ({ sessionId }: { sessionId: string }) => {
    const stepper = React.useContext(realQueueModule.DecisionStepperContext);
    lastStepper = stepper;
    return <div data-conv={sessionId} data-stepper-item={stepper?.item?.key} />;
  },
}));

const React = await import("react");
const { DecisionQueue } = await import("../DecisionQueue");
const { createRoot } = await import("react-dom/client");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

async function answerFrom(initial: ReturnType<typeof item>, all: ReturnType<typeof item>[]) {
  queue = all;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const shown = () => container.querySelector("[data-conv]")?.getAttribute("data-stepper-item");
  await act(async () => root.render(<DecisionQueue initialConversationId={initial.conversationId} initialKey={initial.key} />));
  expect(shown()).toBe(initial.key);
  // Answered: the stepper advances, then the store removes the item.
  await act(async () => lastStepper.onDone());
  queue = all.filter((i) => i.key !== initial.key);
  await act(async () => root.render(<DecisionQueue initialConversationId={initial.conversationId} initialKey={initial.key} />));
  const after = shown();
  await act(async () => root.unmount());
  container.remove();
  return after;
}

describe("answering a session's question lands on that session's other open question", () => {
  test("its other question sits earlier in the queue (answered the second, the first is still open)", async () => {
    const a1 = item("decide:a1", CONV_A), a2 = item("decide:a2", CONV_A), b1 = item("decide:b1", CONV_B);
    expect(await answerFrom(a2, [a1, a2, b1])).toBe("decide:a1");
  });

  test("its other question sits later, behind another session's", async () => {
    const a1 = item("decide:a1", CONV_A), a2 = item("decide:a2", CONV_A), b1 = item("decide:b1", CONV_B);
    expect(await answerFrom(a1, [a1, b1, a2])).toBe("decide:a2");
  });

  test("with no other question in the session, it walks on through the queue", async () => {
    const a1 = item("decide:a1", CONV_A), b1 = item("decide:b1", CONV_B), b2 = item("decide:b2", CONV_B);
    expect(await answerFrom(a1, [a1, b1, b2])).toBe("decide:b1");
  });
});
