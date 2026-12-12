// The priorities list's glyphs as registered marks (lib/marks, components/Mark),
// mounted in jsdom over the list's fixtures. Proves: every glyph a priority's
// item list draws is a registered mark; the shared icon legend, led by
// Priorities, lists the ones drawn without their word (a task's state, the
// ten-day strip); and the ones drawn beside their word (a session item's
// state, a plan's glyph) are marked labeled, so the legend leaves them out.
// Every id the priorities UI can name, for every state it can draw, is
// registered.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityMarks.mount.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const { MARK_BY_ID } = await import("../../lib/marks");
const { taskStatusMarkId } = await import("../../lib/marks/work");
const { legendGroups, readMarks } = await import("../../lib/iconLegend");
const { SESSION_STATUSES } = await import("../../lib/sessionStatus");
const { PL_1075, block, mount, row, seedNeedsYou, sess, task, view } = await import("../../test-helpers/prioritiesList");

const r = row(31, "Every mark", 1, [
  sess("markask", "Asking session", "needs_you", 1),
  sess("markwork", "Working session", "working", 0),
  task("ct-8101", "A task in progress", "in_progress", "high"),
  // Critical, so it is an open line (a medium one folds as low priority, its mark undrawn until opened).
  task("ct-8102", "A task not started", "open", "high"),
  PL_1075,
]);

async function openAll() {
  const unseed = seedNeedsYou("markask");
  const page = await mount(view({ rows: [r] }));
  const b = block(page.container, "pri-31");
  return { page, b, done: async () => { await page.unmount(); unseed(); } };
}
const marksIn = (el: ParentNode) => [...el.querySelectorAll<HTMLElement>("[data-mark]")].map((m) => `${m.dataset.mark}${m.hasAttribute("data-mark-labeled") ? " labeled" : ""}`);

test("every glyph a priority's items draw is a registered mark", async () => {
  const { b, done } = await openAll();
  try {
    const all = [...b.querySelectorAll<HTMLElement>("[data-mark]")].map((m) => m.dataset.mark!);
    expect(all.length).toBeGreaterThanOrEqual(5);
    expect(all.filter((id) => !MARK_BY_ID.has(id))).toEqual([]);
  } finally {
    await done();
  }
}, 60_000);

test("the Priorities legend lists what the list draws without its word, Priorities first", async () => {
  const { b, done } = await openAll();
  try {
    const groups = legendGroups(readMarks(b, () => true), "Priorities");
    expect(groups[0].group).toBe("Priorities");
    const ids = groups.flatMap((g) => g.rows.map((row) => row.def.id));
    expect(ids).toEqual(expect.arrayContaining(["priority.ten_days", "task.in_progress", taskStatusMarkId("open")]));
    // A session item's state and a plan's glyph sit beside their words, so the legend leaves them out.
    expect(ids).not.toContain("session.working");
    expect(ids).not.toContain("entity.plan");
  } finally {
    await done();
  }
}, 60_000);

test("a glyph beside its word is labeled: a session item's state and a plan's glyph; a task's state is not", async () => {
  const { b, done } = await openAll();
  try {
    const items = b.querySelector("[data-items]")!;
    const got = marksIn(items);
    expect(got).toEqual(expect.arrayContaining(["session.needs_you labeled", "session.working labeled", "entity.plan labeled", "task.in_progress", taskStatusMarkId("open")]));
    expect(got).not.toContain("session.working");
    expect(got).not.toContain("task.in_progress labeled");
  } finally {
    await done();
  }
}, 60_000);

test("every id the priorities UI can name is registered, for every state it can draw", () => {
  const ids = [
    "priority.ten_days", "entity.priority", "entity.plan", "inbox.flow",
    ...SESSION_STATUSES.map((s) => `session.${s}`),
    ...["backlog", "open", "in_progress", "in_review", "done", "dropped", undefined].map((s) => taskStatusMarkId(s)),
  ];
  expect(ids.filter((id) => !MARK_BY_ID.has(id))).toEqual([]);
});
