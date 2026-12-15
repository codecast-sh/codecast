// usePriorities and priorityInStore lay the store's task rows over a priority
// row (lib/priorityLive withLiveTasks): a task closed in the store moves its
// item's state and the row's critical count at once, closing the last
// critical task completes the priority and reopening one makes it active
// again, a session standing for a task counts that task, a field the overlay
// does not read wakes nothing, and a task row no item names leaves the row the
// same object.
// Run: cd packages/web && bun test --isolate hooks/__tests__/usePrioritiesLiveTasks.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/priorities");
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { usePriorities } = await import("../usePriorities");
const { priorityInStore } = await import("../../lib/priorityDetail");
const { NOW, row, sess, task } = await import("../../test-helpers/prioritiesList");

const ROW = row(90, "Close the loop", 1, [
  task("ct-901", "Critical one", "open", "high"),
  task("ct-902", "Polish", "open", "low"),
  sess("stand1", "Working ct-903", "working", 1, { task: "ct-903", task_status: "in_progress", task_priority: "urgent" }),
]);
const taskRow = (n: number, status: string, priority: string) =>
  ({ _id: `tk${n}`, short_id: `ct-${n}`, title: `Task ${n}`, status, priority, updated_at: NOW, closed_at: status === "done" ? NOW : null });
const putTasks = (...rows: ReturnType<typeof taskRow>[]) => act(async () => {
  useInboxStore.setState((s: any) => ({ tasks: { ...s.tasks, ...Object.fromEntries(rows.map((t) => [t._id, t])) } }));
});

let renders = 0;
let seen: any;
function Probe() {
  renders++;
  seen = usePriorities().find((r) => r.short_id === "pri-90");
  return null;
}
const stateOf = (r: any, shortId: string) => r.items.find((i: any) => i.short_id === shortId || i.task === shortId)?.state;
const fromStore = () => priorityInStore(useInboxStore.getState() as any, "pri-90")!;

test("a task closed in the store moves its item and the counts on the same paint; a working session still holds the priority open", async () => {
  useInboxStore.getState().syncTable("priorities", [ROW] as any);
  const page = await mountSurface(React.createElement(Probe));
  try {
    expect(seen.counts).toEqual({ critical_done: 0, critical_total: 2, finished: 0, in_flight: 1 });
    expect(seen.status).toBe("active");

    // The store holds the server's own read of a task: nothing new.
    await putTasks(taskRow(901, "open", "high"));
    expect(seen.counts).toEqual({ critical_done: 0, critical_total: 2, finished: 0, in_flight: 1 });

    // ct-901 closed here: its item is done and the count moves, before any server push.
    await putTasks(taskRow(901, "done", "high"));
    expect(stateOf(seen, "ct-901")).toBe("done");
    expect(seen.counts).toEqual({ critical_done: 1, critical_total: 2, finished: 1, in_flight: 1 });
    expect(seen.status).toBe("active");
    expect(fromStore().counts).toEqual({ critical_done: 1, critical_total: 2, finished: 1, in_flight: 1 });

    // The task the session stands for closes: its critical count moves, but the session itself is still working, so the priority stays open.
    await putTasks(taskRow(903, "done", "urgent"));
    expect(seen.items.find((i: any) => i.task === "ct-903").task_status).toBe("done");
    expect(seen.counts).toEqual({ critical_done: 2, critical_total: 2, finished: 1, in_flight: 1 });
    expect(seen.status).toBe("active");
    expect(fromStore().status).toBe("active");

    // A field the overlay does not read (a task row's updated_at) wakes nothing: the subscription is a digest of
    // status, priority, title and closed_at over every task row (liveTasksSig).
    const before = renders;
    await act(async () => {
      useInboxStore.setState((st: any) => ({ tasks: { ...st.tasks, tk901: { ...st.tasks.tk901, updated_at: NOW + 1 } } }));
    });
    expect(renders).toBe(before);
    // A task no item names may wake it (the digest covers every row), but the priority it hands back is the same object.
    const was = seen;
    await putTasks(taskRow(999, "done", "urgent"));
    expect(seen).toBe(was);

    // A task back in progress: the counts follow.
    await putTasks(taskRow(901, "in_progress", "high"));
    expect(stateOf(seen, "ct-901")).toBe("idle");
    expect(seen.counts).toEqual({ critical_done: 1, critical_total: 2, finished: 0, in_flight: 2 });
    expect(seen.status).toBe("active");
    expect(fromStore().status).toBe("active");

    // Raising a non-critical task to high marks it critical.
    await putTasks(taskRow(902, "open", "high"));
    expect(seen.counts).toEqual({ critical_done: 1, critical_total: 3, finished: 0, in_flight: 2 });
  } finally {
    await page.unmount();
  }
}, 60_000);
