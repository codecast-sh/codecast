import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();
const React = await import("react");
const { useInboxStore } = await import("../../store/inboxStore");
const { usePaneScope } = await import("../RoutePane");
const { TabParamsCtx } = await import("../../lib/tabParams");
const { block, mount, row, task, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

const ROWS = [row(1, "Ship the redesign", 1, [task("ct-12", "Write", "open", "high")]), row(2, "Cut spend", 2, [task("ct-21", "Drop", "open", "high")])];
const log: string[] = [];
function Pane() {
  const tab = useInboxStore((s) => s.tabs.find((t) => t.id === "t1")!);
  const { ctxValue } = usePaneScope({ tabId: "t1", path: tab.path, isActive: true });
  log.push(tab.path);
  return <TabParamsCtx.Provider value={ctxValue}>{ctxValue.pathname === "/priorities" ? view({ rows: ROWS }) : <div data-priority-page>{tab.path}</div>}</TabParamsCtx.Provider>;
}

test("probe", async () => {
  useInboxStore.setState({ tabs: [{ id: "t1", title: "P", path: "/priorities", createdAt: 0 }], activeTabId: "t1" } as any);
  useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: { hidden: [`team:${TEAM_ID}x`] } } } }));
  const p = await mount(<Pane />, "/priorities");
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  console.log("after mount", useInboxStore.getState().tabs[0].path, location.pathname + location.search);
  const link = block(p.container, "pri-1").querySelector("[data-priority-title]") as HTMLElement;
  await act(async () => { link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, button: 0 })); });
  for (let i = 0; i < 20; i++) { await act(async () => { await new Promise((r) => setTimeout(r, 100)); }); }
  console.log("after click", useInboxStore.getState().tabs[0].path, location.pathname + location.search);
  console.log([...new Set(log)]);
  await p.unmount();
}, 60000);
