import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/tasks" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  KeyboardEvent: dom.window.KeyboardEvent,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
// The list virtualizes its rows; give the scroller a height so they mount.
Object.defineProperties(dom.window.HTMLElement.prototype, {
  offsetHeight: { get() { return this.hasAttribute("data-index") ? 40 : 600; } },
  offsetWidth: { get: () => 1000 },
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here — after the globals above — not as a static import.
const {createRoot} = await import("react-dom/client");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const { GenericListView } = await import("../GenericListView");
const { TabParamsCtx } = await import("../../lib/tabParams");

// The open item is the row that reads as current. Keyboard focus started on row 0 and never moved, so with a
// decision open the first row of the first group lit up instead (sd-7339 open, someone else's row highlighted).
type Item = { id: string };
const ITEMS: Item[] = ["a", "b", "c", "d"].map((id) => ({ id }));

function mountList() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const ctx = { tabId: "t1", pathname: "/tasks", params: {}, searchParams: new URLSearchParams(), isActive: true };
  return {
    render: async (items: Item[], activeItemId?: string) => {
      await act(() => root.render(
        <MemoryRouter initialEntries={["/tasks"]}>
          <TabParamsCtx.Provider value={ctx}>
            <GenericListView<Item>
              title="Tasks"
              tabs={[]}
              activeTab=""
              onTabChange={() => {}}
              flatItems={items}
              renderRow={(item) => <span data-id={item.id}>{item.id}</span>}
              getItemId={(item) => item.id}
              getItemRoute={(item) => `/tasks/${item.id}`}
              emptyMessage="none"
              activeItemId={activeItemId}
            />
          </TabParamsCtx.Provider>
        </MemoryRouter>,
      ));
    },
    focused: () => container.querySelector("[data-list-focused] [data-id]")?.getAttribute("data-id") ?? null,
    press: async (key: string) => {
      await act(() => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })); });
    },
    cleanup: async () => { await act(() => root.unmount()); container.remove(); },
  };
}

test("focus starts on the open row, not row 0", async () => {
  const list = mountList();
  await list.render(ITEMS, "c");
  expect(list.focused()).toBe("c");
  await list.cleanup();
});

test("focus moves to the open row when its row arrives after the address", async () => {
  const list = mountList();
  await list.render([], "c");
  await list.render(ITEMS, "c");
  expect(list.focused()).toBe("c");
  await list.cleanup();
});

test("j/k move freely after the open row is focused, and reopening it focuses it again", async () => {
  const list = mountList();
  await list.render(ITEMS, "c");
  await list.press("j");
  expect(list.focused()).toBe("d");
  await list.render([...ITEMS], "c");
  expect(list.focused()).toBe("d");
  await list.render(ITEMS, undefined);
  await list.render(ITEMS, "c");
  expect(list.focused()).toBe("c");
  await list.cleanup();
});

test("with nothing open no row reads as focused until the keyboard is used, and j starts on row 0", async () => {
  const list = mountList();
  await list.render(ITEMS);
  expect(list.focused()).toBe(null);
  await list.press("j");
  expect(list.focused()).toBe("a");
  await list.press("j");
  expect(list.focused()).toBe("b");
  await list.cleanup();
});

test("with no row lit, Enter and the actions shortcut only light row 0; the next press acts on it", async () => {
  const { useInboxStore } = await import("../../store/inboxStore");
  const list = mountList();
  await list.render(ITEMS);
  await list.press("d");
  expect(list.focused()).toBe("a");
  expect(useInboxStore.getState().palette.open).toBe(false);
  await list.press("d");
  expect(useInboxStore.getState().palette.open).toBe(true);
  expect((useInboxStore.getState().palette.targets as Item[] | undefined)?.map((t) => t.id)).toEqual(["a"]);
  await list.cleanup();
  await act(() => { useInboxStore.getState().closePalette(); });

  const fresh = mountList();
  await fresh.render(ITEMS);
  await fresh.press("Enter");
  expect(fresh.focused()).toBe("a");
  await fresh.cleanup();
});
