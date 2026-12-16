import { afterEach, expect, test } from "bun:test";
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
const A = `/conversation/${fixtureId("evalrq")}`;
const state = () => useInboxStore.getState();
const tab = () => state().tabs.find((t) => t.id === state().activeTabId)!;
const leaves = () => leavesOf(tab().layout!);
const here = () => window.location.pathname + window.location.search;
function Pane({ leafId }: { leafId: string }) {
  const focused = useInboxStore((s: any) => s.tabs.find((t: any) => t.id === s.activeTabId)?.focusedLeafId === leafId);
  const scope = React.useMemo(() => ({
    tabId: "t1", ...parseTabLocation(PRIORITIES), params: {}, isActive: focused, isVisible: true, leafId,
    navigate: (p: string, mode: "push" | "replace") => stageNavigateLeaf(leafId, p, mode),
  }), [leafId, focused]);
  return <div onPointerDownCapture={() => { if (!focused) stageFocus(leafId); }}><ShortcutProvider><TabParamsCtx.Provider value={scope as any}>{view()}</TabParamsCtx.Provider></ShortcutProvider></div>;
}
test("experiment", async () => {
  window.history.replaceState(null, "", A);
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Priorities", path: PRIORITIES, createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  state().stageInsertLeaf("root", "right", A);
  state().stageSetLeafPinned(leaves()[0].id, true);
  stageFocus(leaves()[1].id);
  const page = await mount(<Pane leafId={leaves()[0].id} />, PRIORITIES);
  const el = page.container;
  const a = block(el, "pri-1").querySelector(`li[data-item="jx7crfl"] [data-item-link]`) as HTMLAnchorElement;
  const li = a.closest("li")!;
  const before = el.innerHTML;
  const mo = new (window as any).MutationObserver(() => {});
  mo.observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
  await act(async () => { a.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })); });
  const recs = mo.takeRecords();
  console.log("after pointerdown: here", here(), "connected", a.isConnected, "li same", block(el, "pri-1").querySelector(`li[data-item="jx7crfl"]`) === li, "mutations", recs.length);
  for (const r of recs.slice(0, 40)) console.log(r.type, (r.target as any).nodeName, (r.target as any).getAttribute?.("data-item") ?? (r.target as any).className?.toString?.().slice(0,60), r.attributeName, r.addedNodes?.length, r.removedNodes?.length);
  await act(async () => { a.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  console.log("after click: here", here(), leaves().map((l) => l.path));
  await page.unmount();
}, 60000);
