// Pressing a line in the unfocused Priorities pane does no stage work before
// the click lands; the click alone focuses the pane and opens the line, in one
// update (ct-112372).
//
// The field case (replay rp-39550): Priorities pinned beside a conversation,
// the conversation's pane focused. Every pick began with a press in the
// Priorities pane, and StageSplitView's onPointerDownCapture focused that pane
// on the press (stageFocus: a store write and a syncUrl that moved the address
// to /priorities) before the click opened the line beside it, a second full
// update. The press alone cost 0.7 s of script ("DIV#root.onpointerdown"), the
// page froze up to 1.2 s per pick, and three times the first click did nothing
// visible. Here the real stage (StageSplitView) is mounted with the real
// Priorities list in a pane beside a conversation, pinned and not, a person's
// press and click are dispatched on a session line, a task line and a
// priority's title, and every address write and stage change is recorded. A
// press anywhere else in the pane (empty space, a button) still focuses it on
// the way down.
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
// list /priorities draws once its query answers. Any other route pane, and the
// conversation pane, is a plain box: what it draws plays no part in a press in
// the Priorities pane.
const routePane = { ...(await import("../RoutePane")) };
mock.module("../RoutePane", () => ({
  ...routePane,
  RoutePane: (props: any) => {
    const { ctxValue } = routePane.usePaneScope(props);
    if (!props.path.startsWith("/priorities?")) return <div data-route-pane={props.path} />;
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
const LINES = [
  { what: "a session line", sel: `li[data-item="jx7crfl"] [data-item-link]`, to: `/conversation/${fixtureId("crflow")}` },
  { what: "a task line", sel: `li[data-item="ct-101"] [data-item-link]`, to: "/tasks/ct-101" },
  { what: "a priority's title", sel: "[data-priority-title]", to: "/priorities/pri-1" },
];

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
const back = () => new Promise<void>((resolve) => {
  window.addEventListener("popstate", () => resolve(), { once: true });
  window.history.back();
});

const state = () => useInboxStore.getState();
const tab = () => state().tabs.find((t) => t.id === state().activeTabId)!;
const leaves = () => leavesOf(tab().layout!);

function Stage() {
  const t = useInboxStore((s) => s.tabs.find((x) => x.id === "t1")!);
  return <StageSplitView tab={t} layout={stageRenderLayout(t, false)} isTabActive />;
}

let page: Awaited<ReturnType<typeof mount>> | null = null;
afterEach(async () => { await page?.unmount(); page = null; });

/** Priorities on the left (pinned or not), conversation A on the right, focused and in the address. */
async function stage(pinned: boolean) {
  window.history.replaceState(null, "", A);
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Priorities", path: PRIORITIES, createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  state().stageInsertLeaf("root", "right", A);
  const [pri, conv] = leaves();
  if (pinned) state().stageSetLeafPinned(pri.id, true);
  stageFocus(conv.id);
  expect(here()).toBe(A);
  page = await mount(<Stage />, PRIORITIES);
  const pane = page.container.querySelector(`[data-stage-leaf="${pri.id}"]`) as HTMLElement;
  expect(pane).not.toBeNull();
  writes.length = 0;
  return { pane, pri: pri.id, conv: conv.id };
}

const Pointer = (window as any).PointerEvent ?? window.MouseEvent;
const fire = (el: Element, ev: Event) => act(async () => { el.dispatchEvent(ev); });
const press = async (el: Element) => {
  await fire(el, new Pointer("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
  await fire(el, new Pointer("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
};
const click = (el: Element) => fire(el, new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
/** The owner's title waits out a double-click before it navigates (PriorityBlock's PriorityTitleLink). */
const titleWait = () => act(async () => { await new Promise((r) => setTimeout(r, 450)); });

for (const pinned of [true, false]) {
  const where = pinned ? "pinned" : "unpinned";
  for (const { what, sel, to } of LINES) {
    test(`${where}: a press on ${what} does no stage work; one click focuses the pane and opens it`, async () => {
      const { pane, pri } = await stage(pinned);
      const link = block(pane, "pri-1").querySelector(sel) as HTMLAnchorElement;
      expect(link?.getAttribute("href")).toBe(to);

      // The press: nothing moves. Not the address, not the stage, not its focus.
      const tabBefore = tab();
      await press(link);
      expect({ writes: [...writes], stageWritten: tab() !== tabBefore }).toEqual({ writes: [], stageWritten: false });
      // The line pressed is the line the click lands on.
      expect(link.isConnected).toBe(true);

      // The click: one new entry, for the line, with Priorities beneath it.
      await click(link);
      if (what === "a priority's title") await titleWait();
      expect(writes).toEqual([`replace ${PRIORITIES}`, `push ${to}`]);
      // Pinned, the line opens beside Priorities; unpinned, in Priorities' own pane.
      // Either way the pane showing it has focus.
      expect(leaves().map((l) => l.path)).toEqual(pinned ? [PRIORITIES, to] : [to, A]);
      expect(tab().focusedLeafId).toBe(pinned ? leaves()[1].id : pri);
      await back();
      expect(here()).toBe(PRIORITIES);
    }, 60_000);
  }

  test(`${where}: a press on empty space or a button still focuses the pane on the way down`, async () => {
    for (const target of [(p: HTMLElement) => block(p, "pri-1"), (p: HTMLElement) => p.querySelector("button:not(a button)") as HTMLElement]) {
      const { pane, pri } = await stage(pinned);
      const el = target(pane);
      expect(el).not.toBeNull();
      await fire(el, new Pointer("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
      expect(writes).toEqual([`replace ${PRIORITIES}`]);
      expect(tab().focusedLeafId).toBe(pri);
      await page!.unmount(); page = null;
    }
  }, 60_000);
}
