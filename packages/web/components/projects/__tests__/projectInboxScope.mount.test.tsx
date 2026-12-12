import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// A project page scopes the rail to its folder, and the rail's filter is saved
// per device. The page's scope must never be saved as the person's filter:
// closing the tab on the page reopens the inbox on their own filter, and a
// reload on the page then leaving it hands that filter back.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/projects/p1" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { chipBucketFilters, chipProjectFilters, useInboxStore } = await import("../../../store/inboxStore");
const { readSavedRailFilter, watchRailFilter } = await import("../../../store/railFilterPersist");
const { workProjectChipKey } = await import("../../../store/workProjects");
const { useProjectInboxScope } = await import("../useProjectInboxScope");

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

function Page({ id }: { id: string }) {
  useProjectInboxScope(id);
  return null;
}

const filterOf = () => {
  const st = useInboxStore.getState();
  return { labels: chipBucketFilters(st).map((t) => t.id), projects: chipProjectFilters(st).map((t) => t.id) };
};
const LABEL = { labels: ["b-billing"], projects: [] };
const SCOPE = { labels: [], projects: [workProjectChipKey("p1")] };

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length) stops.pop()!();
  useInboxStore.getState().setChipFilter([], []);
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function mountPage() {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<Page id="p1" />));
  return () => act(() => root.unmount());
}

describe("a project page's scope is never saved as the person's filter", () => {
  it("closing the tab on the page: the saved filter is still the person's label", () => {
    const storage = memoryStorage();
    stops.push(watchRailFilter(useInboxStore as any, storage));
    useInboxStore.getState().setActiveBucketFilter("b-billing");
    const leave = mountPage();
    expect(filterOf()).toEqual(SCOPE);
    // The tab closes here: what reopens /inbox is what was saved.
    const saved = readSavedRailFilter(storage)!;
    expect({ labels: saved.labels.map((t) => t.id), projects: saved.projects.map((t) => t.id) }).toEqual(LABEL);
    leave();
    expect(filterOf()).toEqual(LABEL);
  });

  it("a reload on the page, then leaving it, hands back the label", () => {
    const storage = memoryStorage();
    stops.push(watchRailFilter(useInboxStore as any, storage));
    useInboxStore.getState().setActiveBucketFilter("b-billing");
    mountPage(); // the page is open; the reload tears it down without cleanup
    stops.pop()!();
    useInboxStore.getState().setChipFilter([], []);

    // After the reload: the store restores the saved filter, then the page mounts again.
    stops.push(watchRailFilter(useInboxStore as any, storage));
    expect(filterOf()).toEqual(LABEL);
    const leave = mountPage();
    expect(filterOf()).toEqual(SCOPE);
    leave();
    expect(filterOf()).toEqual(LABEL);
  });

  it("a filter the person picks on the page is theirs, and is saved", () => {
    const storage = memoryStorage();
    stops.push(watchRailFilter(useInboxStore as any, storage));
    const leave = mountPage();
    useInboxStore.getState().setActiveBucketFilter("b-launch");
    expect(readSavedRailFilter(storage)!.labels.map((t) => t.id)).toEqual(["b-launch"]);
    leave();
    expect(filterOf().labels).toEqual(["b-launch"]);
  });
});
