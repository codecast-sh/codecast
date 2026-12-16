// Pressing a line in the unfocused Priorities pane does no stage work before
// the click lands; the click alone opens it (ct-112372).
//
// The field case (replay rp-39550): Priorities pinned beside a conversation,
// the conversation's pane focused. Every pick began with a press in the
// Priorities pane, and StageSplitView's onPointerDownCapture focused that pane
// on the press (stageFocus: a store write and a syncUrl that moved the address
// to /priorities) before the click opened the line beside it, a second full
// update. The press alone cost 0.7 s of script ("DIV#root.onpointerdown"), the
// page froze up to 1.2 s per pick, and three times the first click did nothing
// visible. Here the real stage (StageSplitView) is mounted with the real
// Priorities list in its pinned pane, a person's press and click are
// dispatched on a session line, and every address write and stage change is
// recorded.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesPress.mount.test.tsx
import { afterEach, expect, mock, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/inbox");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { TabParamsCtx } = await import("../../lib/tabParams");
const { ShortcutProvider } = await import("../../shortcuts");
const { mount, view, block } = await import("../../test-helpers/prioritiesList");

// The stage draws the real list in a route pane: the pane's own scope (its
// navigate and leaf, from the stage's usePaneScope) around PrioritiesView, the
// list /priorities draws once its query answers. The conversation pane beside
// it is a plain box: what it draws plays no part in a press in the other pane.
const routePane = { ...(await import("../RoutePane")) };
mock.module("../RoutePane", () => ({
  ...routePane,
  RoutePane: (props: any) => {
    const { ctxValue } = routePane.usePaneScope(props);
    return <ShortcutProvider><TabParamsCtx.Provider value={ctxValue as any}>{view()}</TabParamsCtx.Provider></ShortcutProvider>;
  },
}));
mock.module("../stage/SessionPane", () => ({ SessionPane: () => <div data-conversation-pane /> }));

const { useInboxStore } = await import("../../store/inboxStore");
const { leavesOf } = await import("../../store/stageSplit");
const { stageFocus, stageRenderLayout } = await import("../../lib/stage");
const StageSplitView = (await import("../stage/StageSplitView")).default;

const PRIORITIES = "/priorities?person=&hide=";
const A = `/conversation/${fixtureId("evalrq")}`; // the conversation being read beside Priorities
const B = `/conversation/${fixtureId("crflow")}`; // a session line on pri-1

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

function Stage() {
  const t = useInboxStore((s) => s.tabs.find((x) => x.id === "t1")!);
  return <StageSplitView tab={t} layout={stageRenderLayout(t, false)} isTabActive />;
}

let page: Awaited<ReturnType<typeof mount>> | null = null;
afterEach(async () => { await page?.unmount(); page = null; });

test("a press on a session line in the unfocused Priorities pane does no stage work; the click alone opens it", async () => {
  // Priorities pinned on the left, conversation A on the right, focused and in the address.
  window.history.replaceState(null, "", A);
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Priorities", path: PRIORITIES, createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  state().stageInsertLeaf("root", "right", A);
  const [pri, conv] = leaves();
  state().stageSetLeafPinned(pri.id, true);
  stageFocus(conv.id);
  expect(here()).toBe(A);

  page = await mount(<Stage />, PRIORITIES);
  const pane = page.container.querySelector(`[data-stage-leaf="${pri.id}"]`) as HTMLElement;
  expect(pane).not.toBeNull();
  const link = block(pane, "pri-1").querySelector(`li[data-item="jx7crfl"] [data-item-link]`) as HTMLAnchorElement;
  expect(link?.getAttribute("href")).toBe(B);

  // The press: nothing moves yet. Not the address, not the stage's focus.
  writes.length = 0;
  const tabBefore = tab();
  const Press = (window as any).PointerEvent ?? window.MouseEvent;
  await act(async () => { link.dispatchEvent(new Press("pointerdown", { bubbles: true, cancelable: true, button: 0 })); });
  expect({ writes: [...writes], focusMoved: tab().focusedLeafId !== conv.id, stageWritten: tab() !== tabBefore })
    .toEqual({ writes: [], focusMoved: false, stageWritten: false });
  // The line pressed is the line the click lands on.
  expect(link.isConnected).toBe(true);

  // The click: the address moves once, straight to B, and the pane showing B has focus.
  await act(async () => { link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  expect(writes).toEqual([`push ${B}`]);
  expect(leaves().map((l) => l.path)).toEqual([PRIORITIES, B]);
  expect(tab().focusedLeafId).toBe(leaves()[1].id);
}, 60_000);
