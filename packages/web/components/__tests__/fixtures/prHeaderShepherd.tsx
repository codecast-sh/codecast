import assert from "node:assert/strict";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "getComputedStyle"]) {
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
// So does the change it carries.
mock.module("../../../hooks/useChangeOfCode", () => ({ usePullChange: () => null }));
mock.module("../../../lib/ship/changePage", () => ({ reviewOnHead: () => null, reviewEarlier: () => null }));
mock.module("../../pr/PRDeploy", () => ({ PRDeployBand: () => null, PRReachChip: () => null, PRShipsTo: () => null }));
// An open PR's shepherd sits in its Shipping strip, whose run read needs Convex: the strip here is the shepherd it is handed.
mock.module("../../pr/PRShipStrip", () => ({ PRShipStrip: ({ shepherd }: any) => <>{shepherd}</> }));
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
const changes: Array<[string | undefined, boolean]> = [];
const render = (enabled?: boolean, wakeLimits?: { owner_unlinked: true; mine: boolean } | null) => act(() => root.render(<PRHeader
  pr={{ title: "Fix test", state: "open", shepherd_conversation_id: "conv_1", shepherd_enabled: enabled }}
  repository="codecast-sh/codecast" number={12} openComments={0}
  sessionChoices={[{ id: "conv_1", title: "Linked session" }]}
  wakeLimits={wakeLimits}
  onSetShepherd={(id, on) => changes.push([id, on])}
/>));
const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;

try {
  await render();
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.equal(container.querySelector('a[href="/conversation/conv_1"]')?.textContent, "Linked session");
  await act(() => toggle().click());
  assert.deepEqual(changes, [["conv_1", true]]);
  await render(true);
  assert.equal(toggle().getAttribute("aria-checked"), "true");
  await act(() => toggle().click());
  assert.deepEqual(changes, [["conv_1", true], ["conv_1", false]]);
  await render(false);
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  const link = () => container.querySelector('a[href="/settings/accounts"]');
  const text = () => container.textContent!;
  await render(true, null);
  assert.ok(!link() && !text().includes("Only teammates wake it"));
  await render(true, { owner_unlinked: true, mine: true });
  assert.equal(link()?.textContent, "Link GitHub to let other reviewers wake it");
  await render(true, { owner_unlinked: true, mine: false });
  assert.ok(!link() && text().includes("Only teammates wake it"));
  await render(false, { owner_unlinked: true, mine: true });
  assert.ok(!link());
  console.log("PR shepherd default, explicit toggle and session link verified");
} finally {
  await act(() => root.unmount());
  dom.window.close();
}
