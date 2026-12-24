import assert from "node:assert/strict";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "getComputedStyle", "Event", "CustomEvent", "KeyboardEvent", "FocusEvent", "DocumentFragment", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useAction: () => () => {} }));
mock.module("next/link", () => ({ default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
mock.module("../../repo/RepoWindowControl", () => ({ RepoWindowControl: () => null }));
mock.module("../../comments/CommentAvatar", () => ({ CommentAvatar: () => null }));
// The production band's hooks boot the store (localStorage, IndexedDB), which this DOM-less process has none of.
mock.module("../../../hooks/usePrDeploy", () => ({ usePrDeploy: () => ({}) }));
// The run review reads the store too: this header renders with no run.
mock.module("../../../hooks/useSyncWorkflows", () => ({ usePullRequestRun: () => null }));
mock.module("../../../lib/ship/changePage", () => ({ reviewOnHead: () => null, reviewEarlier: () => null }));
mock.module("../../pr/PRDeploy", () => ({ PRDeployBand: () => null, PRReachChip: () => null, PRShipsTo: () => null }));
// An open PR's shepherd sits in its Shipping strip, whose run read needs Convex: the strip here is the shepherd it is handed.
mock.module("../../pr/PRShipStrip", () => ({ PRShipStrip: ({ shepherd }: any) => <>{shepherd}</> }));
// The words come from the store's locale, which this process does not boot: English, as the keys read.
mock.module("../../../hooks/useI18n", () => ({ useT: () => (message: string, vars?: Record<string, string>) => message.replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? "") }));
// The session pill resolves titles from the live store; here it is the link
// it becomes, named by the title the header hands it.
mock.module("../../EntityIdPill", () => ({
  EntityIdPill: ({ id, fallback }: any) => <a href={`/conversation/${id}`}>{fallback}</a>,
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PRHeader } = await import("../../pr/PRHeader");
const container = document.getElementById("root")!;
const root = createRoot(container);
const changes: Array<[string | undefined, boolean, string | undefined]> = [];
const render = (enabled?: boolean, wakes?: string) => act(() => root.render(<PRHeader
  pr={{ title: "Fix test", state: "open", shepherd_conversation_id: "conv_1", shepherd_enabled: enabled, shepherd_wakes: wakes }}
  repository="codecast-sh/codecast" number={12} openComments={0}
  sessionChoices={[{ id: "conv_1", title: "Linked session" }]}
  onSetShepherd={(id, on, wakes) => changes.push([id, on, wakes])}
/>));
const trigger = () => container.querySelector<HTMLButtonElement>("[data-shepherd-wakes]")!;
const choose = async (label: string) => {
  await act(async () => { trigger().dispatchEvent(new (dom.window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((el) => el.textContent === label);
  assert.ok(item, `menu item ${label}`);
  await act(async () => { item!.dispatchEvent(new (dom.window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
};

try {
  // Not explicitly on: paused, and the state reads without opening the menu.
  await render();
  assert.equal(trigger().dataset.shepherdWakes, "paused");
  assert.equal(trigger().textContent, "Paused");
  assert.equal(container.querySelector('a[href="/conversation/conv_1"]')?.textContent, "Linked session");
  await render(true);
  assert.equal(trigger().dataset.shepherdWakes, "work");
  assert.equal(trigger().textContent, "What needs work");
  await render(true, "everything");
  assert.equal(trigger().dataset.shepherdWakes, "everything");
  assert.equal(trigger().textContent, "Everything");
  await render(false, "everything");
  assert.equal(trigger().dataset.shepherdWakes, "paused");

  // Each choice is one press and says what it chose.
  await render(true, "work");
  await choose("Everything");
  assert.deepEqual(changes, [["conv_1", true, "everything"]]);
  await choose("Paused");
  assert.deepEqual(changes.at(-1), ["conv_1", false, undefined]);
  await render(false);
  await choose("What needs work");
  assert.deepEqual(changes.at(-1), ["conv_1", true, "work"]);
  console.log("PR shepherd default, explicit toggle and session link verified");
} finally {
  await act(() => root.unmount());
  dom.window.close();
}
