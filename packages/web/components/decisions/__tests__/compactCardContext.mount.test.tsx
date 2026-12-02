import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceGlobals } from "../../../test-helpers/globals";

// A reader cannot choose from labels alone, so the compact card carries the
// asker's context inline, clipped, with the way to open it. Collapsed it is
// stripped text rather than parsed markdown, so a queue of ten cards parses
// nothing nobody opened.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
// Spread the real module: bun shares this mock with every later file in a run.
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
const markdownRenders: string[] = [];
// Wraps the real renderer rather than replacing it: bun shares this mock with every later file in a run, and those read real markdown.
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({
  MarkdownRenderer: (props: any) => { markdownRenders.push(props.content); return <div data-md><RealMarkdown {...props} /></div>; },
}));

import { DecisionCompactCard } from "../DecisionCompactCard";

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
  // The real canvas fence measures itself.
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here — after the globals above — not as a static import.
const {createRoot} = await import("react-dom/client");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const decision: any = {
  _id: "d1",
  short_id: "sd-95",
  conversation_id: "c1",
  session_id: "s1",
  question: "Ship the address keyed bounce guard and run the backfill?",
  context_md: "## What happened\n\nA contact gave us a **new** address on a call.\n\nThe bounce on the old one still blocks them.",
  options: [
    { label: "Ship it and run the backfill", description: "clears the stale flag on 110 contacts" },
    { label: "Ship it, hold the backfill", description: "the code path is fixed from now on" },
  ],
  blocking: true,
  status: "pending",
  kind: "single",
  created_at: Date.now() - 60_000,
};

const { MemoryRouter } = await import("react-router");
async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<MemoryRouter>{ui}</MemoryRouter>));
  return { container, unmount: () => act(() => root.unmount()) };
}

// ct-104754: a decision that rests on research elsewhere names that research
// in its context (a session, a doc, a task, a published page). The person must
// be able to open each one from the card as it first shows, before "Read the
// whole decision": collapsed, the context is plain text and none of them opens.
const REFS_CONTEXT =
  "The research is in session jx76sg7 and doc:k57f3x9d2n7vrjs2jaan05q4tyx8avxjs, filed under ct-104754. " +
  "Full review: https://codecast.sh/a/etd0aeimPNDn before you answer.\n\n" +
  "Short version: the call score drifts on long calls.";

function opensFromCard(body: Element, ref: string): boolean {
  return Array.from(body.querySelectorAll("a[href], button, [role=link], [role=button]")).some(
    (el) => (el.textContent ?? "").includes(ref) || (el.getAttribute("href") ?? "").includes(ref.replace(/^doc:/, "")),
  );
}

test("each reference in a collapsed card's context opens in one click, before Read more", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={{ ...decision, context_md: REFS_CONTEXT }} />);
  const body = container.querySelector("[data-decision-context]")!;
  expect(body).not.toBeNull();
  expect(body.hasAttribute("data-expanded")).toBe(false);
  const closed = ["jx76sg7", "doc:k57f3x9d2n7vrjs2jaan05q4tyx8avxjs", "ct-104754", "codecast.sh/a/etd0aeimPNDn"].filter((ref) => !opensFromCard(body, ref));
  expect(closed).toEqual([]);
  unmount();
});

test("a named link keeps its target while collapsed, and each reference opens its own page", async () => {
  const context_md = "Read [Fixing the Call Score](https://codecast.sh/a/fixcall) and session jx76sg7 first.";
  const { container, unmount } = await mount(<DecisionCompactCard decision={{ ...decision, context_md }} />);
  const links = Array.from(container.querySelectorAll("[data-decision-context] a")).map((a) => [a.textContent, a.getAttribute("href")]);
  expect(links).toEqual([["Fixing the Call Score", "https://codecast.sh/a/fixcall"], ["jx76sg7", "/conversation/jx76sg7"]]);
  expect(container.querySelector("[data-decision-context]")!.textContent).toBe("Read Fixing the Call Score and session jx76sg7 first.");
  unmount();
});

test("the context renders inline, as stripped text while collapsed", async () => {
  markdownRenders.length = 0;
  const { container, unmount } = await mount(<DecisionCompactCard decision={decision} />);
  const body = container.querySelector("[data-decision-context]")!;
  expect(body).not.toBeNull();
  // The reasoning is on the card, not only on the document page.
  expect(body.textContent).toContain("A contact gave us a new address on a call");
  // Collapsed: the heading marks and the bold marks are gone, and the
  // markdown renderer never ran.
  expect(body.textContent).not.toContain("##");
  expect(body.textContent).not.toContain("**");
  expect(markdownRenders).toEqual([]);
  unmount();
});

test("a context holding a canvas renders it while collapsed, never its raw HTML as text", async () => {
  markdownRenders.length = 0;
  const context_md = "```cast-canvas\n<div data-canvas-title=\"Options\"><b>A</b> vs <b>B</b></div>\n```\n\nWhy it matters.";
  const { container, unmount } = await mount(<DecisionCompactCard decision={{ ...decision, context_md }} />);
  expect(markdownRenders).toEqual([context_md]);
  expect(container.querySelector("[data-decision-context] [data-md]")).not.toBeNull();
  unmount();
});

test("the question is set in the document page's serif, and a blocking card is the call to action", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={decision} cta />);
  const card = container.querySelector("[data-decision-card]")!;
  expect(card.classList.contains("decision-card")).toBe(true);
  expect(card.getAttribute("data-cta")).toBe("true");
  expect(container.querySelector(".decision-question")!.textContent).toContain("bounce guard");
  unmount();
});

test("a card with no context renders no body at all", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={{ ...decision, context_md: undefined }} />);
  expect(container.querySelector("[data-decision-context]")).toBeNull();
  unmount();
});

test("a decision asked of somebody else names them, and an answer here lands on a store row", async () => {
  // Read by id from the transcript: no queue row, only the detail.
  const { useInboxStore } = await import("../../../store/inboxStore");
  const other = { ...decision, _id: "d-other", short_id: "sd-96" };
  useInboxStore.setState({
    currentUser: { _id: "me" } as any,
    sessionDecisions: {},
    decisionDetails: { "d-other": { _id: "d-other", decision: other, doc: null, task: null, stack: null, ladder: [], asked_users: [{ _id: "cam", name: "Cam" }], holder_role: null, grant_offer: null, grant: null } } as any,
  });
  const { container, unmount } = await mount(<DecisionCompactCard decision={other} askedOf="Cam" />);
  expect(container.querySelector("[data-decision-asked-of]")!.textContent).toBe("for Cam");
  const first = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Ship it and run the backfill"))!;
  await act(() => first.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  const row = useInboxStore.getState().sessionDecisions["d-other"];
  expect(row?.status).toBe("answered");
  expect(row?.answer_index).toBe(0);
  unmount();
});

test("the card's serif question and the call to action tint are defined in the stylesheet", () => {
  const css = readFileSync(join(import.meta.dir, "..", "decisions.css"), "utf8");
  expect(css).toMatch(/\.decision-card \.decision-question\s*\{[^}]*font-family:\s*var\(--font-serif\)/);
  expect(css).toMatch(/\.decision-card\[data-cta="true"\]/);
});
