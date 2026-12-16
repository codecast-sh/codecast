// A row picked in a pinned pane moves the address once, straight to what the
// row names (ct-112142).
//
// The field case (replay rp-39459): Priorities pinned beside a conversation.
// Pressing in Priorities focuses its pane, so the address becomes
// /priorities. The row's link then opens beside it (openInPinnedStage), and
// the address went Priorities → the conversation the other pane showed → the
// target: the other pane was focused first, and focusing it wrote that pane's
// old page into the address before the target was pushed. That old page also
// took Priorities' place in history, so Back from the target skipped
// Priorities. A row naming the page the other pane already shows moved the
// address once, as it should.
// Run: bun test lib/__tests__/stagePinnedAddress.test.ts
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox" });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  location: dom.window.location,
  history: dom.window.history,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const { useInboxStore } = await import("../../store/inboxStore");
const { leavesOf } = await import("../../store/stageSplit");
const { openInPinnedStage, stageFocus } = await import("../stage");

const A = "jx7a59b2vez0ye4t5c1gtcx9t58kwzza"; // the conversation beside Priorities
const B = "jx77swd33dnybk09zc9z5htmp58kx427"; // a session row on Priorities
const PRIORITIES = "/priorities?person=&hide=";
const TASK = "/tasks/ct-106635"; // a task row on Priorities

// Every address the page moves to, in order.
const here = () => dom.window.location.pathname + dom.window.location.search;
const moves: string[] = [];
for (const verb of ["pushState", "replaceState"] as const) {
  const real = dom.window.history[verb].bind(dom.window.history);
  (dom.window.history as any)[verb] = (state: unknown, unused: string, url?: string | URL | null) => {
    const before = here();
    real(state, unused, url);
    if (here() !== before) moves.push(here());
  };
}

const state = () => useInboxStore.getState();
const leaves = () => {
  const s = state();
  return leavesOf(s.tabs.find((t) => t.id === s.activeTabId)!.layout!);
};

/** Priorities pinned on the left, conversation A on the right being read; then a press in Priorities. */
beforeEach(() => {
  dom.window.history.replaceState(null, "", `/conversation/${A}`);
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Priorities", path: PRIORITIES, createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  state().stageInsertLeaf("root", "right", `/conversation/${A}`);
  state().stageSetLeafPinned(leaves()[0].id, true);
  stageFocus(leaves()[1].id);
  expect(here()).toBe(`/conversation/${A}`);
  stageFocus(leaves()[0].id);
  expect(here()).toBe(PRIORITIES);
  moves.length = 0;
});

/** Back, waited out (jsdom traverses on a later task). */
const back = () => new Promise<void>((resolve) => {
  dom.window.addEventListener("popstate", () => resolve(), { once: true });
  dom.window.history.back();
});

test("a session row moves the address once, straight to that session, and Back returns to Priorities", async () => {
  const entries = dom.window.history.length;
  expect(openInPinnedStage(`/conversation/${B}`)).toBe(true);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, `/conversation/${B}`]);
  expect(moves).toEqual([`/conversation/${B}`]);
  expect(dom.window.history.length).toBe(entries + 1);
  await back();
  expect(here()).toBe(PRIORITIES);
});

test("a task row moves the address once, straight to the task", () => {
  expect(openInPinnedStage(TASK)).toBe(true);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, TASK]);
  expect(moves).toEqual([TASK]);
});

test("a row naming what the other pane already shows moves the address once, to it", () => {
  expect(openInPinnedStage(`/conversation/${A}`)).toBe(true);
  expect(moves).toEqual([`/conversation/${A}`]);
});
