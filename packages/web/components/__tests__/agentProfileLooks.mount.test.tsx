// Settings > Devices: one row per Codex profile the machine reports, each with its
// name, icon and color editable in place and saved under the agent. The id stands
// in until a name is set.
//
// Run: bun test --timeout 120000 components/__tests__/agentProfileLooks.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../settings/ClaudeProfileLooks");

const changes: Array<[string, string, string, unknown]> = [];
const storeState = { setAgentProfileLook: (d: string, a: string, p: string, c: unknown) => { changes.push([d, a, p, c]); } };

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
  codex_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "work", models: [] }, { id: "home", models: [] }] },
  agent_profile_looks: { codex: { work: { name: "Work login", icon: "cloud" as const, color: "blue" as const } } },
};

function render(d: object = device, agent = "codex") {
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(mod.AgentProfileLooks, { d: d as any, agent: agent as any })));
}

test("a machine with no profiles for the agent draws nothing", () => {
  render({ device_id: "laptop" });
  expect(document.getElementById("root")!.textContent).toBe("");
  render(device, "opencode");
  expect(document.getElementById("root")!.textContent).toBe("");
});

test("one row per profile under its agent's heading: the stored name, or the id as the placeholder", () => {
  render();
  expect(document.getElementById("root")!.textContent).toContain("Codex profiles");
  const [work, home] = [...document.querySelectorAll<HTMLInputElement>("input")];
  expect(work.value).toBe("Work login");
  expect(home.value).toBe("");
  expect(home.placeholder).toBe("home");
  expect(document.querySelector('[aria-label="Icon of work"] [aria-checked=true]')?.getAttribute("aria-label")).toBe("Cloud");
  expect(document.querySelector('[aria-label="Color of work"] [aria-checked=true]')?.getAttribute("aria-label")).toBe("blue");
});

test("a pick is sent under the agent, and picking the chosen one clears it", () => {
  render();
  const click = (sel: string) => React.act(() => { document.querySelector<HTMLElement>(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  click('[aria-label="Icon of home"] [aria-label="Server"]');
  click('[aria-label="Color of work"] [aria-label="blue"]');
  expect(changes).toEqual([
    ["laptop", "codex", "home", { icon: "server" }],
    ["laptop", "codex", "work", { color: "" }],
  ]);
});

test("a typed name is sent when the field loses focus", () => {
  render();
  const input = document.querySelectorAll<HTMLInputElement>("input")[1];
  const setValue = Object.getOwnPropertyDescriptor((globalThis as any).HTMLInputElement.prototype, "value")!.set!;
  React.act(() => { setValue.call(input, "  Home   box "); input.dispatchEvent(new Event("input", { bubbles: true })); });
  React.act(() => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  expect(changes).toEqual([["laptop", "codex", "home", { name: "Home box" }]]);
});
