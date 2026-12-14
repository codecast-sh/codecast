// A task's hover card names the priority it serves (lib/taskPriorityLink),
// whose it is and its rank, mounted in jsdom over a convex transport that
// answers by name (test-helpers/missingBackend.tsx), with the priorities in
// the store as the sync host's feeder leaves them.
// Run: cd packages/web && bun test --isolate components/tasks/TaskPriority.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/conversation/x");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { EntityIdPill } = await import("../EntityIdPill");
const { task } = await import("../../test-helpers/prioritiesList");

const NOW = Date.now();
const TASKS: Record<string, unknown> = {
  "ct-71": { _id: fixtureId("ct71"), short_id: "ct-71", title: "Pause and rollback", status: "in_progress", priority: "high", workspace: `team:${TEAM_ID}` },
  "ct-72": { _id: fixtureId("ct72"), short_id: "ct-72", title: "Retry the webhook", status: "open", priority: "medium", workspace: `team:${TEAM_ID}` },
};
const priority = (key: string, title: string, taskId: string, over: Record<string, unknown>) => ({
  _id: fixtureId(key), short_id: key, title, summary: "", status: "active", person_pos: null, ai_rank: null, rank_source: null,
  status_set_by: "pass", serves: null, steps: [], items: [task(taskId, taskId, "open", "high")], counts: { critical_done: 1, critical_total: 3 },
  workspace: `team:${TEAM_ID}`, owner_image: null,
  first_seen_at: NOW, last_active_at: NOW, done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false,
  ...over,
});
useInboxStore.getState().syncTable("priorities", [
  priority("pri-9", "Deploys as one system", "ct-71", { rank: 2, ai_rank: 2, rank_source: "ai", user_id: VIEWER_ID, owner: "Dana Viewer", mine: true }),
  priority("pri-10", "Webhooks never drop", "ct-72", { rank: 8, user_id: fixtureId("mate"), owner: "Sam Teammate", mine: false }),
] as any);

/** Hovers the task's pill and returns its card's priority line. */
async function priorityLine(shortId: string) {
  answers["tasks:webGet"] = TASKS[shortId];
  const page = await mountSurface(<MemoryRouter initialEntries={["/conversation/x"]}><p>See <EntityIdPill shortId={shortId} /></p></MemoryRouter>);
  await page.waitFor(() => !!page.container.querySelector(`[data-copy-ref="${shortId}"]`));
  const trigger = page.container.querySelector(`[data-copy-ref="${shortId}"]`)!;
  await act(async () => {
    trigger.dispatchEvent(new (window as any).MouseEvent("mouseover", { bubbles: true }));
    trigger.dispatchEvent(new (window as any).MouseEvent("mouseenter", { bubbles: false }));
    trigger.dispatchEvent(new (window as any).MouseEvent("mousemove", { bubbles: true, movementX: 3 }));
  });
  await page.waitFor(() => !!document.querySelector("[data-task-priority]"), 2000);
  return { page, line: document.querySelector("[data-task-priority]") as HTMLElement };
}

test("hovering a task names the priority it serves: yours, with its rank", async () => {
  const { page, line } = await priorityLine("ct-71");
  try {
    expect(line.getAttribute("data-task-priority")).toBe("pri-9");
    expect(line.textContent).toContain("Deploys as one system");
    expect(line.querySelector("[data-owner-face]")?.getAttribute("aria-label")).toBe("You");
    // The rank the list shows: the viewer's ranks are read live from their places (usePriorities), and it is their only one.
    expect(line.querySelector("[data-rank-mark]")?.textContent).toBe("1");
  } finally {
    await page.unmount();
  }
});

test("a teammate's priority carries their face, so their rank never reads as yours", async () => {
  const { page, line } = await priorityLine("ct-72");
  try {
    expect(line.getAttribute("data-task-priority")).toBe("pri-10");
    expect(line.querySelector("[data-owner-face]")?.getAttribute("aria-label")).toBe("Sam Teammate");
    // Their order, numbered over the priorities of theirs the viewer can read (PriorityRow.rank): one here.
    expect(line.querySelector("[data-rank-mark]")?.textContent).toBe("1");
  } finally {
    await page.unmount();
  }
});
