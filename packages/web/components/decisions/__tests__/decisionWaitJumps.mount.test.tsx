import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-103804: the decision page's status line says "Waiting on you", but it is
// plain text, and the answer controls sit below the body, the report and the
// recommendation. A reader ready to decide clicked the words and went nowhere.
// The line that says the decision waits on you takes you to where you answer.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realPerms = { ...(await import("../../../hooks/useSyncPendingPermissions")) };
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ ...realPerms, usePendingPermissions: () => undefined }));
const realJump = { ...(await import("../../../hooks/useJumpToDecisionAsk")) };
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ ...realJump, useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
const realEmbed = { ...(await import("../../PublishedPageEmbed")) };
mock.module("../../PublishedPageEmbed", () => ({ ...realEmbed, PublishedPageEmbed: () => null }));
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

import { closeDomWindow } from "../../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-1" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  Event: dom.window.Event,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} takeRecords() { return []; } },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("the 'Waiting on you' line is a control that takes the reader to the answer rows", async () => {
  const me = "u-me";
  const decision: any = {
    _id: "d-wait", short_id: "sd-1", conversation_id: "c1", status: "pending", blocking: true, in_queue: true, asked_user_ids: [me],
    created_at: Date.now() - 60_000, question: "Ship the migration now, or wait for the backfill?",
    context_md: "## Why it matters\n\nA long context the reader scrolls past.\n\n".repeat(6),
    options: [{ label: "Ship now", description: "the backfill runs after" }, { label: "Wait", description: "nothing ships today" }],
  };
  useInboxStore.setState((s: any) => ({ currentUser: { ...(s.currentUser ?? {}), _id: me, name: "Me" }, sessionDecisions: { ...s.sessionDecisions, [decision._id]: decision } }));
  useInboxStore.getState().syncTable("decisionDetails", [{
    _id: decision._id, decision, doc: null, task: null, stack: null, ladder: [], asked_users: [{ _id: me, name: "Me" }], holder_role: null, grant_offer: null, grant: null,
  } as any]);

  const scrolled: Element[] = [];
  const focused: Element[] = [];
  (dom.window.HTMLElement.prototype as any).scrollIntoView = function () { scrolled.push(this); };
  const realFocus = dom.window.HTMLElement.prototype.focus;
  dom.window.HTMLElement.prototype.focus = function (this: HTMLElement, ...a: any[]) { focused.push(this); return realFocus.apply(this, a as any); };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<MemoryRouter><DecisionDocument id="d-wait" /></MemoryRouter>));

  // The page draws the answer rows for this pending decision.
  const rows = Array.from(container.querySelectorAll("[data-option]"));
  expect(rows.length).toBeGreaterThanOrEqual(2);

  // The status line is there, in the header.
  const header = container.querySelector("header")!;
  const label = Array.from(header.querySelectorAll("*")).find((el) => el.children.length === 0 && el.textContent?.trim() === "Waiting on you") as HTMLElement | undefined;
  expect(label).toBeDefined();

  // It can be acted on: it is (or sits inside) a button or a link.
  const control = label!.closest("button, a[href], [role='button'], [role='link']") as HTMLElement | null;
  expect(control, "the 'Waiting on you' status is plain text: it cannot be clicked to reach the answer").not.toBeNull();

  // Acting on it reaches the answer rows: scrolls them into view, moves focus into them, or links to their anchor.
  await act(async () => { control!.click(); await new Promise((r) => setTimeout(r, 20)); });
  const containsRows = (el: Element | null) => !!el && rows.some((r) => el === r || el.contains(r) || r.contains(el));
  const href = control!.getAttribute("href");
  const anchored = href?.startsWith("#") ? containsRows(document.getElementById(href.slice(1))) : false;
  expect(scrolled.some(containsRows) || focused.some(containsRows) || anchored).toBe(true);

  await act(() => root.unmount());
}, 60_000);
