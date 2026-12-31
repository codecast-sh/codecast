import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A ⌘K session row: its status as the leading mark, its message count, and
// its workspace's icon only when that is not the active workspace.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
dom.window.HTMLElement.prototype.scrollIntoView = function () {};
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Event: dom.window.Event,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { Command } = await import("cmdk");
const { PaletteSessionRow } = await import("../PaletteRows");
const { useInboxStore } = await import("../../store/inboxStore");

const container = document.createElement("div");
document.body.appendChild(container);
let root = createRoot(container);
const before = useInboxStore.getState();

function setWorkspace(activeTeamId: string | null) {
  useInboxStore.setState({
    currentUser: { _id: "me" } as never,
    teams: [{ _id: "t1", name: "Codecast", icon: "rocket", icon_color: "cyan" }, { _id: "t2", name: "Union", icon: "flame", icon_color: "orange" }],
    clientState: { ...useInboxStore.getState().clientState, ui: { ...useInboxStore.getState().clientState.ui, active_team_id: activeTeamId } },
  } as never);
}

async function render(conv: Record<string, unknown>) {
  const standing = { state: "needs_input" as const, shelf: null, sub: false, mine: true };
  await act(() => root.render(
    <Command>
      <Command.List>
        <PaletteSessionRow conv={{ _id: "c1", title: "Priority merge flow design", updated_at: Date.now(), ...conv }} bucket={null} standing={standing} onSelect={() => {}} />
      </Command.List>
    </Command>,
  ));
  return container.querySelector<HTMLElement>("[data-palette-type=session]")!;
}

afterEach(async () => {
  await act(() => root.unmount());
  root = createRoot(container);
  useInboxStore.setState(before, true);
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom.window);
});

test("the status is the leading mark, and the count replaces the status word", async () => {
  setWorkspace("t1");
  const row = await render({ team_id: "t1", message_count: 128 });
  expect(row.querySelector("[data-palette-status]")?.getAttribute("data-palette-status")).toBe("needs_you");
  expect(row.querySelector("[data-status-word]")).toBeNull();
  expect(row.querySelector("[data-palette-messages]")?.textContent).toBe("128 msgs");
});

test("a session in the active workspace carries no workspace icon, nor the repo name", async () => {
  setWorkspace("t1");
  const row = await render({ team_id: "t1", git_root: "/Users/me/code/codecast", message_count: 3 });
  expect(row.querySelector("[data-palette-workspace]")).toBeNull();
  expect(row.textContent).not.toContain("codecast");
});

test("a session from another team shows that team's icon", async () => {
  setWorkspace("t1");
  const row = await render({ team_id: "t2", message_count: 3 });
  const mark = row.querySelector("[data-palette-workspace]");
  expect(mark?.getAttribute("data-palette-workspace")).toBe("team:t2");
  expect(mark?.getAttribute("title")).toBe("In Union");
});

test("a personal session seen from a team workspace is marked personal; from personal it is not", async () => {
  setWorkspace("t1");
  expect((await render({ team_id: null, message_count: 3 })).querySelector("[data-palette-workspace]")?.getAttribute("data-palette-workspace")).toBe("user:me");
  setWorkspace(null);
  expect((await render({ team_id: null, message_count: 3 })).querySelector("[data-palette-workspace]")).toBeNull();
  expect((await render({ team_id: "t1", message_count: 3 })).querySelector("[data-palette-workspace]")?.getAttribute("data-palette-workspace")).toBe("team:t1");
});

test("a row that does not say its workspace gets no icon", async () => {
  setWorkspace("t1");
  expect((await render({ message_count: 3 })).querySelector("[data-palette-workspace]")).toBeNull();
});

test("a row with no valid time draws without one instead of failing the palette", async () => {
  setWorkspace("t1");
  for (const updated_at of [undefined, null, Number.NaN]) {
    const row = await render({ team_id: "t1", message_count: 3, updated_at });
    expect(row.textContent).toContain("Priority merge flow design");
    expect(row.textContent).toEndWith("3 msgs");
  }
  expect((await render({ team_id: "t1", message_count: 3, updated_at: undefined, started_at: Date.now() - 3 * 3_600_000 })).textContent).toEndWith("3h ago");
});
