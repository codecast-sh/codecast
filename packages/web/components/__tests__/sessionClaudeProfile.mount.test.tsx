// A session under a Claude provider profile wears that profile's icon and color
// (from its machine's roster row, live) with "via <name>" on hover, and its
// model shows the display name the profile lists. A session with no profile is
// the plain agent mark and the plain model, with no roster read.
//
// Run: bun test --timeout 120000 components/__tests__/sessionClaudeProfile.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let icon: typeof import("../SessionAgentIcon");
let modelText: typeof import("../SessionModelText");

let reads = 0;
const storeState = {
  machineRoster: [] as any[],
};

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  const useInboxStore = Object.assign((selector?: (s: typeof storeState) => unknown) => { reads++; return selector ? selector(storeState) : storeState; }, {
    getState: () => storeState,
    setState() {},
    subscribe: () => () => {},
  });
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore }));
  ({ createRoot } = await import("react-dom/client"));
  icon = await import("../SessionAgentIcon");
  modelText = await import("../SessionModelText");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  if (root) { React.act(() => root!.unmount()); root = null; }
  reads = 0;
  storeState.machineRoster = [{
    device_id: "laptop",
    claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "kimi-k3", name: "Kimi K3", aliases: [] }] }] },
    claude_profile_looks: { go: { name: "OpenCode Go", icon: "kimi", color: "violet" } },
    codex_profiles: { hash: "b", collected_at: 1, can_launch: true, profiles: [{ id: "work", models: [{ id: "gpt-6-astra", name: "Astra" }] }] },
    opencode_profiles: { hash: "c", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "opencode-go/kimi-k3" }, { id: "opencode-go/glm-5", name: "GLM 5" }] }] },
    agent_profile_looks: { codex: { work: { name: "Work login", icon: "star", color: "green" } }, opencode: { go: { name: "Go plan", icon: "star", color: "orange" } } },
  }];
});

function render(node: React.ReactElement) {
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(node));
  return document.getElementById("root")!;
}

const PROFILED = { agent_type: "claude_code", claude_profile: "go", claude_profile_model: "kimi-k3", owner_device_id: "laptop" };

test("a profile session draws its profile's icon in its color", () => {
  const el = render(React.createElement(icon.SessionAgentIcon, { row: PROFILED }));
  const svg = el.querySelector("svg");
  expect(svg?.getAttribute("class")).toContain("text-sol-violet");
  // The Kimi monogram, not the Claude mark.
  expect(svg?.querySelector("path")?.getAttribute("d")).toContain("M5 4h3.2");
});

test("the look follows the roster live, and falls back to the defaults when the machine is gone", () => {
  storeState.machineRoster = [{ ...storeState.machineRoster[0], claude_profile_looks: { go: { icon: "star" } } }];
  expect(render(React.createElement(icon.SessionAgentIcon, { row: PROFILED })).querySelector("svg")?.getAttribute("class") ?? "").not.toContain("text-sol-violet");
  storeState.machineRoster = [];
  expect(render(React.createElement(icon.SessionAgentIcon, { row: PROFILED })).querySelector("svg")).not.toBeNull();
});

test("a session with no profile is the plain Claude mark and reads no roster", () => {
  const el = render(React.createElement(icon.SessionAgentIcon, { row: { agent_type: "claude_code", owner_device_id: "laptop" } }));
  expect(el.querySelector("svg path")?.getAttribute("d")).toContain("M17.3041");
  // The server's "cleared" (an owner's row with null) and a teammate's row (no field) both read as plain.
  const cleared = render(React.createElement(icon.SessionAgentIcon, { row: { agent_type: "claude_code", claude_profile: null, claude_profile_model: null, owner_device_id: "laptop" } }));
  expect(cleared.querySelector("svg path")?.getAttribute("d")).toContain("M17.3041");
  const other = render(React.createElement(icon.SessionAgentIcon, { row: { agent_type: "codex", claude_profile: "go" } }));
  expect(other.querySelector("svg path")?.getAttribute("d") ?? "").not.toContain("M5 4h3.2");
  expect(reads).toBe(0);
});

test("a profile session's model reads id and display name; a plain one reads as ever", () => {
  expect(render(React.createElement(modelText.SessionModelText, { row: PROFILED, model: "kimi-k3" })).textContent).toBe("kimi-k3 Kimi K3");
  expect(render(React.createElement(modelText.SessionModelText, { row: PROFILED, model: "kimi-k3", compact: true })).textContent).toBe("Kimi K3");
  expect(render(React.createElement(modelText.SessionModelText, { row: PROFILED, model: "unlisted" })).textContent).toBe("unlisted");
  expect(render(React.createElement(modelText.SessionModelText, { row: { agent_type: "claude_code" }, model: "claude-opus-4-8" })).textContent).toBe("opus-4-8");
  expect(reads).toBeGreaterThan(0);
});

const CODEX = { agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-6-astra", owner_device_id: "laptop" };

test("a Codex profile session draws the profile's icon in its color, from the shared looks, live", () => {
  const svg = render(React.createElement(icon.SessionAgentIcon, { row: CODEX })).querySelector("svg");
  expect(svg?.getAttribute("class")).toContain("text-sol-green");
  storeState.machineRoster = [{ ...storeState.machineRoster[0], agent_profile_looks: { codex: { work: { icon: "star", color: "violet" } } } }];
  expect(render(React.createElement(icon.SessionAgentIcon, { row: CODEX })).querySelector("svg")?.getAttribute("class")).toContain("text-sol-violet");
  storeState.machineRoster = [];
  expect(render(React.createElement(icon.SessionAgentIcon, { row: CODEX })).querySelector("svg")).not.toBeNull();
});

test("a Codex profile session's model reads id and display name; a plain Codex session reads as ever", () => {
  expect(render(React.createElement(modelText.SessionModelText, { row: CODEX, model: "gpt-6-astra" })).textContent).toBe("gpt-6-astra Astra");
  expect(render(React.createElement(modelText.SessionModelText, { row: CODEX, model: "gpt-6-astra", compact: true })).textContent).toBe("Astra");
  reads = 0;
  const plain = render(React.createElement(modelText.SessionModelText, { row: { agent_type: "codex" }, model: "gpt-6-astra" })).textContent;
  expect(plain).not.toContain("Astra");
  expect(reads).toBe(0);
});

test("a Claude profile on a Codex row, or a Codex profile on a Claude row, dresses nothing", () => {
  reads = 0;
  const other = render(React.createElement(icon.SessionAgentIcon, { row: { agent_type: "codex", claude_profile: "go" } }));
  expect(other.querySelector("svg path")?.getAttribute("d") ?? "").not.toContain("M5 4h3.2");
  render(React.createElement(icon.SessionAgentIcon, { row: { agent_type: "claude_code", codex_profile: "work" } }));
  expect(reads).toBe(0);
});

const OPENCODE = { agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "opencode-go/glm-5", owner_device_id: "laptop" };

test("an OpenCode profile session draws the profile's icon in its own color, live", () => {
  const svg = render(React.createElement(icon.SessionAgentIcon, { row: OPENCODE })).querySelector("svg");
  expect(svg?.getAttribute("class")).toContain("text-sol-orange");
  storeState.machineRoster = [{ ...storeState.machineRoster[0], agent_profile_looks: { opencode: { go: { icon: "star", color: "violet" } } } }];
  expect(render(React.createElement(icon.SessionAgentIcon, { row: OPENCODE })).querySelector("svg")?.getAttribute("class")).toContain("text-sol-violet");
});

test("an OpenCode profile session's model reads its display name when the profile lists one, the id alone when not", () => {
  expect(render(React.createElement(modelText.SessionModelText, { row: OPENCODE, model: "opencode-go/glm-5", compact: true })).textContent).toBe("GLM 5");
  expect(render(React.createElement(modelText.SessionModelText, { row: OPENCODE, model: "opencode-go/kimi-k3", compact: true })).textContent).not.toContain("GLM");
  reads = 0;
  render(React.createElement(modelText.SessionModelText, { row: { agent_type: "opencode" }, model: "opencode-go/glm-5" }));
  expect(reads).toBe(0);
});

test("a Codex profile on an OpenCode row dresses nothing", () => {
  reads = 0;
  render(React.createElement(icon.SessionAgentIcon, { row: { agent_type: "opencode", codex_profile: "work" } }));
  expect(reads).toBe(0);
});
