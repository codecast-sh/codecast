import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-106400: a person types an answer into the card's own-words box, leaves
// it unsent, and later presses an option. The words must not vanish in
// silence: either they go with the option, or the option waits and the words
// stay in front of the person. Sending the option alone while the box still
// holds words is the miss.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

import { SessionDecisionCard } from "../../SessionDecisionCard";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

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
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("pressing an option while typed words sit unsent in the box does not send the option alone and drop the words", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  useInboxStore.getState().syncTable("sessionDecisions", [{
    _id: "dw1", short_id: "sd-w1", conversation_id: "cw1", status: "pending", blocking: true, created_at: Date.now() - 60_000,
    question: "Who tells RS?", options: [{ label: "You write to RS yourself" }, { label: "I draft it" }],
  } as any]);
  const answers: any[] = [];
  const real = useInboxStore.getState();
  useInboxStore.setState({
    commentOnDecision: (async () => {}) as any,
    askDecisionSession: (async () => {}) as any,
    answerDecision: (async (_id: string, input: any) => { answers.push(input); }) as any,
  });
  const card: any = {
    key: "decide:dw1", source: "decide", conversationId: "cw1", decisionId: "dw1",
    question: "Who tells RS?", options: [{ label: "You write to RS yourself" }, { label: "I draft it" }],
    blocking: true, createdAt: Date.now() - 60_000,
  };
  const stepper: any = { position: 1, total: 1, onDone: () => {}, onSkip: () => {}, onPrev: () => {} };
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={card} stepper={stepper} /></MemoryRouter>));

  // Open the own-words box and type, without sending.
  if (!pane.querySelector("textarea")) {
    await act(() => { pane.querySelector<HTMLElement>("[data-session-decision]")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "t", bubbles: true })); });
  }
  const box = pane.querySelector("textarea")!;
  expect(box).not.toBeNull();
  const words = "only if RS can do it tonight; otherwise wait for Monday";
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(() => { setValue.call(box, words); box.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  expect(answers).toEqual([]);

  // Later, press option 1.
  const option = pane.querySelector<HTMLElement>("[data-option]")!;
  await act(async () => { option.click(); await new Promise((r) => setTimeout(r, 0)); });

  const sentWithWords = answers.some((a) => a.index === 0 && typeof a.text === "string" && a.text.includes(words));
  const heldWithWordsShown = answers.length === 0 && pane.querySelector("textarea")?.value === words;
  if (!sentWithWords && !heldWithWordsShown) {
    throw new Error(`typed words dropped: answer sent ${JSON.stringify(answers.map(({ presence, ...a }) => a))} while the box held ${JSON.stringify(words)}`);
  }

  useInboxStore.setState({ commentOnDecision: real.commentOnDecision, askDecisionSession: real.askDecisionSession, answerDecision: real.answerDecision });
  useInboxStore.getState().clearDraft("decision:dw1");
  await act(() => root.unmount());
}, 30_000);
