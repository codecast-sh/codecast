// A task's hover card names the priority it serves (lib/taskPriorityLink),
// mounted in jsdom over a convex transport that answers by name
// (test-helpers/missingBackend.tsx), with the priority in the store as the
// sync host's feeder leaves it.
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
answers["tasks:webGet"] = { _id: fixtureId("ct71"), short_id: "ct-71", title: "Pause and rollback", status: "in_progress", priority: "high", workspace: `team:${TEAM_ID}` };
useInboxStore.getState().syncTable("priorities", [{
  _id: fixtureId("pri9"), short_id: "pri-9", title: "Deploys as one system", summary: "", status: "active", rank: 2, person_pos: null, ai_rank: 2, rank_source: "ai",
  status_set_by: "pass", serves: null, steps: [], items: [task("ct-71", "Pause and rollback", "in_progress", "high")], counts: { critical_done: 1, critical_total: 3 },
  workspace: `team:${TEAM_ID}`, user_id: VIEWER_ID, owner: "Dana Viewer", owner_image: null, mine: true,
  first_seen_at: NOW, last_active_at: NOW, done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false,
}] as any);

test("hovering a task names the priority it serves, with its rank", async () => {
  const page = await mountSurface(<MemoryRouter initialEntries={["/conversation/x"]}><p>See <EntityIdPill shortId="ct-71" /></p></MemoryRouter>);
  try {
    await page.waitFor(() => !!page.container.querySelector('[data-copy-ref="ct-71"]'));
    const trigger = page.container.querySelector('[data-copy-ref="ct-71"]')!;
    await act(async () => {
      trigger.dispatchEvent(new (window as any).MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new (window as any).MouseEvent("mouseenter", { bubbles: false }));
      trigger.dispatchEvent(new (window as any).MouseEvent("mousemove", { bubbles: true, movementX: 3 }));
    });
    await page.waitFor(() => !!document.querySelector("[data-task-priority]"), 2000);
    const line = document.querySelector("[data-task-priority]") as HTMLElement;
    expect(line.getAttribute("data-task-priority")).toBe("pri-9");
    expect(line.textContent).toContain("Deploys as one system");
    // The rank the list shows: the viewer's ranks are read live from their places (usePriorities), and it is their only one.
    expect(line.querySelector("[data-rank-mark]")?.textContent).toBe("1");
  } finally {
    await page.unmount();
  }
});
