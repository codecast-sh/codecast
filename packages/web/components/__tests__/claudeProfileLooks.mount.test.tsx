// Settings > Devices: one row per Claude provider profile the machine reports,
// each with its name, icon and color editable in place. A pick or a blur sends
// the change; the id stands in until a name is set.
//
// Run: bun test --timeout 120000 components/__tests__/claudeProfileLooks.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../settings/ClaudeProfileLooks");

const changes: Array<[string, string, unknown]> = [];
const storeState = { setClaudeProfileLook: (d: string, p: string, c: unknown) => { changes.push([d, p, c]); } };

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  const useInboxStore = Object.assign((selector?: (s: typeof storeState) => unknown) => (selector ? selector(storeState) : storeState), {
    getState: () => storeState, setState() {}, subscribe: () => () => {},
  });
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore }));
  ({ createRoot } = await import("react-dom/client"));
  mod = await import("../settings/ClaudeProfileLooks");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  changes.length = 0;
  if (root) { React.act(() => root!.unmount()); root = null; }
});

const device = {
  device_id: "laptop",
  claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [] }, { id: "work", models: [] }] },
  claude_profile_looks: { "claude-go": { name: "OpenCode Go", icon: "opencode" as const, color: "orange" as const } },
};

function render(d: object = device) {
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(mod.ClaudeProfileLooks, { d: d as any })));
}

test("a machine with no profiles draws nothing", () => {
  render({ device_id: "laptop" });
  expect(document.getElementById("root")!.textContent).toBe("");
});

test("one row per profile: the stored name, or the id as the placeholder", () => {
  render();
  const [go, work] = [...document.querySelectorAll<HTMLInputElement>("input")];
  expect(go.value).toBe("OpenCode Go");
  expect(work.value).toBe("");
  expect(work.placeholder).toBe("work");
  expect(document.querySelectorAll('[role=radiogroup][aria-label^="Icon"]').length).toBe(2);
  expect(document.querySelector('[aria-label="Icon of claude-go"] [aria-checked=true]')?.getAttribute("aria-label")).toBe("OpenCode");
  expect(document.querySelector('[aria-label="Color of claude-go"] [aria-checked=true]')?.getAttribute("aria-label")).toBe("orange");
});

test("picking an icon or color sends it, and picking the chosen one clears it", () => {
  render();
  const click = (sel: string) => React.act(() => { document.querySelector<HTMLElement>(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  click('[aria-label="Icon of work"] [aria-label="Cloud"]');
  click('[aria-label="Color of work"] [aria-label="violet"]');
  click('[aria-label="Color of claude-go"] [aria-label="orange"]');
  expect(changes).toEqual([
    ["laptop", "work", { icon: "cloud" }],
    ["laptop", "work", { color: "violet" }],
    ["laptop", "claude-go", { color: "" }],
  ]);
});

test("a typed name is sent when the field loses focus", () => {
  render();
  const input = document.querySelectorAll<HTMLInputElement>("input")[1];
  const setValue = Object.getOwnPropertyDescriptor((globalThis as any).HTMLInputElement.prototype, "value")!.set!;
  React.act(() => { setValue.call(input, "  Work   account "); input.dispatchEvent(new Event("input", { bubbles: true })); });
  React.act(() => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  expect(changes).toEqual([["laptop", "work", { name: "Work account" }]]);
});
