// A note on a plan-mode plan is never stranded on the web. The plan's card sends it only with Request changes, so after
// every other ending (passed by, Start pressed, answered in the terminal) it has to show in the composer's tray and go
// out, once, with the next message. Drawn with the real card and the real tray side by side.
// Run: bun test components/conversation/__tests__/planNotesTray.mount.test.tsx
import { afterAll, afterEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
dom.window.Element.prototype.scrollIntoView = () => {};
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { ThemeContext } = await import("../../ThemeProvider");
const { useInboxStore } = await import("../../../store/inboxStore");
const { PlanModeBlock } = await import("../blocks/interactiveBlocks");
const { ReviewBar } = await import("../../ReviewBar");
const { LiveTailContext } = await import("../../../lib/conversationBlockContexts");
const { attachReviewToMessage, createReviewComment, takeReviewBatch } = await import("../../../lib/reviewActions");
const { isPlanNote, planNotesKey } = await import("../../../lib/planReview");
const { planBatchOf } = await import("../../../lib/planReviewNotes");

const CONV = "plannotestray".padEnd(32, "0");
const NOTE = "SPLIT THIS STEP";
const plan = { id: "toolu_notes", name: "ExitPlanMode", input: JSON.stringify({ plan: "# Ship it\n\n1. Do it." }) };
const said = (id: string, call: { id: string; name: string; input: string }, timestamp: number) => ({ _id: id, message_uuid: id, role: "assistant", timestamp, tool_calls: [call] });
const planRow = said("m1", plan, 1);
const bashRow = said("m2", { id: "toolu_bash", name: "Bash", input: '{"command":"ls"}' }, 2);

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  dom.window.document.body.innerHTML = "";
  useInboxStore.setState({ reviewComments: {}, reviewMessageId: null, reviewEditingId: null, plans: {}, sessionDecisions: {} } as any);
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const hold = (rows: unknown[]) => act(() => { useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: rows } }) as any); });
const batch = (key = CONV) => useInboxStore.getState().reviewComments[key] ?? [];

/** Quote a block and write the note, through the writers the rail uses. */
function write(batchKey: string, messageId: string) {
  act(() => {
    const id = createReviewComment(batchKey, messageId, 1, "Do it.");
    useInboxStore.getState().commitReviewComment(batchKey, id, NOTE);
    useInboxStore.getState().setReviewEditingId(null);
  });
}

/** The plan's card and the composer's tray of its session. */
function draw(style: "classic" | "modern", card = true) {
  const sent: string[] = [];
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  const noop = () => {};
  act(() => root!.render(
    <ConvexProvider client={offlineConvexClient()}>
      <MemoryRouter>
        <ThemeContext.Provider value={{ theme: "light", toggleTheme: noop, visualStyle: style, setVisualStyle: noop }}>
          {card && <LiveTailContext.Provider value><div data-plan><PlanModeBlock tool={plan} conversationId={CONV} messageId="m1" onSendMessage={(c) => sent.push(c)} /></div></LiveTailContext.Provider>}
          <div data-tray><ReviewBar conversationId={CONV} /></div>
        </ThemeContext.Provider>
      </MemoryRouter>
    </ConvexProvider>,
  ));
  const press = (label: string) => act(() => ([...host.querySelectorAll("[data-plan] button")].find((b) => b.textContent?.trim().startsWith(label)) as HTMLButtonElement).click());
  return { sent, press, tray: () => host.querySelector("[data-tray]")!.textContent ?? "" };
}

/** The next two messages: the note goes with the first and with no other. */
function expectSentOnce(tray: () => string) {
  expect(tray()).toContain(NOTE);
  let first = "";
  act(() => { first = attachReviewToMessage(CONV, "typed"); });
  expect(first).toBe(`> Do it.\n\n${NOTE}\n\ntyped`);
  expect(tray()).toBe("");
  expect(attachReviewToMessage(CONV, "again")).toBe("again");
}

for (const style of ["classic", "modern"] as const) {
  test(`${style}: a plan passed by leaves its note in the tray, and the next message carries it once`, () => {
    hold([planRow]);
    write(CONV, planNotesKey("m1"));
    const { tray } = draw(style);
    hold([planRow, bashRow]);
    expectSentOnce(tray);
  });

  test(`${style}: Start leaves the note in the tray, and the next message carries it once`, () => {
    hold([planRow]);
    write(CONV, planNotesKey("m1"));
    const { sent, press, tray } = draw(style);
    press("Start");
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(NOTE);
    expectSentOnce(tray);
  });

  test(`${style}: Request changes carries the note, and no later message sends it again`, () => {
    hold([planRow]);
    write(CONV, planNotesKey("m1"));
    const { sent, press, tray } = draw(style);
    press("Request changes");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(NOTE);
    expect(batch()).toHaveLength(0);
    expect(tray()).toBe("");
    expect(attachReviewToMessage(CONV, "typed")).toBe("typed");
  });
}

test("a note whose card is not on the page shows in the tray and goes out once", () => {
  write(CONV, planNotesKey("m1"));
  expectSentOnce(draw("classic", false).tray);
});

// The page of a plan under review files its notes under the document's key (documentDetailReadOnly.mount.test.tsx),
// a batch of their own: only the plan's own buttons send them.
test("a note on a plan under review stays off the session's tray and out of its messages", () => {
  const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", KEY = "doc:jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  useInboxStore.setState({ plans: { [PLAN]: { _id: PLAN, doc_id: KEY.slice(4) } }, sessionDecisions: { sd1: { _id: "sd1", status: "pending", conversation_id: CONV, plan_review: { plan_id: PLAN, round: 1, hash: "h" } } } } as any);
  write(KEY, KEY);
  expect(planBatchOf(useInboxStore.getState() as any, KEY)).toEqual({ planId: PLAN, round: 1 });
  expect(batch(KEY).some(isPlanNote)).toBe(false);
  expect(draw("classic", false).tray()).toBe("");
  expect(attachReviewToMessage(CONV, "typed")).toBe("typed");
  expect(takeReviewBatch(CONV)).toBe("");
  expect(batch(KEY).map((c) => c.body)).toEqual([NOTE]);
});
