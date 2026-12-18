// A started task handing its line to its session (useHandoffs). Proves: the
// detection takes only a new session standing for a task the list drew and no
// longer lists; on /priorities the session's line first holds the task's slot,
// drawing the task's icon turning into its own mark, then moves to where its
// state sorts, and once the run is over it is an ordinary line.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityHandoff.mount.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { HISTORY, block, itemIds, mount, row, sess, task } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");
const { findHandoffs, HOLD_MS, HANDOFF_MS } = await import("./useHandoffs");

const DOZE = sess("doze", "Paid expert emails", "dormant", 1);
const CT_101 = task("ct-101", "Markets research", "open", "high");
const CT_102 = task("ct-102", "Study how hard sides get cracked", "open", "high");
const STARTED = sess("start", "Crack the hard side", "working", 0, { task: "ct-102", task_status: "in_progress", task_priority: "high" });
const BEFORE = [row(1, "Market feedback", 1, [DOZE, CT_101, CT_102])];
const AFTER = [row(1, "Market feedback", 1, [STARTED, DOZE, CT_101])];

const line = (i: any) => ({ ...i, href: "#" });

test("a new session standing for a task the list drew, and only that, is a handoff", () => {
  const prev = { open: [DOZE, CT_101, CT_102].map(line), low: [] };
  expect(findHandoffs(prev, { open: [STARTED, DOZE, CT_101].map(line), low: [] })).toEqual([{ session: STARTED.id, from: line(CT_102), slot: 2 }]);
  // The task still listed beside it: no handoff.
  expect(findHandoffs(prev, { open: [STARTED, DOZE, CT_101, CT_102].map(line), low: [] })).toEqual([]);
  // A session already listed that takes the task on: no new line, no handoff.
  expect(findHandoffs({ open: [STARTED, DOZE, CT_101, CT_102].map(line), low: [] }, { open: [STARTED, DOZE, CT_101].map(line), low: [] })).toEqual([]);
  // A new session standing for a task the list never drew: no handoff.
  expect(findHandoffs({ open: [DOZE, CT_101].map(line), low: [] }, { open: [STARTED, DOZE, CT_101].map(line), low: [] })).toEqual([]);
  // From the low-priority fold: a handoff with no slot to hold.
  const low = task("ct-102", "Study how hard sides get cracked", "open", "medium");
  expect(findHandoffs({ open: [DOZE].map(line), low: [line(low)] }, { open: [STARTED, DOZE].map(line), low: [] })).toEqual([{ session: STARTED.id, from: line(low), slot: -1 }]);
});

test("on the list, the session's line holds the task's slot, turning its mark, then moves to its place", async () => {
  let set: (rows: any[]) => void = () => {};
  function Harness() {
    const [rows, setRows] = React.useState<any[]>(BEFORE);
    set = setRows;
    return <PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />;
  }
  const page = await mount(<Harness />);
  try {
    const b = () => block(page.container, "pri-1");
    expect(itemIds(b())).toEqual([DOZE.short_id, "ct-101", "ct-102"]);
    await act(async () => set(AFTER));
    // Held in the task's slot, drawing the task's icon on its way out beside its own mark.
    expect(itemIds(b())).toEqual([DOZE.short_id, "ct-101", STARTED.short_id]);
    const started = b().querySelector(`li[data-item="${STARTED.short_id}"]`) as HTMLElement;
    expect(started.getAttribute("data-handoff")).toBe("ct-102");
    expect(started.querySelector(".handoff-mark-out [data-task-status]")).not.toBeNull();
    expect(started.querySelector('.handoff-mark-in [data-status-mark="working"]')).not.toBeNull();
    // The title changed: the task's fades out over the session's.
    expect(started.querySelector("[data-handoff-title]")?.textContent).toBe("Study how hard sides get cracked");
    // Released: it moves to where a working session sorts.
    await page.waitFor(() => itemIds(b())[0] === STARTED.short_id, HOLD_MS + 1500);
    expect(itemIds(b())).toEqual([STARTED.short_id, DOZE.short_id, "ct-101"]);
    // The run over: an ordinary line.
    await page.waitFor(() => !b().querySelector("[data-handoff]"), HANDOFF_MS + 1500);
    expect(b().querySelector("[data-handoff]")).toBeNull();
    expect(b().querySelector("[data-handoff-mark]")).toBeNull();
    expect(page.uncaught).toEqual([]);
  } finally {
    await page.unmount();
  }
}, 30_000);
