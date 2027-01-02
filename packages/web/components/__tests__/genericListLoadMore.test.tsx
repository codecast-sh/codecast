// The list reads on by itself as the reader nears its end, and stops when a
// load fails: from there only the button loads again.
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  pretendToBeVisual: true,
  url: "https://codecast.sh/tasks",
});
// An end of the list that is always in view: each observer reports it at once.
class InView {
  constructor(private seen: (entries: any[]) => void) {}
  observe() { queueMicrotask(() => this.seen([{ isIntersecting: true }])); }
  disconnect() {}
  unobserve() {}
}
const restoreGlobals = replaceGlobals({
  IntersectionObserver: InView,
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperties(dom.window.HTMLElement.prototype, {
  offsetHeight: { get() { return this.hasAttribute("data-index") ? 40 : 600; } },
  offsetWidth: { get: () => 1000 },
});
dom.window.HTMLElement.prototype.scrollTo = () => {};

const { createRoot } = await import("react-dom/client");
const { GenericListView } = await import("../GenericListView");

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterAll(async () => { await act(() => root.unmount()); closeDomWindow(dom); restoreGlobals(); });

let loads = 0;
const load = () => { loads++; };
const draw = (more: { isLoadingMore?: boolean; loadMoreError?: string }) => act(async () => {
  root.render(
    <MemoryRouter initialEntries={["/decisions"]}>
      <GenericListView<{ id: string }>
        title="Decisions" tabs={[]} activeTab="" onTabChange={() => {}} groups={null} flatItems={[{ id: "a" }]}
        renderRow={(item) => <span>{item.id}</span>} getItemId={(item) => item.id} getItemRoute={(item) => `/decisions/${item.id}`}
        getSearchText={(item) => item.id} hasMore onLoadMore={load} {...more}
      />
    </MemoryRouter>,
  );
  await new Promise((r) => setTimeout(r, 5));
});

test("a failed load is not tried again until the reader presses", async () => {
  await draw({});
  expect(loads).toBe(1);
  await draw({ isLoadingMore: true });
  await draw({ loadMoreError: "Try again" });
  await draw({ loadMoreError: "Try again" });
  expect(loads).toBe(1);
  const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
  await act(async () => retry.click());
  expect(loads).toBe(2);
  // The retry worked: the list reads on by itself again.
  await draw({ isLoadingMore: true });
  await draw({});
  expect(loads).toBe(3);
});
