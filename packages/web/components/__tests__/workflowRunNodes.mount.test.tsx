import { afterAll, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A run's nodes render as session rows: a node with an attached session is
// the task page's session row and links to that conversation whatever its
// status; a node with only a daemon handle links by that handle; a node with
// neither is a plain step. Run: bun test components/__tests__/workflowRunNodes.mount.test.tsx

mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={String(href)} {...props}>{children}</a>,
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/tasks/ct-1" });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  // Prism reads Element.prototype as it loads, wherever a document exists.
  Element: dom.window.Element,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { TooltipProvider } = await import("../ui/tooltip");
const { WorkflowRunNodes } = await import("../WorkflowRunNodes");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const CONV_ID = "kc1abcdefabcdefabcdefabcdefabcde";
const now = Date.now();

const run = {
  _id: "kw1abcdefabcdefabcdefabcdefabcde",
  status: "running",
  current_node_id: "web-client",
  node_statuses: [
    {
      node_id: "protocol-package", status: "completed", outcome: "success",
      started_at: now - 600_000, completed_at: now - 300_000,
      session: { _id: CONV_ID, session_id: "sess-protocol", title: "Define the wire protocol", message_count: 42, is_active: false, updated_at: now - 300_000, agent_type: "claude_code" },
    },
    { node_id: "integrate-deploy", status: "failed", session_id: "sess-deploy", started_at: now - 200_000, completed_at: now - 100_000 },
    { node_id: "web-client", status: "running", activity: "Editing packages/web/app/page.tsx" },
    { node_id: "independent-verify", status: "pending" },
  ],
};

const workflow = {
  _id: "kf1abcdefabcdefabcdefabcdefabcde",
  name: "desiredb-build",
  nodes: [
    { id: "start", label: "start", type: "start" },
    { id: "protocol-package", label: "protocol-package", type: "agent" },
    { id: "integrate-deploy", label: "integrate-deploy", type: "agent" },
    { id: "web-client", label: "web-client", type: "agent" },
    { id: "independent-verify", label: "independent-verify", type: "command" },
    { id: "exit", label: "exit", type: "exit" },
  ],
};

async function mount(props: { run: any; workflow?: any; reachedOnly?: boolean }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <MemoryRouter>
      <TooltipProvider><WorkflowRunNodes {...props} /></TooltipProvider>
    </MemoryRouter>,
  ));
  return { container, unmount: () => act(() => root.unmount()) };
}

describe("WorkflowRunNodes", () => {
  test("a completed node with a session is a session row that links to its conversation", async () => {
    const { container, unmount } = await mount({ run, workflow });
    try {
      const row = container.querySelector(`[data-session-id="${CONV_ID}"]`)!;
      expect(row).not.toBeNull();
      expect(row.querySelector(`a[href="/conversation/${CONV_ID}"]`)).not.toBeNull();
      // The session's own title leads; the node label rides as a chip.
      expect(row.textContent).toContain("Define the wire protocol");
      expect(row.textContent).toContain("protocol-package");
      expect(row.textContent).toContain("42 msgs");
      expect(row.querySelector('[data-step-status="completed"]')).not.toBeNull();
    } finally {
      unmount();
    }
  });

  test("a node with only a daemon handle still opens by that handle", async () => {
    const { container, unmount } = await mount({ run, workflow });
    try {
      const row = container.querySelector('[data-step="integrate-deploy"]')!;
      expect(row.querySelector('a[href="/conversation/sess-deploy"]')).not.toBeNull();
      expect(row.querySelector('[data-step-status="failed"]')).not.toBeNull();
    } finally {
      unmount();
    }
  });

  test("the current node shows what it is doing; a pending node is a plain step", async () => {
    const { container, unmount } = await mount({ run, workflow });
    try {
      const current = container.querySelector('[data-step="web-client"]')!;
      expect(current.textContent).toContain("Editing packages/web/app/page.tsx");
      expect(current.querySelector('[data-step-status="running"]')).not.toBeNull();
      const pending = container.querySelector('[data-step="independent-verify"]')!;
      expect(pending.querySelector("a")).toBeNull();
      // start and exit never render.
      expect(container.querySelector('[data-step="start"]')).toBeNull();
      expect(container.querySelector('[data-step="exit"]')).toBeNull();
    } finally {
      unmount();
    }
  });

  // Patch 63: a Merge waiting in its repository's lease line says where it stands, read from the run row.
  test("the running station says the run's place in the lease line, and only that station", async () => {
    const since = new Date(now);
    since.setHours(13, 24, 0, 0);
    const { container, unmount } = await mount({ run: { ...run, lease_place: { holds: false, position: 6, since: since.getTime() } }, workflow });
    try {
      expect(container.querySelector('[data-step="web-client"] [data-step-lease]')?.textContent).toBe("6th in line since 13:24");
      expect(container.querySelectorAll("[data-step-lease]")).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  test("a dynamic run groups its agents under the phases it declared", async () => {
    const dynamic = {
      _id: "kw2abcdefabcdefabcdefabcdefabcde",
      status: "completed",
      run_kind: "workflow",
      phases: [{ title: "Review" }, { title: "Verify" }],
      node_statuses: [
        { node_id: "a1", status: "completed", label: "review:bugs", phase: "Review", tokens: 12_400, result_preview: "3 findings" },
        { node_id: "a2", status: "completed", label: "verify:bugs", phase: "Verify", tokens: 800 },
      ],
    };
    const { container, unmount } = await mount({ run: dynamic });
    try {
      const text = container.textContent ?? "";
      expect(text.indexOf("Review")).toBeGreaterThanOrEqual(0);
      expect(text.indexOf("Review")).toBeLessThan(text.indexOf("Verify"));
      expect(text).toContain("3 findings");
      expect(text).toContain("12k tok");
    } finally {
      unmount();
    }
  });

  test("pl-1077 polish 6: an ended run lists no step it never reached; a long command log reads as how it ended; carried is not a pass", async () => {
    const log = ["7 paths changed since origin/main", "narrowed: packages/web runs 396 of 983", "… 3225 characters cut …", "red in 921s; logs in /tmp/ci-local-lBtKnP", "Still red after the session's turn on it: the pull request opens, and CI judges it against main."].join("\n");
    const ended = {
      _id: "kw3abcdefabcdefabcdefabcdefabcde",
      status: "failed",
      current_node_id: "exit",
      node_statuses: [
        { node_id: "independent-verify", status: "completed", outcome: "carried", started_at: now - 60_000, completed_at: now - 1_000, result_preview: log },
      ],
    };
    const { container, unmount } = await mount({ run: ended, workflow });
    try {
      // Stations the run never reached are not listed at all, folded or not.
      expect(container.querySelector('[data-step="web-client"]')).toBeNull();
      expect(container.textContent).not.toContain("Not run");
      const row = container.querySelector('[data-step="independent-verify"]')!;
      const line = row.querySelector("p")!.textContent!;
      expect(line).toContain("Still red after the session's turn");
      expect(line).not.toContain("/tmp/ci-local");
      expect(line).not.toContain("characters cut");
      expect(row.querySelector("[data-step-full-output] pre")?.textContent).toBe(log);
      // Ended red and the run carried on: never the green check.
      expect(row.querySelector('[aria-label="red, carried on"]')).not.toBeNull();
      expect(row.querySelector('[aria-label="completed"]')).toBeNull();
    } finally {
      unmount();
    }
  });

  test("ct-103008: a landing station that failed before a person merged the change outside the run reads as that merge; a red check stays red", async () => {
    const flow = { ...workflow, nodes: [workflow.nodes[0], { id: "ci", label: "CI", type: "command" }, { id: "merge", label: "Merge", type: "command" }, workflow.nodes[5]] };
    const merged = {
      _id: "kw4abcdefabcdefabcdefabcdefabcde",
      status: "completed",
      current_node_id: "exit",
      merge: { sha: "fec4c95767", outside: true, by: "ashot", at: now - 50_000 },
      node_statuses: [
        { node_id: "ci", status: "failed", outcome: "failure", started_at: now - 70_000, completed_at: now - 69_000, result_preview: "test (ubuntu) failed" },
        { node_id: "merge", status: "failed", outcome: "failure", started_at: now - 60_000, completed_at: now - 59_000, result_preview: "merge is off for this flow; a person turns it on with cast role line --merge on" },
      ],
    };
    const { container, unmount } = await mount({ run: merged, workflow: flow });
    try {
      const row = container.querySelector('[data-step="merge"]')!;
      expect(row.querySelector('[data-step-status="outside"]')).not.toBeNull();
      expect(row.querySelector('[aria-label="merged outside the run"]')).not.toBeNull();
      expect(row.querySelector('[aria-label="failed"]')).toBeNull();
      expect(row.textContent).toContain("Merged outside the run at fec4c95 by ashot");
      expect(row.textContent).not.toContain("turns it on");
      const ci = container.querySelector('[data-step="ci"]')!;
      expect(ci.querySelector('[data-step-status="outside"]')).toBeNull();
      expect(ci.querySelector('[aria-label="failed"]')).not.toBeNull();
    } finally {
      unmount();
    }
  });

  test("a live run looks ahead to work alone, takes no time for an instant, and names a plain id in words", async () => {
    const graph = { nodes: [{ id: "review", label: "review", type: "agent" }, { id: "joined", label: "Both done", type: "parallel_fanin" }, { id: "tally", label: "Tally", type: "command", fold: true }, { id: "merge", label: "Merge", type: "command" }] };
    const live = { _id: "r", status: "running", current_node_id: "review", node_statuses: [{ node_id: "sent", label: "Sent", status: "completed", started_at: now - 5000, completed_at: now - 4900 }, { node_id: "review", label: "review", status: "running", started_at: now - 4000 }] };
    const ahead = await mount({ run: live, workflow: graph });
    const steps = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>("[data-step]")].map((s) => s.dataset.step);
    expect(steps(ahead.container)).toEqual(["sent", "review", "merge"]);
    expect(ahead.container.textContent).toContain("Review");
    expect(ahead.container.textContent).not.toContain("0s");
    await ahead.unmount();
    // Under a track that shows what is ahead, only what ran.
    const ran = await mount({ run: live, workflow: graph, reachedOnly: true });
    expect(steps(ran.container)).toEqual(["sent", "review"]);
    await ran.unmount();
  });
});
