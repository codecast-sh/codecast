// A run row's lease_place moves without its updated_at (repoLeases.setRunPlace writes only the place), so the run page,
// the flow strip and the phone's run screen see a new place only if the reader's signature carries it. This drives the
// real useWorkflowRun over the real store: sync a run, sync it again with only lease_place changed, read the hook.
// Run: bun test --timeout 60000 hooks/__tests__/useWorkflowRunLeasePlace.mount.test.tsx
import { afterAll, beforeAll, expect, mock, test } from "bun:test";

// No server here: the feeder's subscription stays unanswered, and the rows come in through syncTable.
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convex, useQueries: () => ({}), useQuery: () => undefined, useMutation: () => async () => null }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useWorkflowRun: typeof import("../useSyncWorkflows").useWorkflowRun;
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let flushSyncPublishes: typeof import("../../store/syncTransaction").flushSyncPublishes;
let restore: () => void;
let closeDom: () => void;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const { replaceGlobals } = await import("../../test-helpers/globals");
  const { closeDomWindow } = await import("../../test-helpers/domGlobals");
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/workflows/runs/r" });
  restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  closeDom = () => closeDomWindow(dom);
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ useWorkflowRun } = await import("../useSyncWorkflows"));
  ({ useInboxStore } = await import("../../store/inboxStore"));
  ({ flushSyncPublishes } = await import("../../store/syncTransaction"));
});

afterAll(() => { closeDom(); restore(); });

const RUN_ID = "kw1leaseplaceleaseplaceleaseplac";
const row = {
  _id: RUN_ID,
  status: "running",
  current_node_id: "land__merge",
  created_at: 1,
  updated_at: 5,
  node_statuses: [{ node_id: "land__merge", status: "running", started_at: 2 }],
};

test("a write that moves only lease_place reaches useWorkflowRun", async () => {
  const seen: unknown[] = [];
  function Probe() {
    const run = useWorkflowRun(RUN_ID);
    seen.push(run?.lease_place ?? null);
    return null;
  }
  // syncTable holds its subscriber visit for one publish window (store/syncTransaction.ts); flush it inside act.
  const sync = (lease_place?: object) => act(() => {
    useInboxStore.getState().syncTable("workflowRuns", [lease_place ? { ...row, lease_place } : row]);
    flushSyncPublishes();
  });
  await sync({ holds: false, since: 1000, position: 6 });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(() => root.render(React.createElement(Probe)));
  expect(seen.at(-1)).toEqual({ holds: false, since: 1000, position: 6 });
  // Someone ahead leaves: only the position moves.
  await sync({ holds: false, since: 1000, position: 5 });
  expect(seen.at(-1)).toEqual({ holds: false, since: 1000, position: 5 });
  // The run takes the lease: same updated_at, nodes and status; only the place moved.
  await sync({ holds: true, since: 2000 });
  expect(seen.at(-1)).toEqual({ holds: true, since: 2000 });
  // It leaves the line: the place is gone, and the hook says so.
  await sync();
  expect(seen.at(-1)).toBeNull();
  // And a place coming back after none.
  await sync({ holds: false, since: 3000, position: 2 });
  expect(seen.at(-1)).toEqual({ holds: false, since: 3000, position: 2 });
  await act(() => root.unmount());
});
