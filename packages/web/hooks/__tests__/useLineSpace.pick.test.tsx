// ct-108980: picking a workspace in Flows must move the app's active workspace too, or leaving
// Flows for Inbox lands the person back in the workspace Flows was not showing.
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/flows", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
// The by-id feeders only fetch a cold linked run or problem; this test links none, so they stand down.
const realTasks = { ...(await import("../useSyncTasks")) };
mock.module("../useSyncTasks", () => ({ ...realTasks, useSyncTaskDetail: () => {} }));
const realRuns = { ...(await import("../useSyncWorkflows")) };
mock.module("../useSyncWorkflows", () => ({ ...realRuns, useSyncWorkflowRun: () => {} }));
const { useLineSpace } = await import("../useLineSpace");
const { useInboxStore } = await import("../../store/inboxStore");
const { flushSyncPublishes } = await import("../../store/syncTransaction");
const { activeWorkspaceKeyOf } = await import("../../lib/workspaceScope");

const owner = {};
afterAll(() => { useInboxStore.getState()._clearDispatch(owner); closeDomWindow(dom); });
const settle = () => { flushSyncPublishes(); return new Promise((r) => setTimeout(r, 0)); };

test("picking Union in Flows makes Union the app's active workspace, so Inbox opens there", async () => {
  useInboxStore.getState()._setDispatch(async () => null, { owner } as any);
  const s = useInboxStore.getState();
  useInboxStore.setState({
    currentUser: { ...(s.currentUser ?? {}), _id: "u1" },
    teams: [{ _id: "t1", name: "Union" }],
    clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: undefined } },
  } as any);
  expect(activeWorkspaceKeyOf(useInboxStore.getState() as any)).toBe("user:u1");

  let view: ReturnType<typeof useLineSpace> | null = null;
  const sel = { need: null, case: null, run: null, decision: null, project: null } as any;
  function Probe() { view = useLineSpace(sel); return null; }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Probe />); await settle(); });

  await act(async () => { view!.pick("team:t1" as any); await settle(); });
  expect(view!.key).toBe("team:t1");
  // The miss: Flows reads Union, but the app's active workspace is still Personal, so Inbox opens Personal.
  expect(activeWorkspaceKeyOf(useInboxStore.getState() as any)).toBe("team:t1");
  await act(async () => root.unmount());
});
