// /priorities drawn as one pane of a split stage, beside the session open on
// the stage. Proves: the session the sidebar lights is lit among a priority's
// items too, read for the stage's path rather than the pane's own; a priority
// its own session runs lights its head while that session is open; the light
// moves with the open session and goes out when no session is on the stage.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityOnStage.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { act } = (await import("react")) as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { TabParamsCtx } = await import("../../lib/tabParams");
const { HISTORY, block, mount, row, sess, task } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");

const OWN = fixtureId("prises");
const ROWS = [
  row(1, "Deploys as one system", 1, [task("ct-101", "Auto-deploy from main", "open", "high")], { session_run: true, session_id: OWN }),
  row(2, "Trustworthy eval suite", 2, [
    sess("wrk2", "Working on evals", "working", 0),
    sess("nap2", "Napping on evals", "dormant", 2),
  ]),
];

/** The page as a split pane: its own route is /priorities, whatever the stage shows. */
const pane = () => (
  <TabParamsCtx.Provider value={{ tabId: "t1", pathname: "/priorities", params: {}, searchParams: new URLSearchParams(), isActive: false }}>
    <PrioritiesView rows={ROWS as any} history={HISTORY as any} layout="wide" />
  </TabParamsCtx.Provider>
);
/** The stage's focused pane shows `path`, as the sidebar reads it. */
const stage = (path: string) => act(async () => { useInboxStore.setState({ tabs: [{ id: "t1", path }] as any, activeTabId: "t1" } as any); });
const lit = (el: HTMLElement) => [...el.querySelectorAll("[data-active]")].map((n) => n.getAttribute("data-item") ?? `head:${n.closest("[data-priority]")!.getAttribute("data-priority")}`);

test("the session open on the stage is lit in the pane beside it, and the light follows it", async () => {
  await stage(`/conversation/${fixtureId("wrk2")}`);
  const page = await mount(pane());
  try {
    expect(lit(page.container)).toEqual(["jx7wrk2"]);
    await stage(`/conversation/${fixtureId("nap2")}`);
    expect(lit(page.container)).toEqual(["jx7nap2"]);
    // A priority's own session: its head is lit.
    await stage(`/conversation/${OWN}`);
    expect(lit(page.container)).toEqual(["head:pri-1"]);
    expect(block(page.container, "pri-1").querySelector("[data-priority-head]")!.hasAttribute("data-active")).toBe(true);
    // No session on the stage: nothing is lit.
    await stage("/tasks");
    expect(lit(page.container)).toEqual([]);
  } finally {
    await page.unmount();
    useInboxStore.setState({ tabs: [], activeTabId: null } as any);
  }
}, 30_000);
