// A layout and the Decisions page's view. The bare page is Mine, whatever view it was last left on, so a layout holds
// the view on screen when it is saved or updated, not that last one, and names it in the address it reopens.
import { afterEach, expect, test } from "bun:test";
import { createWorkspace } from "../workspace";
import { useInboxStore } from "../inboxStore";
import { switchToWorkbench } from "../../lib/workbenchSwitch";

afterEach(() => {
  const real = useInboxStore.getInitialState();
  useInboxStore.setState({ tabs: [], activeTabId: null, clientState: real.clientState, createSavedView: real.createSavedView, updateSavedView: real.updateSavedView } as any);
});

test("a layout saved or updated on the Decisions page reopens on the view it showed", () => {
  const TEAM = { tab: "team", owner: "user:u2" };
  const tabAt = (path: string, layout?: unknown) =>
    useInboxStore.setState({ tabs: [{ id: "t", title: "", path, createdAt: 0, layout }], activeTabId: "t", workspace: createWorkspace(), clientState: { ui: { decision_view: TEAM } } } as any);
  const split = (path: string) => ({ type: "split", id: "b", dir: "row", sizes: [50, 50], children: [{ type: "leaf", id: "l", path }, { type: "leaf", id: "r", path: "/inbox" }] });
  let saved: any;
  let updated: any;
  useInboxStore.setState({ createSavedView: (v: any) => { saved = v.prefs; }, updateSavedView: (_id: string, fields: any) => { updated = fields.prefs; } } as any);
  const reopened = (snap: any) => {
    const pushed: string[] = [];
    switchToWorkbench(snap, { push: (p) => { pushed.push(p); } }, "/tasks");
    return pushed;
  };
  for (const [address, path, back] of [
    ["/decisions", "/decisions", "/decisions"],
    ["/decisions?tab=team&owner=user:u2", "/decisions", "/decisions?tab=team&owner=user:u2"],
    ["/decisions/sd-1?tab=team&owner=user:u2", "/decisions/sd-1", "/decisions/sd-1?tab=team&owner=user:u2"],
  ]) {
    tabAt(address);
    useInboxStore.getState().saveWorkbench("Deciding", path);
    useInboxStore.getState().updateWorkbench("w", path);
    for (const snap of [saved, updated]) {
      tabAt("/tasks");
      expect(reopened(snap)).toEqual([back]);
    }
  }
  // Split, the Decisions pane out of focus.
  for (const address of ["/decisions", "/decisions?tab=team&owner=user:u2"]) {
    tabAt("/inbox", split(address));
    useInboxStore.getState().saveWorkbench("Deciding", "/inbox");
    useInboxStore.getState().updateWorkbench("w", "/inbox");
    for (const snap of [saved, updated]) {
      tabAt("/inbox");
      switchToWorkbench(snap, { push: () => {} }, "/inbox");
      expect((useInboxStore.getState().tabs[0] as any).layout.children.map((l: any) => l.path)).toEqual([address, "/inbox"]);
    }
  }
});

test("switching layouts with a decision open changes the list beside it and keeps the decision", () => {
  const TEAM = { tab: "team", owner: "user:u2" };
  const layout = (decision_view: unknown) => ({ path: "/decisions", slots: {}, views: { decision_view } }) as any;
  const leaf = (id: string, path: string) => ({ type: "leaf", id, path });
  const onScreen = (address: string, split = false) =>
    useInboxStore.setState({
      tabs: [{ id: "t", title: "", path: split ? "/inbox" : address, createdAt: 0, ...(split ? { layout: { type: "split", id: "b", dir: "row", sizes: [50, 50], children: [leaf("l", address), leaf("r", "/inbox")] }, focusedLeafId: "r" } : {}) }],
      activeTabId: "t", workspace: createWorkspace(), clientState: { ui: {} },
    } as any);
  for (const [address, snap, want] of [
    ["/decisions/sd-1", layout(TEAM), "/decisions/sd-1?tab=team&owner=user:u2"],
    ["/decisions/sd-1?tab=team&owner=user:u2", layout(null), "/decisions/sd-1"],
    ["/decisions/sd-1?set=sd-1,sd-2&tab=team", layout(null), "/decisions/sd-1?set=sd-1,sd-2"],
    ["/decisions/sd-1?set=sd-1,sd-2", layout(TEAM), "/decisions/sd-1?set=sd-1,sd-2&tab=team&owner=user:u2"],
    // Saved without a Decisions view: the list stays as it is.
    ["/decisions/sd-1?tab=team", { path: "/decisions", slots: {}, views: { task_view: null } } as any, null],
    ["/decisions?tab=team", { path: "/decisions", slots: {}, views: { task_view: null } } as any, null],
  ] as const) {
    onScreen(address);
    const pushed: string[] = [];
    switchToWorkbench(snap, { push: (p) => { pushed.push(p); } }, address.split("?")[0]);
    expect(pushed).toEqual(want ? [want] : []);

    onScreen(address, true);
    switchToWorkbench(snap, { push: () => {} }, "/inbox");
    expect((useInboxStore.getState().tabs[0] as any).layout.children.map((l: any) => l.path)).toEqual([want ?? address, "/inbox"]);
  }
});
