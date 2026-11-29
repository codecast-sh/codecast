// ct-103538: an answer typed on a decision but not sent is kept as a draft
// (store `drafts` under decisionDraftKey), yet only the card shows it. The
// Decisions list row must mark a pending decision that holds unsent typed
// text, so the person is brought back to finish it; empty or space-only text
// is no draft and gets no marker.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, location: dom.window.location,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent, Event: dom.window.Event, localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../../store/inboxStore");
const { decisionDraftKey } = await import("../../../lib/decisionQueue");
const { DecisionListRow } = await import("../DecisionListRow");
const convex = offlineConvexClient("https://example.convex.cloud");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const DRAFT = "Hold it until the migration lands, then ship behind the flag for the two teams that asked for it first.";
const ask = (): any => ({
  _id: "d-draft", short_id: "sd-4242", conversation_id: "c1", session_id: "s1", question: "Ship it?",
  options: [{ label: "Yes" }, { label: "No" }], kind: "single", blocking: true, status: "pending", created_at: 1, asked_user_ids: ["me"],
});
const state: any = { onOpenPalette: () => {} };

async function rowWithDraft(draft: Record<string, unknown> | undefined, compact = false) {
  useInboxStore.setState((s: any) => {
    const drafts = { ...s.drafts };
    if (draft) drafts[decisionDraftKey("d-draft")] = draft; else delete drafts[decisionDraftKey("d-draft")];
    return { drafts };
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const ctx = { now: 10, grouped: new Set<any>(), areaName: () => "", owner: () => null, compact };
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter><DecisionListRow d={ask()} state={state} ctx={ctx} /></MemoryRouter></ConvexProvider>));
  const text = container.textContent ?? "";
  expect(text).toContain("Ship it?"); // the row drew: a missing marker is the miss, not an empty render
  const marked = /draft/i.test(text) || !!container.querySelector("[data-decision-draft], [aria-label*='raft' i], [title*='raft' i]");
  await act(() => root.unmount());
  container.remove();
  return marked;
}

beforeEach(() => useInboxStore.setState((s: any) => ({ drafts: { ...s.drafts } })));

test("a pending decision holding an unsent typed answer is marked as a draft on its list row", async () => {
  expect(await rowWithDraft({ otherText: DRAFT })).toBe(true);
  expect(await rowWithDraft({ otherText: DRAFT }, true)).toBe(true);
});

test("no draft, or only spaces typed, leaves the row unmarked", async () => {
  expect(await rowWithDraft(undefined)).toBe(false);
  expect(await rowWithDraft({ otherText: "   " })).toBe(false);
});

test("the mark goes as soon as the draft does, with no remount (answered, or the text deleted)", async () => {
  useInboxStore.setState((s: any) => ({ drafts: { ...s.drafts, [decisionDraftKey("d-draft")]: { otherText: DRAFT } } }));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const ctx = { now: 10, grouped: new Set<any>(), areaName: () => "", owner: () => null };
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter><DecisionListRow d={ask()} state={state} ctx={ctx} /></MemoryRouter></ConvexProvider>));
  expect(container.querySelector("[data-decision-draft]")).not.toBeNull();
  // answerDecisionDraft drops the draft; another window's answer arrives the same way.
  await act(() => useInboxStore.setState((s: any) => { const drafts = { ...s.drafts }; delete drafts[decisionDraftKey("d-draft")]; return { drafts }; }));
  expect(container.querySelector("[data-decision-draft]")).toBeNull();
  await act(() => useInboxStore.setState((s: any) => ({ drafts: { ...s.drafts, [decisionDraftKey("d-draft")]: { otherText: DRAFT } } })));
  expect(container.querySelector("[data-decision-draft]")).not.toBeNull();
  await act(() => useInboxStore.setState((s: any) => ({ drafts: { ...s.drafts, [decisionDraftKey("d-draft")]: { otherText: "" } } })));
  expect(container.querySelector("[data-decision-draft]")).toBeNull();
  await act(() => root.unmount());
  container.remove();
});
