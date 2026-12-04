// Joined model+effort stamps in HeaderModelControl (with the REAL formatModel,
// not mocked): Antigravity's "gemini-4-carbon-medium" displays as "Gemini 4 Carbon"
// with its effort meter, never the raw joined id; picking only effort updates the
// effort without leaving the stale effort in text or tooltip; and when the new
// joined stamp lands, the pick clears without flashing back to a raw id.
//
// Run: bun test --timeout 120000 components/__tests__/headerModelControl.joinedStamp.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../SessionControlMenu");
let formatModel: typeof import("../../lib/conversationProcessor").formatModel;

let liveMeta: Record<string, unknown> | undefined;
const convCommands: Array<[string, string, unknown]> = [];

const storeState = {
  sessions: { conv1: { _id: "conv1", title: "Dictation UX overhaul", agent_type: "antigravity", project_path: "/p", git_root: "/p" } } as Record<string, any>,
  conversations: {} as Record<string, any>,
  currentUser: { _id: "u1", default_models: {} },
  clientState: { ui: {} } as Record<string, any>,
  machineRoster: [],
  getConvexId: (id: string) => id,
  resolveLiveSessionId: (id: string) => id,
  requestNavigate() {},
  syncTable() {},
  setConversationModel() {},
  addOptimisticMessage: () => "c1",
  sendMessage() {},
  convCommand: (id: string, name: string, args: unknown) => { convCommands.push([id, name, args]); return Promise.resolve(); },
  sessionCommands: {} as Record<string, any>,
  switchClaudeBackend: () => Promise.resolve(),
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
  mock.module("convex/react", () => ({
    useMutation: () => () => Promise.resolve(),
    useConvex: () => ({ action: () => Promise.resolve({}) }),
  }));
  mock.module("../../hooks/useDynamicModels", () => ({ useDynamicModels: () => ({ dynamic: false, featured: [], all: [] }) }));
  mock.module("../../hooks/useLiveSessionMeta", () => ({ useLiveSessionMeta: () => liveMeta, liveSessionMetaOf: () => liveMeta }));
  mock.module("../../hooks/useSyncAgentDefinitions", () => ({ useAgentDefinitions: () => [] }));
  mock.module("sonner", () => ({ toast: { success() {}, error() {} } }));
  const realShortcutsHelp = await import("../KeyboardShortcutsHelp");
  mock.module("../KeyboardShortcutsHelp", () => ({ ...realShortcutsHelp, ShortcutTooltip: ({ children }: { children: React.ReactNode }) => h(React.Fragment, null, children), KeyCap: ({ children }: any) => h("kbd", null, children) }));

  ({ createRoot } = await import("react-dom/client"));
  ({ formatModel } = await import("../../lib/conversationProcessor"));
  mod = await import("../SessionControlMenu");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  convCommands.length = 0;
  liveMeta = undefined;
  if (root) { React.act(() => root!.unmount()); root = null; }
});

function renderControl(props: Record<string, unknown>) {
  const h = React.createElement;
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(h(mod.HeaderModelControl, props as any)));
}

test("header, composer, and passive readout render Gemini 4 Carbon (never the raw joined stamp)", () => {
  liveMeta = { agentType: "antigravity", model: "gemini-4-carbon-medium", effort: undefined, sessionId: "s1" };

  renderControl({ conversationId: "conv1", agentType: "antigravity", model: "gemini-4-carbon-medium", messageCount: 4, canEdit: true, variant: "header" });
  const headerBtn = document.querySelector<HTMLButtonElement>("[data-session-control-trigger]")!;
  expect(headerBtn.textContent).toContain("Gemini 4 Carbon");
  expect(headerBtn.textContent).not.toContain("gemini-4-carbon-medium");
  expect(headerBtn.title).toContain("medium effort");

  renderControl({ conversationId: "conv1", agentType: "antigravity", model: "gemini-4-carbon-medium", messageCount: 4, canEdit: true, variant: "composer" });
  const composerBtn = document.querySelector<HTMLButtonElement>('[data-session-control-trigger="composer"]')!;
  expect(composerBtn.textContent).toContain("Gemini 4 Carbon");
  expect(composerBtn.textContent).not.toContain("gemini-4-carbon-medium");

  renderControl({ conversationId: "conv1", agentType: "antigravity", model: "gemini-4-carbon-medium", messageCount: 4, canEdit: false, variant: "header" });
  const rootEl = document.getElementById("root")!;
  expect(rootEl.textContent).toContain("Gemini 4 Carbon");
  expect(rootEl.textContent).not.toContain("gemini-4-carbon-medium");
});

test("after picking effort high on gemini-4-carbon-medium, neither text nor tooltip names medium, and landing gemini-4-carbon-high keeps Gemini 4 Carbon", () => {
  liveMeta = { agentType: "antigravity", model: "gemini-4-carbon-medium", effort: undefined, sessionId: "s1" };
  renderControl({ conversationId: "conv1", agentType: "antigravity", model: "gemini-4-carbon-medium", messageCount: 4, canEdit: true, open: true });

  const highBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().toLowerCase() === "high");
  expect(highBtn).toBeDefined();
  React.act(() => { highBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });

  const headerBtn = document.querySelector<HTMLButtonElement>("[data-session-control-trigger]")!;
  expect(headerBtn.textContent).toContain("Gemini 4 Carbon");
  expect(headerBtn.textContent).not.toContain("medium");
  expect(headerBtn.title).not.toContain("medium");
  expect(headerBtn.title).toContain("high effort");

  // When the restarted agent writes the new joined stamp, the control stays clean with no flash.
  liveMeta = { agentType: "antigravity", model: "gemini-4-carbon-high", effort: "high", sessionId: "s1" };
  renderControl({ conversationId: "conv1", agentType: "antigravity", model: "gemini-4-carbon-high", effort: "high", messageCount: 5, canEdit: true, open: false });
  const settledBtn = document.querySelector<HTMLButtonElement>("[data-session-control-trigger]")!;
  expect(settledBtn.textContent).toContain("Gemini 4 Carbon");
  expect(settledBtn.textContent).not.toContain("gemini-4-carbon-high");
  expect(settledBtn.title).toContain("high effort");
});

test("formatModel preserves Claude, dynamic provider/model, and unknown ids unchanged", () => {
  expect(formatModel("claude-opus-4-8")).toBe("opus-4-8");
  expect(formatModel("claude-menu:Opus 5")).toBe("Opus 5");
  expect(formatModel("openrouter/anthropic/claude-sonnet-5", "opencode")).toBe("openrouter/anthropic/claude-sonnet-5");
  expect(formatModel("mystery-custom-id", "antigravity")).toBe("mystery-custom-id");
});
