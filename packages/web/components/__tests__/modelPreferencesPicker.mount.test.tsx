// The model picker with a person's own arrangement of it (users.model_preferences):
// starred models first, hidden ones out of the list but still reachable (the
// hidden list, search), a hidden model the session is on still listed, a drag
// and an Alt+arrow that reorder, and the store write each control makes.
//
// Run: bun test --timeout 120000 components/__tests__/modelPreferencesPicker.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../ModelEffortPicker");
let menu: typeof import("../ui/dropdown-menu");

const writes: Array<[string, unknown]> = [];
const INVENTORY = ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5", "openai/gpt-5", "mistral/mistral-large"];
const storeState: any = {
  currentUser: { _id: "u1", default_models: {}, model_preferences: {} },
  clientState: { ui: {} },
  machineRoster: [{ device_id: "d1", model_inventory: { hash: "h", collected_at: 1, clients: { opencode: INVENTORY } } }],
  setDefaultModel() {},
  setModelPreference(agent: string, pref: unknown) {
    writes.push([agent, pref]);
    const next = { ...storeState.currentUser.model_preferences };
    if (pref) next[agent] = pref; else delete next[agent];
    storeState.currentUser = { ...storeState.currentUser, model_preferences: next };
  },
};

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLAnchorElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "DOMRect", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
  if (!(globalThis as any).CSS) (globalThis as any).CSS = { escape: (s: string) => s.replace(/["\\]/g, "\\$&") };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  const h = React.createElement;
  const useInboxStore = Object.assign((selector?: (s: typeof storeState) => unknown) => (selector ? selector(storeState) : storeState), {
    getState: () => storeState,
    setState() {},
    subscribe: () => () => {},
  });
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore, isConvexId: (id: string) => /^[a-z0-9]{32}$/.test(id) }));
  mock.module("../../store/mutativeMiddleware", () => ({ DispatchNotWiredError: class extends Error { parked = false; }, isParkedDispatchError: () => false }));
  mock.module("../../hooks/useSyncDevices", () => ({ useSyncDevices: () => ({ ready: true }) }));
  mock.module("../../hooks/useLiveSessionMeta", () => ({ useLiveSessionMeta: () => undefined, liveSessionMetaOf: () => undefined }));
  mock.module("../../hooks/useSyncAgentDefinitions", () => ({ useAgentDefinitions: () => [] }));
  mock.module("sonner", () => ({ toast: { success() {}, error() {} } }));
  const realShortcutsHelp = await import("../KeyboardShortcutsHelp");
  mock.module("../KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, KeyCap: ({ children }: any) => h("kbd", null, children) }));
  ({ createRoot } = await import("react-dom/client"));
  mod = await import("../ModelEffortPicker");
  menu = await import("../ui/dropdown-menu");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  if (root) { React.act(() => root!.unmount()); root = null; }
  writes.length = 0;
  storeState.currentUser = { _id: "u1", default_models: {}, model_preferences: {} };
});

function renderMenu(props: Record<string, unknown> = {}) {
  const h = React.createElement;
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(h(menu.DropdownMenu, { open: true }, h(menu.DropdownMenuTrigger, null, "t"), h(mod.ModelEffortMenu, { agentType: "claude_code", modelKey: "default", effort: null, midSession: false, onSelect() {}, ...props } as any))));
}
const prefer = (agent: string, pref: unknown) => { storeState.currentUser = { ...storeState.currentUser, model_preferences: { [agent]: pref } }; };

const items = () => [...document.querySelectorAll<HTMLElement>("[role=menuitem][data-model-key]")];
const keys = () => items().map((el) => el.dataset.modelKey);
const row = (key: string) => items().find((el) => el.dataset.modelKey === key)!;
const button = (el: ParentNode, label: string) => el.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
const click = (el: HTMLElement) => React.act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });

test("starred models come first, in the person's order, and hidden ones leave the list", () => {
  prefer("claude", { starred: ["haiku"], hidden: ["fable"], order: ["sonnet", "opus"] });
  renderMenu();
  expect(keys()).toEqual(["default", "haiku", "sonnet", "opus"]);
});

test("a hidden model stays reachable: the hidden count opens it, and search finds it", () => {
  prefer("claude", { hidden: ["fable"] });
  renderMenu();
  expect(keys()).not.toContain("fable");
  click(document.querySelector<HTMLElement>('button[aria-label="Hidden models"]')!);
  expect(keys()).toContain("fable");
  // Search finds it too, with the control that shows it again.
  const search = document.querySelector<HTMLInputElement>("input")!;
  React.act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(search, "fab");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button(row("fable"), "Show")).toBeDefined();
});

test("a hidden model the session is on, or pinned as the default, still shows", () => {
  prefer("claude", { hidden: ["fable", "haiku"] });
  renderMenu({ midSession: true, modelKey: "fable" });
  expect(keys()).toContain("fable");
  expect(keys()).not.toContain("haiku");
  storeState.currentUser = { ...storeState.currentUser, default_models: { claude: "haiku" } };
  renderMenu({ midSession: false, modelKey: "default" });
  expect(keys()).toContain("haiku");
});

test("hiding every model of a client leaves the Default row and the way back", () => {
  prefer("claude", { hidden: ["fable", "opus", "sonnet", "haiku"] });
  renderMenu();
  expect(keys()).toEqual(["default"]);
  expect(document.querySelector('button[aria-label="Hidden models"]')).not.toBeNull();
});

test("star and hide write the person's preference through the store", () => {
  renderMenu();
  click(button(row("opus"), "Star"));
  expect(writes.at(-1)).toEqual(["claude", { starred: ["opus"] }]);
  renderMenu();
  expect(keys().slice(0, 2)).toEqual(["default", "opus"]);
  click(button(row("sonnet"), "Hide"));
  expect(writes.at(-1)).toEqual(["claude", { starred: ["opus"], hidden: ["sonnet"] }]);
});

test("Alt+ArrowDown moves a row one place, Alt+ArrowUp back", () => {
  renderMenu();
  const down = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
  React.act(() => { row("fable").dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  expect(writes.at(-1)).toEqual(["claude", { order: ["opus", "fable", "sonnet", "haiku"] }]);
  renderMenu();
  expect(keys().filter((k) => k !== "default")).toEqual(["opus", "fable", "sonnet", "haiku"]);
  React.act(() => { row("fable").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true })); });
  expect(writes.at(-1)).toEqual(["claude", { order: ["fable", "opus", "sonnet", "haiku"] }]);
});

test("dragging a row onto another moves it before or after, by the half it lands on", () => {
  renderMenu();
  const data = new Map<string, string>();
  const transfer = { setData: (k: string, v: string) => data.set(k, v), get types() { return [...data.keys()]; }, effectAllowed: "" };
  const fire = (el: HTMLElement, type: string, clientY = 0) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: transfer });
    Object.defineProperty(e, "clientY", { value: clientY });
    React.act(() => { el.dispatchEvent(e); });
  };
  expect(row("fable").getAttribute("draggable")).toBe("true");
  expect(row("default").getAttribute("draggable")).toBe("false");
  fire(row("haiku"), "dragstart");
  // jsdom lays nothing out: every box is 0 high at 0, so a pointer below 0 is the lower half.
  fire(row("fable"), "dragover", 0);
  fire(row("fable"), "drop", 0);
  expect(writes.at(-1)).toEqual(["claude", { order: ["haiku", "fable", "opus", "sonnet"] }]);
  fire(row("opus"), "dragend");
});

test("a dynamic client: a starred inventory model joins the head, a hidden one leaves it and is found by search", () => {
  prefer("opencode", { starred: ["mistral/mistral-large"], hidden: ["anthropic/claude-sonnet-5"] });
  renderMenu({ agentType: "opencode" });
  const listed = keys();
  expect(listed[0]).toBe("default");
  expect(listed[1]).toBe("mistral/mistral-large");
  expect(listed).not.toContain("anthropic/claude-sonnet-5");
  const search = document.querySelector<HTMLInputElement>("input")!;
  React.act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(search, "sonnet");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(keys()).toContain("anthropic/claude-sonnet-5");
});

test("a dynamic client whose machine reported no models: a hidden catalog model is still reached from the count", () => {
  const roster = storeState.machineRoster;
  storeState.machineRoster = [];
  try {
    renderMenu({ agentType: "opencode" });
    const first = keys().find((k) => k !== "default")!;
    React.act(() => root!.unmount());
    root = null;
    prefer("opencode", { hidden: [first] });
    renderMenu({ agentType: "opencode" });
    expect(keys()).not.toContain(first);
    click(document.querySelector<HTMLElement>('button[aria-label="Hidden models"]')!);
    expect(keys()).toContain(first);
  } finally {
    storeState.machineRoster = roster;
  }
});

test("a caller that is not the picker gets the catalog's head, whatever the person hid", async () => {
  const { useDynamicModels } = await import("../../hooks/useDynamicModels");
  prefer("opencode", { hidden: ["anthropic/claude-sonnet-5"] });
  const seen: Record<string, string[]> = {};
  const Probe = () => {
    seen.plain = useDynamicModels("opencode").featured.map((m) => m.key);
    seen.picker = useDynamicModels("opencode", null, []).featured.map((m) => m.key);
    return null;
  };
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(Probe)));
  expect(seen.plain).toContain("anthropic/claude-sonnet-5");
  expect(seen.picker).not.toContain("anthropic/claude-sonnet-5");
});

test("a row takes no drop from across the line under the starred models", () => {
  prefer("claude", { starred: ["opus"] });
  renderMenu();
  const fire = (el: HTMLElement, type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { setData() {}, types: ["codecast/model-row"], effectAllowed: "" } });
    Object.defineProperty(e, "clientY", { value: 0 });
    React.act(() => { el.dispatchEvent(e); });
    return e;
  };
  fire(row("haiku"), "dragstart");
  expect(fire(row("opus"), "dragover").defaultPrevented).toBe(false);
  expect(fire(row("sonnet"), "dragover").defaultPrevented).toBe(true);
  fire(row("haiku"), "dragend");
});

test("a starred model the inventory no longer lists shows nothing and the preference is kept", () => {
  prefer("opencode", { starred: ["ghost/model"] });
  renderMenu({ agentType: "opencode" });
  expect(keys()).not.toContain("ghost/model");
  expect(storeState.currentUser.model_preferences.opencode.starred).toEqual(["ghost/model"]);
});
