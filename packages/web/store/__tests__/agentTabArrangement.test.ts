import { afterEach, describe, expect, it } from "bun:test";
import { AGENT_TAB_KEY } from "../../lib/desktopHandoff";
import { groupPatchesByTable } from "../mutativeMiddleware";
import { dispatchFieldMapForThisTab, persistableFromThisTab, withoutSharedArrangement } from "../agentTabArrangement";

// The driver's stamp lives in sessionStorage; a plain object stands in for it.
const store = new Map<string, string>();
(globalThis as any).sessionStorage ??= {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const drive = (on: boolean) => (on ? sessionStorage.setItem(AGENT_TAB_KEY, "1") : sessionStorage.removeItem(AGENT_TAB_KEY));

afterEach(() => drive(false));

const patches = [
  { op: "replace", path: ["tabs"], value: [{ id: "t1" }] },
  { op: "replace", path: ["activeTabId"], value: "t1" },
  { op: "replace", path: ["sessions", "s1", "title"], value: "x" },
];

describe("an agent's tab keeps its window arrangement to itself", () => {
  it("a person's tab persists and loads the arrangement as before", () => {
    expect(persistableFromThisTab(patches)).toBe(patches);
    const cached = { tabs: [{ id: "t1" }], activeTabId: "t1", sessions: {} };
    expect(withoutSharedArrangement(cached)).toBe(cached);
    const map = dispatchFieldMapForThisTab({ tabs: { table: "client_state" }, activeTabId: { table: "client_state" } } as Record<string, any>);
    expect(map.tabs).toEqual({ table: "client_state" });
  });

  it("a driven tab neither writes the arrangement to disk nor loads the shared one", () => {
    drive(true);
    expect(persistableFromThisTab(patches).map((p) => p.path[0])).toEqual(["sessions"]);
    expect(withoutSharedArrangement({ tabs: [{ id: "t1" }], activeTabId: "t1", sidePanelSessionId: "s", sessions: {} })).toEqual({ sessions: {} });
  });

  it("a driven tab groups no arrangement into its dispatch, even when the driver announced itself after boot", () => {
    const map = dispatchFieldMapForThisTab({ tabs: { table: "client_state" }, activeTabId: { table: "client_state" }, other: { table: "t" } } as Record<string, any>);
    expect(map.tabs).toBeDefined();
    drive(true);
    expect(map.tabs).toBeUndefined();
    expect("activeTabId" in map).toBe(false);
    expect(map.other).toEqual({ table: "t" });
  });

  it("the store's own grouping sends a driven tab's layout change to no table", () => {
    const state = { tabs: [{ id: "t1" }], activeTabId: "t1" };
    const tabPatches = [{ op: "replace", path: ["tabs"], value: state.tabs }] as any;
    expect(groupPatchesByTable(tabPatches, state)?.client_state?._?.tabs).toEqual(state.tabs);
    drive(true);
    expect(groupPatchesByTable(tabPatches, state)?.client_state).toBeUndefined();
  });
});
