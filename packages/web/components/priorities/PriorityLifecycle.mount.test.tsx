// A priority's lifecycle on the list, mounted over the store with its dispatch
// captured (harness: test-helpers/priorityControls): the hover actions per
// state, Mark done, Stash, Close and Restore, Snooze into the Sleeping fold
// and its wake, the timeline's ✕ and Hide, and a drag at phone width. The
// other controls are PriorityControls.mount.test.tsx.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityLifecycle.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

// What a refusal tells the person (the writes report it as a toast), and the Undo on a receipt, by its line.
const toasts: string[] = [];
const undoButtons = new Map<string, () => void>();
const realSonner = { ...(await import("sonner")) };
const fakeToast = Object.assign((m: unknown, o?: { action?: { label: string; onClick: () => void } }) => {
  toasts.push(String(m));
  if (o?.action?.label === "Undo") undoButtons.set(String(m), o.action.onClick);
}, realSonner.toast, { error: (m: unknown) => { toasts.push(String(m)); } });
mock.module("sonner", () => ({ ...realSonner, toast: fakeToast }));
afterAll(() => mock.module("sonner", () => realSonner));

const { act } = (await import("react")) as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { tickCoarseClocks } = await import("../../hooks/useCoarseNow");
const { DAY, HOUR, Live, NOW, acts, block, choose, dispatched, item, key, mount, openPast, openSleeping, openSub, press, priorityMenu, ranks, row, rowAct, rows, setView, stored, task, tick, resetPriorities } = await import("../../test-helpers/priorityControls");
const { snoozeAt, snoozeAtLabel, snoozeDay } = await import("@codecast/shared/contracts/snooze");
beforeEach(resetPriorities);
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());

test("Mark done, Stash, Close and Restore paint the row's status and ride their overrides", async () => {
  const page = await mount(<Live />);
  try {
    await openPast();
    await choose(priorityMenu("pri-3"), '[data-act="mark-done"]');
    // Done, it leaves the list for the Completed timeline at once, with the green check.
    expect(block("pri-3")).toBeNull();
    expect(document.querySelector('[data-timeline-entry="pri-3"]')!.getAttribute("data-status")).toBe("done");
    expect(document.querySelector('[data-timeline-entry="pri-3"] [data-timeline-node]')!.getAttribute("data-timeline-node")).toBe("done");
    expect([stored("pri-3").status_set_by, stored("pri-3").ai_rank]).toEqual(["person", null]);
    expect(await dispatched("markPriorityDone")).toEqual([["pri-3"]]);
    await choose(priorityMenu("pri-2"), '[data-act="stash"]');
    expect(block("pri-2").getAttribute("data-status")).toBe("set_aside");
    expect(block("pri-2").querySelector("[data-past]")!.textContent).toBe("Stashed");
    expect(await dispatched("setPriorityAside")).toEqual([["pri-2"]]);
    await choose(priorityMenu("pri-5"), '[data-act="restore"]');
    expect(block("pri-5").getAttribute("data-status")).toBe("active");
    expect(await dispatched("restorePriority")).toEqual([["pri-5"]]);
    // Close: done unfinished, an ✕ where the check would be.
    await press(rowAct("pri-1", "close"));
    expect(block("pri-1")).toBeNull();
    expect(stored("pri-1")).toMatchObject({ status: "done", abandoned: true, status_set_by: "person" });
    const entry = document.querySelector('[data-timeline-entry="pri-1"]')!;
    expect(entry.querySelector("[data-timeline-node]")!.getAttribute("data-timeline-node")).toBe("closed");
    expect(entry.querySelector("[data-done-pill]")).toBeNull();
    expect(await dispatched("closePriority")).toEqual([["pri-1"]]);
    // A misclick has an Undo on its receipt, as a check-off does: back at #1, open, through undoPriorityDone.
    await act(async () => undoButtons.get("Closed “Cam's eval requests flow”")!());
    expect(stored("pri-1")).toMatchObject({ status: "active", status_set_by: "pass" });
    expect(stored("pri-1").abandoned).toBeUndefined();
    expect(ranks()[0]).toStartWith("pri-1#");
    expect((await dispatched("undoPriorityDone"))[0][0]).toBe("pri-1");
    // A sleeping one's Close undoes back to sleep: its snooze rides the undo, and it is in the Sleeping fold again.
    const until = NOW + DAY;
    await act(async () => { resetPriorities(); useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-2"), snoozed_until: until }] as any, { isDelta: true }); });
    await press(rowAct("pri-2", "close"));
    expect(stored("pri-2").snoozed_until).toBeUndefined();
    await act(async () => undoButtons.get("Closed “One simple ship flow”")!());
    expect(stored("pri-2")).toMatchObject({ status: "active", snoozed_until: until });
    expect((await dispatched("undoPriorityDone")).at(-1)).toEqual(["pri-2", expect.objectContaining({ snoozed_until: until })]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the hover actions follow where a priority stands: open, stashed, sleeping, done; none for a teammate's", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), row(6, "Snoozed for a while", 0, [task("ct-601", "Later", "open", "high")], { snoozed_until: NOW + DAY })] as any);
  const page = await mount(<Live />);
  try {
    expect(acts(block("pri-2"))).toEqual(["new-session", "mark-done", "close"]);
    expect(acts(block("pri-4"))).toEqual([]);
    // Mouse only: a touch screen keeps the ⋯ alone.
    expect(block("pri-2").querySelector("[data-row-actions]")!.className).toContain("[@media(hover:none)]:hidden");
    await openPast();
    expect(acts(block("pri-5"))).toEqual(["restore", "close"]);
    await openSleeping();
    expect(acts(block("pri-6"))).toEqual(["restore", "close"]);
    expect(rowAct("pri-6", "restore").getAttribute("aria-label")).toBe("Wake now");
    await press(rowAct("pri-5", "close"));
    expect(await dispatched("closePriority")).toEqual([["pri-5"]]);
    const entry = document.querySelector('[data-timeline-entry="pri-5"]')!;
    expect(acts(entry)).toEqual(["restore", "hide"]);
    // A sleeping one's ⋯: Wake now and Close, then Make private, New session and Copy link.
    await key(priorityMenu("pri-6"), "Enter");
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["rename", "restore", "close", "private", "new-session", "copy-link"]);
    expect(item('[data-act="restore"]').textContent).toBe("Wake now");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Snooze offers its presets; one puts the priority to sleep in the Sleeping fold at once, the ranks closing over it, and rides snoozePriority", async () => {
  const page = await mount(<Live />);
  try {
    await openSub(priorityMenu("pri-2"), '[data-act="snooze"]');
    expect([...document.querySelectorAll("[data-snooze]")].map((n) => `${n.getAttribute("data-snooze")}:${n.textContent}`)).toEqual(["1:1 day", "3:3 days", "w:1 week", "m:1 month", "date:Pick date…"]);
    const before = Date.now();
    await press(item('[data-snooze="1"]'));
    await tick();
    const [[id, until]] = await dispatched("snoozePriority") as [[string, number]];
    expect(id).toBe("pri-2");
    // A day on, give or take a daylight-saving hour.
    expect(Math.abs(until - before - DAY)).toBeLessThanOrEqual(HOUR + 60_000);
    // Out of the ranked list: the rest renumbered with no gap, the fold holding it.
    expect(block("pri-2")).toBeNull();
    expect(ranks().slice(0, 2)).toEqual(["pri-1#1", "pri-3#2"]);
    const fold = document.querySelector("[data-sleeping-priorities]")!;
    expect(fold.textContent).toContain("Sleeping1");
    await openSleeping();
    expect(block("pri-2").querySelector("[data-wakes]")!.textContent).toMatch(/^Wakes tomorrow \d{1,2}(:\d\d)? [AP]M$/);
    // From the ⋯ too: Snooze… is a submenu of the same presets.
    await openSub(priorityMenu("pri-3"), '[data-act="snooze"]');
    await press(item('[data-snooze="w"]'));
    await tick();
    expect((await dispatched("snoozePriority")).map(([r]) => r)).toEqual(["pri-2", "pri-3"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Pick date… swaps the presets for a day and an optional time, and snoozes until exactly then, closing the menu", async () => {
  const page = await mount(<Live />);
  const fill = (sel: string, value: string) => act(async () => {
    const input = document.querySelector(sel) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  try {
    await openSub(priorityMenu("pri-2"), '[data-act="snooze"]');
    expect(document.querySelector("[data-snooze-date-form]")).toBeNull();
    await press(item('[data-snooze="date"]'));
    await tick();
    const submit = document.querySelector("[data-snooze-submit]") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const day = snoozeDay(Date.now() + 3 * DAY);
    await fill("[data-snooze-date]", day);
    // A day alone wakes at 9 AM; a time given wakes then.
    expect(submit.textContent).toBe(`Snooze until ${snoozeAtLabel(snoozeAt(day)!)}`);
    await fill("[data-snooze-time]", "14:30");
    await press(submit);
    await tick();
    expect(await dispatched("snoozePriority")).toEqual([["pri-2", snoozeAt(day, "14:30")]]);
    expect(document.querySelector('[data-sub-list="snooze"]')).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the Sleeping fold sits above Stashed; when the time passes the priority is back at its rank with no reload", async () => {
  const realNow = Date.now;
  useInboxStore.getState().syncTable("priorities", rows().map((r) => (r.short_id === "pri-2" ? { ...r, snoozed_until: NOW + HOUR } : r)) as any);
  const page = await mount(<Live />);
  try {
    const sleeping = document.querySelector("[data-sleeping-priorities]")!;
    const stashed = document.querySelector("[data-past-priorities]")!;
    expect(sleeping.compareDocumentPosition(stashed) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Its heading is the sessions' dormant mark, its name, its count.
    expect(sleeping.querySelector('[data-mark="session.dormant"]')).not.toBeNull();
    expect(stashed.querySelector('[data-mark="session.stashed"]')).not.toBeNull();
    expect(block("pri-2")).toBeNull();
    expect(ranks().slice(0, 2)).toEqual(["pri-1#1", "pri-3#2"]);
    // An hour on, the clock's next tick reclassifies it.
    Date.now = () => realNow() + 2 * HOUR;
    await act(async () => { tickCoarseClocks(); });
    await page.waitFor(() => !!block("pri-2"));
    expect(document.querySelector("[data-sleeping-priorities]")).toBeNull();
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    expect(block("pri-2").querySelector("[data-wakes]")).toBeNull();
  } finally {
    Date.now = realNow;
    await page.unmount();
  }
}, 60_000);

test("its owner makes a priority private from its ⋯ through setPriorityPrivate, its row says Private, and the same item makes it public again", async () => {
  const page = await mount(<Live />);
  try {
    expect(block("pri-2").querySelector("[data-private]")).toBeNull();
    await choose(priorityMenu("pri-2"), '[data-act="private"]');
    expect(stored("pri-2").private).toBe(true);
    expect(block("pri-2").querySelector("[data-private]")!.textContent).toBe("Private");
    expect(await dispatched("setPriorityPrivate")).toEqual([["pri-2", true]]);
    await key(priorityMenu("pri-2"), "Enter");
    expect(document.querySelector('[data-act="private"]')!.textContent).toBe("Make public");
    await press(document.querySelector('[data-act="private"]')!);
    expect(stored("pri-2").private).toBeUndefined();
    expect(block("pri-2").querySelector("[data-private]")).toBeNull();
    expect(await dispatched("setPriorityPrivate")).toEqual([["pri-2", true], ["pri-2", false]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a closed priority's ✕ entry hides from the timeline through archivePriority, and the receipt's Undo shows it again", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), row(6, "Abandoned idea", 0, [task("ct-601", "Try it", "open", "high")], { status: "done", abandoned: true, status_set_by: "person", done_at: NOW - HOUR, rank: null, ai_rank: null })] as any);
  toasts.length = 0;
  undoButtons.clear();
  const page = await mount(<Live />);
  const entry = () => document.querySelector('[data-timeline-entry="pri-6"]');
  try {
    expect(entry()!.querySelector("[data-timeline-node]")!.getAttribute("data-timeline-node")).toBe("closed");
    const hide = entry()!.querySelector('[data-row-act="hide"]') as HTMLElement;
    // Mouse only, in the head's cluster with its ⋯ after, laid over the days at the right edge as a list row's is over its strip.
    const actions = hide.closest("[data-timeline-actions]")!;
    expect(actions.className).toContain("[@media(pointer:coarse)]:hidden");
    const cluster = actions.closest("[data-head-actions]")!;
    expect(cluster.className).toContain("[@media(hover:hover)_and_(pointer:fine)]:absolute");
    expect(cluster.className).toContain("[@media(hover:hover)_and_(pointer:fine)]:right-0");
    expect(actions.nextElementSibling!.querySelector('[data-priority-menu="pri-6"]')).toBeTruthy();
    await press(hide);
    expect(entry()).toBeNull();
    expect(stored("pri-6").archived).toBe(true);
    expect(await dispatched("archivePriority")).toEqual([["pri-6", true]]);
    expect(toasts).toContain("Hidden from the timeline");
    await act(async () => undoButtons.get("Hidden from the timeline")!());
    expect(entry()).not.toBeNull();
    expect(await dispatched("archivePriority")).toEqual([["pri-6", true], ["pri-6", false]]);
    // Restore from the timeline: back in the ranked list, last.
    await press(entry()!.querySelector('[data-row-act="restore"]')!);
    expect(entry()).toBeNull();
    expect(block("pri-6").getAttribute("data-status")).toBe("active");
    expect(stored("pri-6").abandoned).toBeUndefined();
    expect(await dispatched("restorePriority")).toEqual([["pri-6"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("drag to rank works on a phone-width list and under Group by None", async () => {
  try {
    for (const [layout, groupBy] of [["phone", undefined], ["wide", "none"], ["phone", "none"]] as const) {
      setView(groupBy ? { group_by: groupBy } : undefined);
      const page = await mount(<Live layout={layout} />);
      try {
        if (groupBy) expect(document.querySelector("[data-priorities]")!.getAttribute("data-group-by")).toBe(groupBy);
        for (const id of ["pri-1", "pri-2", "pri-3"]) expect(block(id).querySelector("[data-rank-handle]")).not.toBeNull();
        expect(block("pri-4").querySelector("[data-rank-handle]")).toBeNull();
        // No list bullet beside a row.
        expect(block("pri-1").className).toContain("list-none");
      } finally {
        await page.unmount();
      }
    }
  } finally {
    setView(undefined);
  }
}, 60_000);
