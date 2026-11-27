import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-102653: the flow strip on a session's page ("fee-yes-lineups finished 9/9")
// stays after its run has finished, and nothing on it, in settings or in a
// mode, puts it away. A finished (or stopped) run's strip carries a dismiss
// control; one press hides it, and it stays hidden when the page is drawn
// again. A run still alive keeps its strip with no such control.
// Run: bun test components/__tests__/flowContextDismiss.mount.test.tsx

mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={String(href)} {...props}>{children}</a>,
}));
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({ ...realNav, useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {} }) }));

const { useInboxStore } = await import("../../store/inboxStore");

const realWorkflows = { ...(await import("../../hooks/useSyncWorkflows")) };
mock.module("../../hooks/useSyncWorkflows", () => ({
  ...realWorkflows,
  useSessionRun: (_conv: string | null | undefined, ownRunId?: string | null) => useInboxStore((s: any) => (ownRunId ? s.workflowRuns[ownRunId] ?? null : null)),
  useWorkflowRun: (id: string | null | undefined) => useInboxStore((s: any) => (id ? s.workflowRuns[id] ?? null : undefined)),
  useRunGraph: () => null,
}));
const realRuns = { ...(await import("../../hooks/useSyncRuns")) };
mock.module("../../hooks/useSyncRuns", () => ({ ...realRuns, useTaskRuns: () => [] }));
afterAll(() => {
  mock.module("../../hooks/useSyncWorkflows", () => realWorkflows);
  mock.module("../../hooks/useSyncRuns", () => realRuns);
});

const { SessionFlowContext } = await import("../FlowContext");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/conversation/x" });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const RUN_ID = "kw1abcdefabcdefabcdefabcdefabcde";
const CONV_ID = "jx7abcdefabcdefabcdefabcdefabcde";

const runWith = (status: string) => ({
  _id: RUN_ID,
  workflow_name: "fee-yes-lineups",
  status,
  current_node_id: status === "running" ? "contact_9" : undefined,
  node_statuses: Array.from({ length: 9 }, (_, i) => ({
    node_id: `contact_${i + 1}`,
    label: `Contact ${i + 1}`,
    status: status === "running" && i === 8 ? "running" : "completed",
    started_at: 1_000 * i,
    completed_at: 1_000 * i + 5_000,
    session: { _id: `jx7worker${i}abcdefabcdefabcdefabcd` },
  })),
});

const DISMISS = /dismiss|hide|close|remove/i;
const dismissControl = (c: HTMLElement) =>
  [...c.querySelectorAll<HTMLElement>("button")].find((b) => DISMISS.test(`${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("title") ?? ""} ${b.textContent ?? ""}`) && !/ahead/.test(b.textContent ?? ""));

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<SessionFlowContext conversationId={CONV_ID} ownRunId={RUN_ID} />));
  return { container, unmount: () => act(() => root.unmount()) };
}

const seed = (status: string) => useInboxStore.setState({ workflowRuns: { [RUN_ID]: runWith(status) } } as any);

describe("session flow strip: a finished run can be put away", () => {
  beforeEach(() => seed("completed"));

  test("a finished run's strip has a dismiss control, and one press hides it for good", async () => {
    const first = await mount();
    try {
      expect(first.container.textContent).toContain("fee-yes-lineups");
      expect(first.container.textContent).toContain("finished");
      expect(first.container.textContent).toContain("9/9");
      const dismiss = dismissControl(first.container);
      expect(dismiss, "a finished run's strip offers no way to dismiss it").toBeDefined();
      await act(() => { dismiss!.click(); });
      expect(first.container.querySelector("[data-flow-context]")).toBeNull();
    } finally {
      await first.unmount();
    }
    // Drawn again (another visit to the session): still put away.
    const again = await mount();
    try {
      expect(again.container.querySelector("[data-flow-context]")).toBeNull();
    } finally {
      await again.unmount();
    }
  });

  test("a run still going keeps its strip and offers no dismiss", async () => {
    seed("running");
    const { container, unmount } = await mount();
    try {
      expect(container.querySelector("[data-flow-context]")).not.toBeNull();
      expect(dismissControl(container)).toBeUndefined();
    } finally {
      await unmount();
    }
  });
});
