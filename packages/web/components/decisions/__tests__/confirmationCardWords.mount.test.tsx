import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// A terminal confirmation dialog ("This session belongs to another account",
// Continue / Cancel) is the terminal's own dialog, not the agent's question
// menu. Words typed on its card ride the decline-then-type payload, which the
// daemon drives as Escape then paste: on a confirmation Escape is Cancel, so
// the person's answer cancelled the dialog they meant to continue, and the
// card said "Answer sent" (ct-112152, rp-39460). So a confirmation card offers
// no box for typed words, on the sheet or the Modern dock, while an agent's
// AskUserQuestion menu card keeps it.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
const sent: Array<{ conversationId: string; content: string }> = [];
mock.module("../../../lib/sendToSession", () => ({ sendToSession: (conversationId: string, content: string) => { sent.push({ conversationId, content }); } }));
let modern = false;
const realStyle = { ...(await import("../../../hooks/useVisualStyle")) };
mock.module("../../../hooks/useVisualStyle", () => ({ ...realStyle, useIsModernStyle: () => modern }));

import { SessionDecisionCard } from "../../SessionDecisionCard";
import { useDecisionAnswer } from "../../../hooks/useDecisionAnswer";
import { useInboxStore } from "../../../store/inboxStore";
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

const CONV = "conf1234567890123456789012345678";

// The daemon reports a scraped terminal dialog as an open AskUserQuestion
// tool call; a confirmation carries isConfirmation.
function seed(question: any) {
  useInboxStore.setState((s: any) => ({
    messages: {
      ...s.messages,
      [CONV]: [{
        _id: "m1",
        role: "assistant",
        timestamp: Date.now() - 1000,
        content: "",
        tool_calls: [{ id: "tu1", name: "AskUserQuestion", input: JSON.stringify({ questions: [question] }) }],
      }],
    },
  }));
}

const confirmation = {
  question: "This session belongs to another account",
  options: [{ label: "Continue" }, { label: "Cancel (exit)" }],
  isConfirmation: true,
};
const menu = {
  question: "Which database should we use?",
  options: [{ label: "Postgres" }, { label: "SQLite" }],
};

// Folder trust as the daemon scrapes it: numbered, no "Type something." row,
// so not the agent's menu; the daemon marks it terminalDialog.
const trust = {
  question: "Do you trust the files in this folder?",
  options: [{ label: "Yes, proceed" }, { label: "No, exit" }],
  terminalDialog: true,
};

const item = (isConfirmation: boolean): any => ({
  key: `ask:${CONV}`,
  source: "ask",
  conversationId: CONV,
  question: "",
  options: [],
  blocking: true,
  createdAt: Date.now() - 60_000,
  ...(isConfirmation ? { isConfirmation: true } : {}),
});

async function mount(ui: React.ReactNode) {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter>{ui}</MemoryRouter>));
  return { pane, unmount: () => act(() => { root.unmount(); pane.remove(); }) };
}

const wordsOffered = (pane: HTMLElement) =>
  !!pane.querySelector("[data-decision-words], textarea") || (pane.textContent ?? "").includes("answer in your own words");

for (const [style, size] of [["sheet", "full"], ["Modern dock", "line"]] as const) {
  test(`${style}: a terminal confirmation card offers no box for typed words; its options still show`, async () => {
    modern = style === "Modern dock";
    seed(confirmation);
    const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} startSize={size} />);
    expect(pane.textContent).toContain("Continue");
    expect(wordsOffered(pane)).toBe(false);
    unmount();
  });

  test(`${style}: a terminal folder-trust card offers no box for typed words`, async () => {
    modern = style === "Modern dock";
    seed(trust);
    const { pane, unmount } = await mount(<SessionDecisionCard item={item(false)} stepper={null} startSize={size} />);
    expect(pane.textContent).toContain("Yes, proceed");
    expect(wordsOffered(pane)).toBe(false);
    unmount();
  });

  test(`${style}: an agent's question menu card still offers the box`, async () => {
    modern = style === "Modern dock";
    seed(menu);
    const { pane, unmount } = await mount(<SessionDecisionCard item={item(false)} stepper={null} startSize={size} />);
    expect(pane.textContent).toContain("Postgres");
    expect(wordsOffered(pane)).toBe(true);
    unmount();
  });
}

// Every surface that sends typed words (this card, the agent dock) reads them
// through useDecisionAnswer: on a terminal dialog it offers none, sends nothing
// and says so, so no surface can report words as sent there.
function Probe({ item: queued, words, out }: { item: any; words: string; out: { takesWords?: boolean; sent?: boolean } }) {
  const d = useDecisionAnswer(queued);
  out.takesWords = d.takesWords;
  if (out.sent === undefined && d.poll) out.sent = d.answerFreeText(words);
  return null;
}

test("typed words on a confirmation are neither offered nor sent", async () => {
  seed(confirmation);
  sent.length = 0;
  const out: { takesWords?: boolean; sent?: boolean } = {};
  const { unmount } = await mount(<Probe item={item(true)} words="please keep going" out={out} />);
  expect(out.takesWords).toBe(false);
  expect(out.sent).toBe(false);
  expect(sent).toEqual([]);
  unmount();
});

test("typed words on a folder-trust dialog are neither offered nor sent", async () => {
  seed(trust);
  sent.length = 0;
  const out: { takesWords?: boolean; sent?: boolean } = {};
  const { unmount } = await mount(<Probe item={item(false)} words="yes go ahead" out={out} />);
  expect(out.takesWords).toBe(false);
  expect(out.sent).toBe(false);
  expect(sent).toEqual([]);
  unmount();
});

test("typed words on an agent's question menu go out as its answer, naming the question", async () => {
  seed(menu);
  sent.length = 0;
  const out: { takesWords?: boolean; sent?: boolean } = {};
  const { unmount } = await mount(<Probe item={item(false)} words="use DuckDB" out={out} />);
  expect(out.takesWords).toBe(true);
  expect(out.sent).toBe(true);
  expect(sent).toEqual([{ conversationId: CONV, content: JSON.stringify({ __cc_poll: true, text: "use DuckDB", display: "use DuckDB", tool_use_id: "tu1" }) }]);
  unmount();
});
