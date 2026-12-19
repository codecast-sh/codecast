// The new-session model menu for Claude Code on a machine with provider
// profiles: Default and each profile (by its name, id beside it when named),
// then the chosen profile's own models by id with the display name beside it.
// A session with no profile in reach keeps the plain Claude model list.
//
// Run: bun test --timeout 120000 components/__tests__/claudeProfilePicker.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../ModelEffortPicker");
let menu: typeof import("../ui/dropdown-menu");
let looks: typeof import("@codecast/shared/contracts/claudeProfileLook");

const storeState = { currentUser: { _id: "u1", default_models: {} }, clientState: { ui: {} }, machineRoster: [] as any[], setDefaultModel() {} };

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLAnchorElement", "Element", "Node", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "DOMRect", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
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
  mock.module("../../hooks/useDynamicModels", () => ({ useDynamicModels: () => ({ dynamic: false, featured: [], all: [] }) }));
  mock.module("../../hooks/useLiveSessionMeta", () => ({ useLiveSessionMeta: () => undefined, liveSessionMetaOf: () => undefined }));
  mock.module("../../hooks/useSyncAgentDefinitions", () => ({ useAgentDefinitions: () => [] }));
  mock.module("sonner", () => ({ toast: { success() {}, error() {} } }));
  const realShortcutsHelp = await import("../KeyboardShortcutsHelp");
  mock.module("../KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, KeyCap: ({ children }: any) => h("kbd", null, children) }));
  ({ createRoot } = await import("react-dom/client"));
  mod = await import("../ModelEffortPicker");
  menu = await import("../ui/dropdown-menu");
  looks = await import("@codecast/shared/contracts/claudeProfileLook");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  if (root) { React.act(() => root!.unmount()); root = null; }
});

const DEVICE = {
  claude_profiles: {
    hash: "a", collected_at: 1, can_launch: true,
    profiles: [{ id: "claude-go", models: [{ id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", aliases: [] }, { id: "glm-5.4", aliases: [] }] }, { id: "work", models: [] }],
  },
  claude_profile_looks: { "claude-go": { name: "OpenCode Go", icon: "opencode" as const, color: "orange" as const } },
};

function renderMenu(scopeOver: Record<string, unknown> | null, onPick = (_: unknown) => {}) {
  const h = React.createElement;
  const profileScope = scopeOver && { profiles: looks.claudeProfilesWithLooks(DEVICE as any), profile: null, model: null, onPick, ...scopeOver };
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(h(menu.DropdownMenu, { open: true }, h(menu.DropdownMenuTrigger, null, "t"), h(mod.ModelEffortMenu, { agentType: "claude_code", modelKey: "default", effort: null, midSession: false, onSelect() {}, profileScope } as any))));
}

const text = () => document.body.textContent ?? "";
/** A row's words, without the dot that marks the chosen one. */
const words = (el: Element) => (el.textContent ?? "").replace("●", "");
const rows = () => [...document.querySelectorAll("[role=menuitem]")].map(words);
const click = (label: string | RegExp) => {
  const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((el) => (typeof label === "string" ? words(el).includes(label) : label.test(words(el))));
  expect(item).toBeDefined();
  React.act(() => { item!.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });
};

test("lists Default and each profile by name, with the id beside a named one, above the Claude models", () => {
  renderMenu({});
  const items = rows();
  expect(items.slice(0, 3)).toEqual(["Default", "OpenCode Goclaude-go", "work"]);
  expect(text()).toContain("Profile");
  // Default account chosen: the Claude catalog follows.
  expect(items.some((i) => i.startsWith("Opus"))).toBe(true);
});

test("a chosen profile swaps the Claude models for its own, by id with the display name beside it", () => {
  renderMenu({ profile: "claude-go", model: "glm-5.4" });
  const items = rows();
  expect(items).toEqual(["Default", "OpenCode Goclaude-go", "work", "Default", "kimi-k3.1-proKimi K3.1 Pro", "glm-5.4"]);
  expect(items.some((i) => i.startsWith("Opus"))).toBe(false);
});

test("a pick reports the profile, then the model id, and Default leaves the profile", () => {
  const picks: unknown[] = [];
  renderMenu({}, (p) => picks.push(p));
  click("claude-go");
  expect(picks).toEqual([{ profile: "claude-go", model: null }]);
  renderMenu({ profile: "claude-go", model: null }, (p) => picks.push(p));
  click("kimi-k3.1-pro");
  expect(picks.at(-1)).toEqual({ profile: "claude-go", model: "kimi-k3.1-pro" });
  click(/^Default$/);
  expect(picks.at(-1)).toEqual({ profile: null, model: null });
});

test("with no profile in reach the menu is the plain Claude list", () => {
  renderMenu(null);
  expect(text()).not.toContain("Profile");
  expect(text()).toContain("Opus");
});

test("a read-only scope names the profile's model that runs and takes no pick", () => {
  const picks: unknown[] = [];
  renderMenu({ profile: "claude-go", model: "kimi-k3.1-pro", locked: true, readOnly: true }, (p) => picks.push(p));
  expect(rows()).toEqual(["kimi-k3.1-proKimi K3.1 Pro"]);
  expect(text()).not.toContain("Profile");
  const item = document.querySelector<HTMLElement>("[role=menuitem]")!;
  expect(item.getAttribute("aria-disabled") ?? item.getAttribute("data-disabled")).not.toBeNull();
  React.act(() => { item.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });
  expect(picks).toEqual([]);
  // The default model of the profile reads as Default.
  renderMenu({ profile: "claude-go", model: null, locked: true, readOnly: true });
  expect(rows()).toEqual(["Default"]);
});
