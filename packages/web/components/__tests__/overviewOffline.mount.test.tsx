import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// Before the server has confirmed who is asking, no query goes out and none fails. With no overview cached the panel
// then shows what the window holds, instead of waiting for good. Run: bun test components/__tests__/overviewOffline.mount.test.tsx

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useConvexAuth: () => ({ isAuthenticated: false, isLoading: true }), useQueries: () => ({}), useMutation: () => async () => null }));

const { useInboxStore } = await import("../../store/inboxStore");
const { useSessionNarrative } = await import("../../hooks/useSessionNarrative");
const { useOverviewFirstLook } = await import("../../hooks/useOverviewFirstLook");
const { overviewView } = await import("../../lib/overviewView");
const { OverviewPanel } = await import("../overview/OverviewPanel");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const A = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
function Panel() {
  const { row, answer } = useSessionNarrative(A, true);
  const first = useOverviewFirstLook(A, !row?.narrative, "done");
  return <OverviewPanel conversationId={A} view={overviewView({ row, workState: "done", newAsks: [], waiting: 0, answer })} first={first} updating={false} who={{ nameOf: () => undefined }} onJump={() => {}} />;
}

test("offline with nothing written, the requests this window holds are shown, and nothing claims an overview is on its way", async () => {
  Object.defineProperty(globalThis.navigator, "onLine", { value: false, configurable: true });
  useInboxStore.setState({ sessions: { [A]: { _id: A, updated_at: 1, message_count: 2 } }, messages: { [A]: [{ _id: "m1", role: "user", content: "Add a mute button.", timestamp: 1 }, { _id: "m2", role: "assistant", content: "Done.", timestamp: 2 }] } } as any);
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Panel />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  expect(container.querySelector("[data-overview-body]")?.getAttribute("data-overview-body")).toBe("unknown");
  expect(container.textContent).toContain("Add a mute button.");
  expect(container.querySelector("[role=status]")).toBeNull();
  await act(async () => { root.unmount(); });
});
