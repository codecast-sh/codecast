// The model picker with a person's own arrangement of it (users.model_preferences):
// starred models first, hidden ones out of the list but still reachable (the
// hidden list, search), a hidden model the session is on still listed, a drag
// and an Alt+arrow that reorder, and the operation each control sends to the store.
//
// Run: bun test --timeout 120000 components/__tests__/modelPreferencesPicker.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";
import { applyModelPreferenceOp } from "@codecast/shared/contracts/modelPreferences";
import { featuredModelsFor } from "@codecast/shared/contracts/modelRail";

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
  // What the store's action does: record the operation, apply it with the shared function.
  setModelPreference(agent: string, op: any) {
    writes.push([agent, op]);
    const next = { ...storeState.currentUser.model_preferences };
    const result = applyModelPreferenceOp(next[agent], op);
    if (result) next[agent] = result; else delete next[agent];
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
// A missing row or button fails here, never later on a null.
const button = (el: ParentNode | undefined, label: string) => {
  const found = el?.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`no "${label}" button`);
  return found;
};
const search = (text: string) => {
  const input = document.querySelector<HTMLInputElement>("input")!;
  React.act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
// The foot of the list: an eye and "N hidden". It is the only way in to the hidden models on a static client.
const hiddenToggle = () => {
  const found = [...document.querySelectorAll<HTMLElement>("button[aria-pressed]")].find((b) => /^\d+ hidden$/.test(b.textContent?.trim() ?? ""));
  if (!found) throw new Error("no hidden toggle");
  return found;
};
const hasHiddenToggle = () => [...document.querySelectorAll("button[aria-pressed]")].some((b) => /^\d+ hidden$/.test(b.textContent?.trim() ?? ""));
const count = (key: string) => items().filter((el) => el.dataset.modelKey === key).length;
const click = (el: HTMLElement) => React.act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });

test("starred models come first, in the person's order, and hidden ones leave the list", () => {
  prefer("claude", { starred: ["haiku"], hidden: ["fable"], order: ["sonnet", "opus"] });
  renderMenu();
  expect(keys()).toEqual(["default", "haiku", "sonnet", "opus"]);
});

test("a hidden model stays reachable: the hidden count opens it", () => {
  prefer("claude", { hidden: ["fable"] });
  renderMenu();
  expect(keys()).not.toContain("fable");
  click(hiddenToggle());
  expect(keys()).toContain("fable");
  expect(button(row("fable"), "Show")).not.toBeNull();
});

test("a static client has no search box, and the hidden row reaches every hidden model", () => {
  // Claude's list is short and fixed: "opus" on screen must never be answered with "No models match".
  renderMenu();
  expect(document.querySelector("input")).toBeNull();
  prefer("claude", { hidden: ["fable", "haiku"] });
  renderMenu();
  expect(document.querySelector("input")).toBeNull();
  expect(keys()).not.toContain("fable");
  expect(hiddenToggle().textContent?.trim()).toBe("2 hidden");
  click(hiddenToggle());
  expect(keys()).toContain("fable");
  expect(keys()).toContain("haiku");
  // The control that shows it again is on the row the hidden list drew.
  click(button(row("fable"), "Show"));
  expect(writes.at(-1)).toEqual(["claude", { op: "show", key: "fable" }]);
  expect(keys()).toContain("fable");
});

test("the hidden row says how many are hidden, in words", () => {
  prefer("claude", { hidden: ["fable"] });
  renderMenu();
  expect(hiddenToggle().textContent?.trim()).toBe("1 hidden");
  // The words are the label: a tooltip that repeats them is gone.
  expect(hiddenToggle().getAttribute("title")).toBeNull();
});

test("a hidden row is as legible as a listed one: no opacity, quiet text no dimmer than the muted tone, Show visible without hover", () => {
  prefer("claude", { hidden: ["fable"], starred: ["opus"] });
  renderMenu();
  click(hiddenToggle());
  const hidden = row("fable");
  // Nothing on the row or inside it fades it, and nothing reaches the faintest text tone.
  for (const el of [hidden, ...hidden.querySelectorAll<HTMLElement>("*")]) {
    expect(el.className.toString()).not.toMatch(/(^|\s)opacity-(?!0\b|100\b)/);
    expect(el.className.toString()).not.toMatch(/text-sol-text-dim/);
  }
  // Show is there at rest, where a listed row keeps its Hide for the hover.
  expect(button(hidden, "Show").className).not.toMatch(/opacity-0/);
  expect(button(row("sonnet"), "Hide").className).toMatch(/opacity-0/);
  // The listed row's quiet text keeps its own tone, the hidden row's is the stronger one.
  expect(hidden.querySelector(".text-meta")!.className).toMatch(/text-sol-text-muted/);
});

test("the star and the eye sit on the name's line, so the description keeps the row's width", () => {
  renderMenu();
  const sonnet = row("sonnet");
  const spans = [...sonnet.querySelectorAll<HTMLElement>("span")];
  const name = spans.filter((el) => el.textContent === "Sonnet").at(-1)!;
  const hint = spans.find((el) => el.textContent === "Efficient for routine tasks")!;
  const nameLine = name.parentElement!;
  const column = nameLine.parentElement!;
  // Both buttons are in the name's line, the description is the column's other line.
  expect(nameLine.contains(button(sonnet, "Star"))).toBe(true);
  expect(nameLine.contains(button(sonnet, "Hide"))).toBe(true);
  expect(hint.parentElement === column).toBe(true);
  expect([...column.children].filter((el) => el.querySelector("button")).length).toBe(1);
  // They hold their place at rest (opacity, not display), so hovering moves nothing.
  expect(button(sonnet, "Star").className).toMatch(/opacity-0/);
  expect(button(sonnet, "Star").className).not.toMatch(/(^|\s)hidden(\s|$)/);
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
  expect(hasHiddenToggle()).toBe(true);
});

test("star and hide write the person's preference through the store", () => {
  renderMenu();
  click(button(row("opus"), "Star"));
  expect(writes.at(-1)).toEqual(["claude", { op: "star", key: "opus" }]);
  renderMenu();
  expect(keys().slice(0, 2)).toEqual(["default", "opus"]);
  click(button(row("sonnet"), "Hide"));
  expect(writes.at(-1)).toEqual(["claude", { op: "hide", key: "sonnet" }]);
  expect(storeState.currentUser.model_preferences.claude).toEqual({ starred: ["opus"], hidden: ["sonnet"] });
  renderMenu();
  click(button(row("opus"), "Unstar"));
  expect(writes.at(-1)).toEqual(["claude", { op: "unstar", key: "opus" }]);
});

test("Alt+ArrowDown moves a row one place, Alt+ArrowUp back", () => {
  renderMenu();
  const down = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
  React.act(() => { row("fable").dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  expect(writes.at(-1)).toEqual(["claude", { op: "move", key: "fable", before: "sonnet", shown: ["fable", "opus", "sonnet", "haiku"], after: "opus" }]);
  renderMenu();
  expect(keys().filter((k) => k !== "default")).toEqual(["opus", "fable", "sonnet", "haiku"]);
  React.act(() => { row("fable").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true })); });
  expect(writes.at(-1)).toEqual(["claude", { op: "move", key: "fable", before: "opus", shown: ["opus", "fable", "sonnet", "haiku"], after: null }]);
  renderMenu();
  expect(keys().filter((k) => k !== "default")).toEqual(["fable", "opus", "sonnet", "haiku"]);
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
  expect(writes.at(-1)).toEqual(["claude", { op: "move", key: "haiku", before: "fable", shown: ["fable", "opus", "sonnet", "haiku"], after: null }]);
  renderMenu();
  expect(keys().filter((k) => k !== "default")).toEqual(["haiku", "fable", "opus", "sonnet"]);
  fire(row("opus"), "dragend");
});

test("a dynamic client: a starred inventory model joins the head, a hidden one leaves it and is found by search", () => {
  prefer("opencode", { starred: ["mistral/mistral-large"], hidden: ["anthropic/claude-sonnet-5"] });
  renderMenu({ agentType: "opencode" });
  const listed = keys();
  expect(listed[0]).toBe("default");
  expect(listed[1]).toBe("mistral/mistral-large");
  expect(listed).not.toContain("anthropic/claude-sonnet-5");
  // The hidden list is closed: search alone reaches it, with the control that shows it again.
  search("sonnet");
  expect(count("anthropic/claude-sonnet-5")).toBe(1);
  expect(button(row("anthropic/claude-sonnet-5"), "Show")).not.toBeNull();
});

test("a dynamic client's search finds a listed model, and a hidden one, each once, with the hidden list open too", () => {
  prefer("opencode", { starred: ["mistral/mistral-large"], hidden: ["anthropic/claude-sonnet-5"] });
  renderMenu({ agentType: "opencode" });
  expect(document.querySelector("input")).not.toBeNull();
  // A model on screen above is found, once more, in the answer: never "No models match".
  search("mistral");
  expect(document.body.textContent).not.toContain("No models match");
  expect(count("mistral/mistral-large")).toBe(2);
  // The hidden list open: the hidden model is in it and in the answer, once each.
  click(hiddenToggle());
  search("sonnet");
  expect(count("anthropic/claude-sonnet-5")).toBe(2);
  search("zzz");
  expect(document.body.textContent).toContain("No models match");
});

test("a session on a bare model id keeps the hidden provider/model it names listed", () => {
  // The transcript rollup stores `claude-sonnet-5`, the rail's key is `anthropic/claude-sonnet-5`.
  prefer("opencode", { hidden: ["anthropic/claude-sonnet-5"] });
  renderMenu({ agentType: "opencode", midSession: true, modelKey: "claude-sonnet-5" });
  expect(keys()).toContain("anthropic/claude-sonnet-5");
  renderMenu({ agentType: "opencode", midSession: true, modelKey: "gpt-5" });
  expect(keys()).not.toContain("anthropic/claude-sonnet-5");
});

test("a machine that reports only models the featured families miss: the same list the phone draws", () => {
  const roster = storeState.machineRoster;
  storeState.machineRoster = [{ device_id: "d1", model_inventory: { hash: "h", collected_at: 1, clients: { opencode: ["acme/foo", "acme/bar"] } } }];
  try {
    prefer("opencode", { starred: ["acme/foo"] });
    renderMenu({ agentType: "opencode" });
    expect(keys()).toEqual(["default", "acme/foo"]);
    // Nothing starred: the catalog stands in.
    storeState.currentUser = { ...storeState.currentUser, model_preferences: {} };
    renderMenu({ agentType: "opencode" });
    expect(keys()).not.toContain("acme/foo");
    expect(keys().length).toBeGreaterThan(1);
  } finally {
    storeState.machineRoster = roster;
  }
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
    click(hiddenToggle());
    expect(keys()).toContain(first);
  } finally {
    storeState.machineRoster = roster;
  }
});

test("a caller that is not the picker gets the head without the person's preferences", async () => {
  const { useDynamicModels } = await import("../../hooks/useDynamicModels");
  prefer("opencode", { hidden: ["anthropic/claude-sonnet-5"] });
  const seen: Record<string, string[]> = {};
  const Probe = () => {
    seen.plain = useDynamicModels("opencode").featured.map((m) => m.key);
    return null;
  };
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(Probe)));
  expect(seen.plain).toContain("anthropic/claude-sonnet-5");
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

test("modelKeepKeys keeps the session's model, the pinned default, and the hidden provider/model a bare id names", async () => {
  const { modelKeepKeys } = await import("../../hooks/useModelPreferences");
  const pref = { hidden: ["anthropic/claude-sonnet-5", "openai/gpt-5"] };
  expect(modelKeepKeys(pref, "claude-sonnet-5", "default")).toEqual(["claude-sonnet-5", "anthropic/claude-sonnet-5"]);
  expect(modelKeepKeys(pref, "opus", "openai/gpt-5")).toEqual(["opus", "openai/gpt-5"]);
  // A bare id never keeps a hidden model it only ends like.
  expect(modelKeepKeys(pref, "5")).toEqual(["5"]);
});

test("a dynamic client whose person hid every featured model gets Default and the way back, not the catalog", () => {
  const featured = featuredModelsFor("opencode", INVENTORY).map((m) => m.key);
  expect(featured.length).toBeGreaterThan(0);
  prefer("opencode", { hidden: featured });
  renderMenu({ agentType: "opencode" });
  expect(keys()).toEqual(["default"]);
  click(hiddenToggle());
  expect(keys().filter((k) => k !== "default").sort()).toEqual([...featured].sort());
});

test("Alt+ArrowDown on the last starred row moves it below the one under it, as the list showed (the review's steps)", () => {
  // Opus was moved up once, then Sonnet and Haiku were starred: the list reads Sonnet, Haiku, Opus, Fable.
  prefer("claude", { starred: ["sonnet", "haiku"], order: ["opus", "fable", "sonnet", "haiku"] });
  renderMenu();
  expect(keys()).toEqual(["default", "sonnet", "haiku", "opus", "fable"]);
  React.act(() => { row("sonnet").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true })); });
  renderMenu();
  expect(keys()).toEqual(["default", "haiku", "sonnet", "opus", "fable"]);
  // At the end of its group the row has nowhere to go: a press sends nothing.
  const sent = writes.length;
  React.act(() => { row("sonnet").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true })); });
  expect(writes.length).toBe(sent);
});

test("the hidden row shows an arrow that turns when the list is open", () => {
  prefer("claude", { hidden: ["fable"] });
  renderMenu();
  const arrow = () => hiddenToggle().querySelector("svg")!;
  expect(arrow().getAttribute("class")).not.toMatch(/rotate-90/);
  click(hiddenToggle());
  expect(arrow().getAttribute("class")).toMatch(/rotate-90/);
  click(hiddenToggle());
  expect(arrow().getAttribute("class")).not.toMatch(/rotate-90/);
});

test("a search starts under a rule, so results that repeat a listed model read as a separate block", () => {
  renderMenu({ agentType: "opencode" });
  const block = document.querySelector<HTMLElement>("[data-model-search]");
  expect(block).not.toBeNull();
  expect(block!.className).toMatch(/border-t/);
  // The rule sits above the box and the results, and the listed rows are outside it.
  expect(block!.querySelector("input")).not.toBeNull();
  expect(block!.querySelector("[data-model-key]")).toBeNull();
  search("mistral");
  expect(block!.querySelector("[data-model-key]")).not.toBeNull();
  expect(items().filter((el) => !block!.contains(el)).length).toBeGreaterThan(0);
});

test("a row that can be dragged shows a grip and a grab cursor, a row that cannot shows neither", () => {
  prefer("claude", { hidden: ["fable"] });
  renderMenu();
  for (const key of ["opus", "sonnet", "haiku"]) {
    expect(row(key).querySelector("[data-model-grip]")).not.toBeNull();
    expect(row(key).className).toMatch(/cursor-grab/);
    // The grip is in the name's line with the star and the eye, so showing it moves nothing.
    expect(row(key).querySelector("[data-model-grip]")!.parentElement).toBe(button(row(key), "Star").parentElement);
  }
  // The Default row is not a model to place.
  expect(row("default").querySelector("[data-model-grip]")).toBeNull();
  expect(row("default").className).not.toMatch(/cursor-grab/);
  // A hidden row and a search result are not placed either.
  click(hiddenToggle());
  expect(row("fable").querySelector("[data-model-grip]")).toBeNull();
  expect(row("fable").className).not.toMatch(/cursor-grab/);
});

test("a hovered row keeps its quiet text on a tone that holds 4.5:1 on the highlight, in every style", () => {
  // The highlight is the cyan tint (the classic mustard left the description at 1.3:1), and the
  // quiet text of a row, listed or hidden, turns to the secondary tone on it. The rendered
  // colours were measured in the four themes (light, dark, minimal light, minimal dark).
  prefer("claude", { hidden: ["fable"] });
  renderMenu();
  click(hiddenToggle());
  for (const key of ["sonnet", "fable"]) {
    const el = row(key);
    expect(el.className).toMatch(/data-\[highlighted\]:bg-sol-cyan\/10/);
    expect(el.className).toMatch(/(^|\s)focus:bg-sol-cyan\/10/);
    expect(el.querySelector(".text-meta")!.className).toMatch(/group-data-\[highlighted\]:text-sol-text-secondary/);
  }
  const makeDefault = [...row("sonnet").querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "make default")!;
  expect(makeDefault.className).toMatch(/group-data-\[highlighted\]:text-sol-text-secondary/);
});

// ⌥↑/⌥↓ in the new-session box. The page's own chord router (useNewSessionChords) listens on the
// window in the capture phase, so it saw the key before the open picker's row did.
async function mountWithPage(pickerOpen: boolean) {
  const { ShortcutProvider } = await import("../../shortcuts/ShortcutProvider");
  const { useNewSessionChords } = await import("../../hooks/useNewSessionChords");
  const h = React.createElement;
  const calls: string[] = [];
  const handle = (name: string) => ({ current: { focus: () => { calls.push(`${name}.focus`); return true; }, isOpen: () => false, move: () => true, commitAndClose: () => { calls.push(`${name}.commit`); } } });
  const projects = handle("projects");
  const agents = handle("agents");
  function Page() {
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    useNewSessionChords(rootRef, projects as any, agents as any);
    return h("div", { ref: rootRef }, h("textarea", { id: "composer" }));
  }
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(h(ShortcutProvider, null, h(Page), pickerOpen ? h(menu.DropdownMenu, { open: true }, h(menu.DropdownMenuTrigger, null, "t"), h(mod.ModelEffortMenu, { agentType: "claude_code", modelKey: "default", effort: null, midSession: false, onSelect() {} } as any)) : null)));
  return calls;
}
const altArrow = (key: "ArrowUp" | "ArrowDown") => new KeyboardEvent("keydown", { key, code: key, altKey: true, bubbles: true, cancelable: true });

test("Alt+ArrowDown in the open picker's list reorders the row, and the page's chord stands aside", async () => {
  const calls = await mountWithPage(true);
  const down = altArrow("ArrowDown");
  React.act(() => { row("fable").dispatchEvent(down); });
  expect(calls).toEqual([]);
  expect(writes.at(-1)).toEqual(["claude", { op: "move", key: "fable", before: "sonnet", shown: ["fable", "opus", "sonnet", "haiku"], after: "opus" }]);
  const calls2 = await mountWithPage(true);
  React.act(() => { row("fable").dispatchEvent(altArrow("ArrowUp")); });
  expect(calls2).toEqual([]);
  expect(writes.length).toBe(2);
});

test("with the picker closed the page's Alt+ArrowUp and Alt+ArrowDown work as before", async () => {
  const calls = await mountWithPage(false);
  const composer = document.getElementById("composer")!;
  const up = altArrow("ArrowUp");
  React.act(() => { composer.dispatchEvent(up); });
  expect(up.defaultPrevented).toBe(true);
  expect(calls).toEqual(["projects.focus"]);
  const down = altArrow("ArrowDown");
  React.act(() => { composer.dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  expect(calls).toEqual(["projects.focus", "agents.focus"]);
  // The picker open, but focus outside its list: the page's chord answers.
  const withPicker = await mountWithPage(true);
  React.act(() => { document.getElementById("composer")!.dispatchEvent(altArrow("ArrowDown")); });
  expect(withPicker).toEqual(["agents.focus"]);
  expect(writes.length).toBe(0);
});
