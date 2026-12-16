// A row picked on /priorities moves the address once, straight to what the
// row names (ct-112142). The real list (PrioritiesView) is mounted in a pane
// the way the stage mounts one (its pane scope: the pane's own navigate and
// leaf), and a person's gestures drive it: a click on a session line, a click
// on a task line, and Enter on a line the keyboard focus walked to
// (usePriorityFocus → router.push). Every history write is recorded.
//
// The field case (replay rp-39459): Priorities pinned beside a conversation.
// The press focused the Priorities pane, so the address became /priorities;
// the row then opened beside it (since ct-112372 the click does both, in one update). The address went Priorities → the
// conversation the other pane showed → the target, and that middle page took
// Priorities' place in Back. Also here: the same picks on an unpinned
// /priorities reached by Back from a conversation, which always moved once.
// The store-level cases are in lib/__tests__/stagePinnedAddress.test.ts.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesPinnedAddress.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/inbox");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { leavesOf } = await import("../../store/stageSplit");
const { stageFocus, stageNavigateLeaf } = await import("../../lib/stage");
const { TabParamsCtx, parseTabLocation } = await import("../../lib/tabParams");
const { ShortcutProvider } = await import("../../shortcuts");
const { mount, view, block } = await import("../../test-helpers/prioritiesList");

const PRIORITIES = "/priorities?person=&hide=";
const A = `/conversation/${fixtureId("evalrq")}`; // the conversation read before (pri-1's first session)
const B = `/conversation/${fixtureId("crflow")}`; // another session on pri-1
const TASK = "/tasks/ct-101"; // a task on pri-1

// Every write to the address, in order: its verb and where it left the address.
const here = () => window.location.pathname + window.location.search;
const writes: string[] = [];
for (const verb of ["pushState", "replaceState"] as const) {
  const real = window.history[verb].bind(window.history);
  (window.history as any)[verb] = (state: unknown, unused: string, url?: string | URL | null) => {
    real(state, unused, url);
    writes.push(`${verb === "pushState" ? "push" : "replace"} ${here()}`);
  };
}

const state = () => useInboxStore.getState();
const tab = () => state().tabs.find((t) => t.id === state().activeTabId)!;
const leaves = () => leavesOf(tab().layout!);
const line = (el: HTMLElement, item: string) => block(el, "pri-1").querySelector(`li[data-item="${item}"] [data-item-link]`) as HTMLAnchorElement;
const back = () => new Promise<void>((resolve) => {
  window.addEventListener("popstate", () => resolve(), { once: true });
  window.history.back();
});
async function press(key: string) {
  await act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
}
/** Walks the keyboard focus to a line, then presses Enter on it. */
async function enterOn(el: HTMLElement, item: string) {
  const want = `it:pri-1/${item}`;
  for (let i = 0; i < 20 && !el.querySelector(`[data-kb-focus="${want}"]`); i++) await press("j");
  expect(el.querySelector(`[data-kb-focus="${want}"]`)).not.toBeNull();
  writes.length = 0;
  await press("Enter");
}
async function click(a: HTMLAnchorElement) {
  await act(async () => { a.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
}

/** /priorities as a pane of the stage: its scope routes the page's own pushes through its leaf. */
function Pane({ leafId }: { leafId?: string }) {
  const scope = React.useMemo(() => ({
    tabId: "t1", ...parseTabLocation(PRIORITIES), params: {}, isActive: true, isVisible: true, leafId,
    navigate: leafId ? (p: string, mode: "push" | "replace") => stageNavigateLeaf(leafId, p, mode) : undefined,
  }), [leafId]);
  return <ShortcutProvider><TabParamsCtx.Provider value={scope as any}>{view()}</TabParamsCtx.Provider></ShortcutProvider>;
}

let page: Awaited<ReturnType<typeof mount>> | null = null;
afterEach(async () => { await page?.unmount(); page = null; });

/** Priorities pinned on the left, conversation A on the right being read; then a press lands in Priorities. */
async function pinned() {
  window.history.replaceState(null, "", A);
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Priorities", path: PRIORITIES, createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  state().stageInsertLeaf("root", "right", A);
  state().stageSetLeafPinned(leaves()[0].id, true);
  stageFocus(leaves()[1].id);
  expect(here()).toBe(A);
  page = await mount(<Pane leafId={leaves()[0].id} />, PRIORITIES);
  // A click on a line first focuses the Priorities pane (StageSplitView's click capture; ct-112372).
  await act(async () => { stageFocus(leaves()[0].id); });
  expect(here()).toBe(PRIORITIES);
  writes.length = 0;
  return page.container;
}

/** No split: A was open, then Back brought /priorities back. */
async function unpinned() {
  window.history.replaceState(null, "", PRIORITIES);
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Priorities", path: PRIORITIES, createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  window.history.pushState(null, "", A);
  await back();
  expect(here()).toBe(PRIORITIES);
  page = await mount(<Pane />, PRIORITIES);
  writes.length = 0;
  return page.container;
}

beforeEach(() => { writes.length = 0; });

test("pinned: clicking a session line pushes it once; Back returns to Priorities as it was", async () => {
  const el = await pinned();
  const entries = window.history.length;
  await click(line(el, "jx7crfl"));
  expect(writes).toEqual([`push ${B}`]);
  expect(window.history.length).toBe(entries + 1);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, B]);
  await back();
  expect(here()).toBe(PRIORITIES);
}, 60_000);

test("pinned: clicking a task line pushes it once", async () => {
  const el = await pinned();
  await click(line(el, "ct-101"));
  expect(writes).toEqual([`push ${TASK}`]);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, TASK]);
}, 60_000);

test("pinned: Enter on a keyboard-focused session line pushes it once", async () => {
  const el = await pinned();
  await enterOn(el, "jx7crfl");
  expect(writes).toEqual([`push ${B}`]);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, B]);
}, 60_000);

test("pinned: the line naming what the other pane shows moves the address once, to it, in place", async () => {
  const el = await pinned();
  const entries = window.history.length;
  await click(line(el, "jx7eval"));
  // Focusing the pane that already shows A is the only move: the address follows
  // focus in place, as any pane focus does, and history gains nothing.
  expect(writes).toEqual([`replace ${A}`]);
  expect(window.history.length).toBe(entries);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, A]);
}, 60_000);

test("unpinned, reached by Back: a session click, a task click and Enter each push their target once", async () => {
  let el = await unpinned();
  await click(line(el, "jx7crfl"));
  expect(writes).toEqual([`push ${B}`]);
  await page!.unmount(); page = null;

  el = await unpinned();
  await click(line(el, "ct-101"));
  expect(writes).toEqual([`push ${TASK}`]);
  await page!.unmount(); page = null;

  el = await unpinned();
  await click(line(el, "jx7eval"));
  expect(writes).toEqual([`push ${A}`]);
  await page!.unmount(); page = null;

  el = await unpinned();
  await enterOn(el, "jx7crfl");
  expect(writes).toEqual([`push ${B}`]);
}, 60_000);
