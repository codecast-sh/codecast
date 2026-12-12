// The person's controls over their priorities, mounted in jsdom over the
// store (the list reads the `priorities` collection, the page its detail) with
// the store's dispatch captured. Proves, per control, that the press paints at
// once and rides dispatch to the override of the same name
// (convex/dispatch.ts): the row's hover actions and ⋯ (Snooze, Defer, Stash,
// Mark done, Close, Restore, Merge into… behind its review, Brainstorm), the
// Sleeping fold and its wake, the timeline's ✕ and Hide, a drag of the rank,
// and the page's Brainstorm and correction delete (a session's ⋯ is
// PrioritySessionMenu.mount.test.tsx). The page draws every item in one list
// and highlights the session a link names (`?session=`). Rank provenance
// reads once per surface. A teammate's priority shows no write control anywhere.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityControls.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/priorities");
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
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { default: PriorityPage } = await import("./PriorityPage");
const { PriorityCard } = await import("./PriorityRef");
const { DAY, FEED, Live, NOW, VIEWER_ID, acts, block, calls, choose, counts, days, dispatched, fixtureId, item, itemLine, key, lastCompose, mount, openPast, openSub, press, priorityMenu, ranks, row, rowAct, rows, sess, setView, stored, task, tick, typeInto, resetPriorities } = await import("../../test-helpers/priorityControls");
beforeEach(resetPriorities);
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());


test("the row's ⋯ says who placed it and offers no Move up, down or to; Defer, from the ⋯ or on hover, sends it to the bottom through movePriority", async () => {
  const page = await mount(<Live />);
  try {
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    await key(priorityMenu("pri-1"), "Enter");
    expect(document.querySelector("[data-menu-rank-by]")?.textContent).toBe("#1 · ranked by AI");
    expect(block("pri-1").querySelector("[data-rank-source]")!.getAttribute("title")).toBe("#1 · ranked by AI. Drag to move, or use the arrow keys.");
    for (const gone of ["move-up", "move-down", "move-to", "correct", "set-aside"]) expect(item(`[data-act="${gone}"]`)).toBeNull();
    await press(item('[data-act="defer"]'));
    await tick();
    expect(ranks().slice(0, 3)).toEqual(["pri-2#1", "pri-3#2", "pri-1#3"]);
    expect(await dispatched("movePriority")).toEqual([["pri-1", 3]]);
    // Placed by the person now: the row says so.
    expect(block("pri-1").querySelector("[data-rank-source]")!.getAttribute("data-rank-source")).toBe("person");
    await press(rowAct("pri-2", "defer"));
    await tick();
    expect(ranks().slice(0, 3)).toEqual(["pri-3#1", "pri-1#2", "pri-2#3"]);
    expect(await dispatched("movePriority")).toEqual([["pri-1", 3], ["pri-2", 3]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a ⋯ mounts its menu only when used: a tap opens it at once, a mouse arms it on hover, focus keeps the button focused", async () => {
  const page = await mount(<Live />);
  try {
    // Drawn as a bare button until touched: no Radix trigger state on it.
    expect(priorityMenu("pri-1").hasAttribute("aria-haspopup")).toBe(false);
    // A tap (touch sends no hover first) opens the menu with that same press.
    const tap = Object.assign(new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }), { pointerType: "touch" });
    await act(async () => { priorityMenu("pri-1").dispatchEvent(tap); });
    expect(item('[data-act="copy-link"]')).not.toBeNull();
    expect(priorityMenu("pri-1").getAttribute("aria-expanded")).toBe("true");
    await key(document.querySelector('[role="menu"]')!, "Escape");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    // Focus arms it and stays on the (now Radix) button; Enter is Radix's own.
    await act(async () => { (priorityMenu("pri-2") as HTMLElement).focus(); });
    expect(priorityMenu("pri-2").getAttribute("aria-haspopup")).toBe("menu");
    expect(document.activeElement).toBe(priorityMenu("pri-2"));
    await key(priorityMenu("pri-2"), "Enter");
    expect(item('[data-act="copy-link"]')).not.toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a drag of the rank number drops the priority where it is let go, and rides movePriority", async () => {
  const page = await mount(<Live />);
  try {
    const handle = block("pri-3").querySelector("[data-rank-handle]")!;
    const dragEvent = (type: string) => Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { dataTransfer: { setData() {}, effectAllowed: "", dropEffect: "" }, clientY: 0 });
    await act(async () => { handle.dispatchEvent(dragEvent("dragstart")); });
    expect(block("pri-3").getAttribute("data-dragging")).toBe("true");
    await act(async () => { block("pri-1").dispatchEvent(dragEvent("dragover")); });
    expect(block("pri-1").querySelector("[data-drop-at]")?.getAttribute("data-drop-at")).toBe("before");
    // A row skips its paint off screen (content-visibility), which clips at its edge: the line is drawn inside the row's box.
    expect(block("pri-1").className).toContain("[content-visibility:auto]");
    const line = block("pri-1").querySelector("[data-drop-at]")!.className.split(/\s+/);
    expect(line).toContain("top-0");
    expect(line.some((c) => /^-(top|bottom)-/.test(c))).toBe(false);
    await act(async () => { block("pri-1").dispatchEvent(dragEvent("drop")); });
    expect(ranks().slice(0, 3)).toEqual(["pri-3#1", "pri-1#2", "pri-2#3"]);
    expect(await dispatched("movePriority")).toEqual([["pri-3", 1]]);
    expect(document.querySelector("[data-drop-at]")).toBeNull();
    // The arrow keys step the focused rank.
    await key(block("pri-3").querySelector("[data-rank-handle]")!, "ArrowDown");
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-3#2", "pri-2#3"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

<<<<<<< ours
const PERSONAL = row(7, "Wardrobe", 1, [step("s1", "Shop", "critical")], { workspace: `user:${VIEWER_ID}` });
||||||| base
const setView = (v: Record<string, unknown> | undefined) => useInboxStore.setState((st: any) => ({ clientState: { ...st.clientState, ui: { ...st.clientState.ui, priorities_view: v } } }));
const PERSONAL = row(7, "Wardrobe", 1, [step("s1", "Shop", "critical")], { workspace: `user:${VIEWER_ID}` });
=======
const setView = (v: Record<string, unknown> | undefined) => useInboxStore.setState((st: any) => ({ clientState: { ...st.clientState, ui: { ...st.clientState.ui, priorities_view: v } } }));
const PERSONAL = row(7, "Wardrobe", 1, [task("ct-701", "Shop", "open", "high")], { workspace: `user:${VIEWER_ID}` });
>>>>>>> theirs

test("Person, then workspace: a drag reorders within its workspace, rides movePriority, and never drops into another workspace", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), PERSONAL] as any);
  setView({ group_by: "person_workspace" });
  const page = await mount(<Live />);
  try {
    expect(document.querySelector("[data-priorities]")!.getAttribute("data-group-by")).toBe("person_workspace");
    const dragEvent = (type: string) => Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { dataTransfer: { setData() {}, effectAllowed: "", dropEffect: "" }, clientY: 0 });
    await act(async () => { block("pri-3").querySelector("[data-rank-handle]")!.dispatchEvent(dragEvent("dragstart")); });
    // Over the viewer's priority in their personal workspace: no drop there.
    await act(async () => { block("pri-7").dispatchEvent(dragEvent("dragover")); });
    expect(block("pri-7").querySelector("[data-drop-at]")).toBeNull();
    await act(async () => { block("pri-2").dispatchEvent(dragEvent("dragover")); });
    expect(block("pri-2").querySelector("[data-drop-at]")?.getAttribute("data-drop-at")).toBe("before");
    await act(async () => { block("pri-2").dispatchEvent(dragEvent("drop")); });
    expect(await dispatched("movePriority")).toEqual([["pri-3", 2]]);
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-3#2", "pri-2#3"]);
  } finally {
    await page.unmount();
    setView(undefined);
  }
}, 60_000);

test("a workspace turned off in the Filter menu stays off when the page is drawn again from the store", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), PERSONAL] as any);
  setView(undefined);
  const personal = () => document.querySelector(`[data-filter-option="ws:user:${VIEWER_ID}"]`) as HTMLElement;
  const first = await mount(<Live />);
  try {
    await key(document.querySelector("[data-filter-menu]")!, "Enter");
    await press(personal());
    expect(block("pri-7")).toBeNull();
    expect(await dispatched("updateClientUI")).not.toEqual([]);
  } finally {
    await first.unmount();
  }
  const again = await mount(<Live />);
  try {
    expect(document.querySelector("[data-filter-face-text]")!.textContent).toBe("Degrade Co");
    await key(document.querySelector("[data-filter-menu]")!, "Enter");
    expect(personal().getAttribute("aria-checked")).toBe("false");
    expect(block("pri-7")).toBeNull();
    expect(block("pri-1")).not.toBeNull();
  } finally {
    await again.unmount();
    setView(undefined);
  }
}, 60_000);

<<<<<<< ours
test("a check-off leaves the open milestones (or the active list), and its receipt's Undo (or ⌘Z) brings it back as it was", async () => {
||||||| base
test("Mark done, Set aside and Restore paint the row's status and ride their overrides", async () => {
  const page = await mount(<Live />);
  try {
    await openPast();
    await choose(priorityMenu("pri-3"), '[data-act="mark-done"]');
    // Done, it leaves the list for the Completed timeline at once.
    expect(block("pri-3")).toBeNull();
    expect(document.querySelector('[data-timeline-entry="pri-3"]')!.getAttribute("data-status")).toBe("done");
    expect([stored("pri-3").status_set_by, stored("pri-3").ai_rank]).toEqual(["person", null]);
    expect(await dispatched("markPriorityDone")).toEqual([["pri-3"]]);
    await choose(priorityMenu("pri-2"), '[data-act="set-aside"]');
    expect(block("pri-2").getAttribute("data-status")).toBe("set_aside");
    expect(await dispatched("setPriorityAside")).toEqual([["pri-2"]]);
    await choose(priorityMenu("pri-5"), '[data-act="restore"]');
    expect(block("pri-5").getAttribute("data-status")).toBe("active");
    expect(await dispatched("restorePriority")).toEqual([["pri-5"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a check-off leaves the open milestones (or the active list), and its receipt's Undo (or ⌘Z) brings it back as it was", async () => {
=======
test("Mark done, Set aside and Restore paint the row's status and ride their overrides", async () => {
  const page = await mount(<Live />);
  try {
    await openPast();
    await choose(priorityMenu("pri-3"), '[data-act="mark-done"]');
    // Done, it leaves the list for the Completed timeline at once.
    expect(block("pri-3")).toBeNull();
    expect(document.querySelector('[data-timeline-entry="pri-3"]')!.getAttribute("data-status")).toBe("done");
    expect([stored("pri-3").status_set_by, stored("pri-3").ai_rank]).toEqual(["person", null]);
    expect(await dispatched("markPriorityDone")).toEqual([["pri-3"]]);
    await choose(priorityMenu("pri-2"), '[data-act="set-aside"]');
    expect(block("pri-2").getAttribute("data-status")).toBe("set_aside");
    expect(await dispatched("setPriorityAside")).toEqual([["pri-2"]]);
    await choose(priorityMenu("pri-5"), '[data-act="restore"]');
    expect(block("pri-5").getAttribute("data-status")).toBe("active");
    expect(await dispatched("restorePriority")).toEqual([["pri-5"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);


test("a check-off leaves the active list, and its receipt's Undo (or ⌘Z) brings it back as it was", async () => {
>>>>>>> theirs
  const { performUndo } = await import("../../store/undoStack");
  const page = await mount(<Live />);
  try {
    // By ⌘Z: gone from the active list, then back at #1.
    await choose(priorityMenu("pri-1"), '[data-act="mark-done"]');
    expect(block("pri-1")).toBeNull();
    expect(toasts).toContain("Marked “Cam's eval requests flow” done");
    await act(async () => { performUndo(); });
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    expect([stored("pri-1").status, stored("pri-1").status_set_by]).toEqual(["active", "pass"]);
    expect(await dispatched("undoPriorityDone")).toEqual([["pri-1", { status: "active", ai_rank: 1 }]]);
    // By the receipt's Undo.
    await choose(priorityMenu("pri-2"), '[data-act="mark-done"]');
    expect(block("pri-2")).toBeNull();
    const undo = undoButtons.get("Marked “One simple ship flow” done");
    expect(undo).toBeDefined();
    await act(async () => undo!());
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    expect((await dispatched("undoPriorityDone")).at(-1)).toEqual(["pri-2", { status: "active", ai_rank: 2 }]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a priority marked done moves into the Completed timeline, where it stays actionable: its critical tasks open in place, and Restore brings it back to the list", async () => {
  const page = await mount(<Live />);
  const entry = () => document.querySelector('[data-timeline-entry="pri-3"]') as HTMLElement | null;
  try {
    await choose(priorityMenu("pri-3"), '[data-act="mark-done"]');
    // Out of the ranked list and into the timeline, the rest renumbered with no gap.
    expect(block("pri-3")).toBeNull();
    expect(entry()).not.toBeNull();
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-4#1"]);
    expect(entry()!.querySelector("[data-timeline-meta]")!.textContent).toContain("1 critical task");
    // Its ⋯ and its page are there; its items fold behind the meta line.
    expect(entry()!.querySelector('[data-priority-menu="pri-3"]')).not.toBeNull();
    expect(entry()!.querySelector("a[data-priority-title]")!.getAttribute("href")).toBe("/priorities/pri-3");
    expect(entry()!.querySelector("[data-timeline-items]")).toBeNull();
    const toggle = entry()!.querySelector("[data-timeline-critical]") as HTMLElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await press(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(entry()!.querySelector('[data-timeline-items] li[data-item="ct-301"]')).not.toBeNull();
    // Restored from its own ⋯: back in the list, gone from the timeline.
    await choose(entry()!.querySelector('[data-priority-menu="pri-3"]')!, '[data-act="restore"]');
    expect(entry()).toBeNull();
    expect(block("pri-3")).not.toBeNull();
    expect(await dispatched("restorePriority")).toEqual([["pri-3"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Merge into… picks one of the person's other active priorities, asks first, then paints the merge and rides mergePriority", async () => {
  const page = await mount(<Live />);
  try {
    await openSub(priorityMenu("pri-3"), '[data-act="merge"]');
    // The person's own active priorities only: never a teammate's or a set-aside one.
    expect([...document.querySelectorAll("[data-merge-into]")].map((n) => n.getAttribute("data-merge-into"))).toEqual(["pri-1", "pri-2"]);
    await press(item('[data-merge-into="pri-2"]'));
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Merge priority"]'));
    // Nothing happened yet: the review stands between the press and the merge.
    expect(stored("pri-3").status).toBe("active");
    expect(calls.some(([a]) => a === "mergePriority")).toBe(false);
    const confirm = [...document.querySelectorAll('[data-switch-review] button')].find((b) => b.textContent?.trim().startsWith("Merge")) as HTMLElement;
    await press(confirm);
    await tick();
    expect(block("pri-3")).toBeNull();
    // Its items join the one it merged into, and its critical path adds.
    expect(stored("pri-2").items.map((i: any) => i.short_id)).toEqual(["ct-201", "ct-202", "ct-301"]);
    expect(stored("pri-2").counts).toEqual({ critical_done: 0, critical_total: 2 });
    expect(await dispatched("mergePriority")).toEqual([["pri-3", "pri-2"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

<<<<<<< ours
test("Brainstorm, on a row's ⋯ and a milestone's, opens the docked composer prefilled with the priority (or pri-N/sK)", async () => {
||||||| base
test("Correct… on a row saves the text, marks it correction pending, and rides correctPriority", async () => {
=======
test("Merge's review counts the items and sessions that move; its buttons are 44px under a coarse pointer", async () => {
  const page = await mount(<Live />);
  try {
    await openSub(priorityMenu("pri-1"), '[data-act="merge"]');
    await press(item('[data-merge-into="pri-2"]'));
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Merge priority"]'));
    const review = document.querySelector('[data-switch-review="Merge priority"]')!.textContent!;
    expect(review).toContain("3items move");
    expect(review).toContain("1session moves");
    // The keyboard hints (esc, ⌘↵) are gone under a coarse pointer.
    const keys = [...document.querySelectorAll("[data-switch-review] [data-switch-keys]")];
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k.className).toContain("[@media(pointer:coarse)]:hidden");
    for (const b of document.querySelectorAll("[data-switch-cancel], [data-switch-confirm]")) expect(b.className).toContain("[@media(pointer:coarse)]:h-11");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Correct… on a row saves the text, marks it correction pending, and rides correctPriority", async () => {
>>>>>>> theirs
  const page = await mount(<Live />);
  try {
<<<<<<< ours
    await choose(priorityMenu("pri-2"), '[data-act="brainstorm"]');
    expect(lastCompose()?.mode).toBe("dock");
    expect(lastCompose()?.text).toContain("Let's think through pri-2 together.");
    expect(lastCompose()?.text).toContain("cast priorities show pri-2");
    await choose(line("pri-1", "s2").querySelector('[data-milestone-menu="s2"]')!, '[data-act="brainstorm"]');
    expect(lastCompose()).toMatchObject({ mode: "dock" });
    expect(lastCompose()?.text).toContain("Let's think through pri-1/s2 together.");
    expect(document.querySelector("[data-correct-popover]")).toBeNull();
  } finally {
    await page.unmount();
    useInboxStore.setState({ composes: [] } as any);
  }
}, 60_000);

test("a milestone's ⋯: Done, Rename in place and Move to polish paint at once and ride their overrides; Brainstorm ends it", async () => {
  const page = await mount(<Live />);
  try {
    const menu = () => line("pri-1", "s1").querySelector('[data-milestone-menu="s1"]')!;
    await choose(menu(), '[data-act="step-done"]');
    expect(stored("pri-1").steps[0].done).toBe(true);
    // Done, it leaves the row: done milestones are drawn only while the Filter menu shows them.
    expect(line("pri-1", "s1")).toBeNull();
    expect(await dispatched("setPriorityStepDone")).toEqual([["pri-1", "s1", true]]);

    const ship = () => line("pri-2", "s1").querySelector('[data-milestone-menu="s1"]')!;
    // Rename in the ⋯ is for a coarse pointer; a mouse double-clicks the title.
    await key(ship(), "Enter");
    expect(item('[data-act="rename"]').className).toContain("[@media(pointer:fine)]:hidden");
    await key(item('[data-act="rename"]'), "Escape");
    await tick();
    await choose(ship(), '[data-act="rename"]');
    await page.waitFor(() => !!line("pri-2", "s1").querySelector("[data-rename-input]"));
    const input = line("pri-2", "s1").querySelector("[data-rename-input]") as HTMLInputElement;
    await typeInto(input, "Auto-deploy every green main");
    await key(input, "Enter");
    expect(line("pri-2", "s1").textContent).toContain("Auto-deploy every green main");
    expect(await dispatched("renamePriorityStep")).toEqual([["pri-2", "s1", "Auto-deploy every green main"]]);

    await choose(ship(), '[data-act="tier"]');
    expect(stored("pri-2").steps[0].tier).toBe("polish");
    expect(await dispatched("setPriorityStepTier")).toEqual([["pri-2", "s1", "polish"]]);

    await key(line("pri-1", "s2").querySelector('[data-milestone-menu="s2"]')!, "Enter");
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["step-done", "rename", "tier", "drop", "brainstorm"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Drop… asks first, then the milestone leaves the row and rides dropPriorityStep", async () => {
  const page = await mount(<Live />);
  try {
    await choose(line("pri-1", "s2").querySelector('[data-milestone-menu="s2"]')!, '[data-act="drop"]');
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Drop milestone"]'));
    expect(line("pri-1", "s2")).not.toBeNull();
    const confirm = [...document.querySelectorAll('[data-switch-review] button')].find((b) => b.textContent?.trim().startsWith("Drop")) as HTMLElement;
    await press(confirm);
    await tick();
    expect(line("pri-1", "s2")).toBeNull();
    expect(stored("pri-1").counts).toEqual({ critical_done: 0, critical_total: 1 });
    expect(await dispatched("dropPriorityStep")).toEqual([["pri-1", "s2"]]);
||||||| base
    expect(block("pri-2").querySelector("[data-correction-pending]")).toBeNull();
    await choose(priorityMenu("pri-2"), '[data-act="correct"]');
    await page.waitFor(() => !!document.querySelector("[data-correct-popover]"));
    const box = document.querySelector("[data-correct-text]") as HTMLTextAreaElement;
    expect(box.getAttribute("placeholder")).toBe("What did it get wrong?");
    expect(document.querySelector("[data-correct-popover]")!.textContent).toContain("The next pass keeps this.");
    await typeInto(box, "  The ship flow is two priorities, not one  ");
    await press(document.querySelector("[data-correct-save]")!);
    await tick();
    expect(block("pri-2").querySelector("[data-correction-pending]")).not.toBeNull();
    expect(await dispatched("correctPriority")).toEqual([["pri-2", "The ship flow is two priorities, not one", null, expect.any(String)]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a milestone's ⋯: Done, Rename in place, Move to polish and Correct… paint at once and ride their overrides", async () => {
  const page = await mount(<Live />);
  try {
    const menu = () => line("pri-1", "s1").querySelector('[data-milestone-menu="s1"]')!;
    await choose(menu(), '[data-act="step-done"]');
    expect(stored("pri-1").steps[0].done).toBe(true);
    // Done, it leaves the row: done milestones are drawn only while the Filter menu shows them.
    expect(line("pri-1", "s1")).toBeNull();
    expect(await dispatched("setPriorityStepDone")).toEqual([["pri-1", "s1", true]]);

    const ship = () => line("pri-2", "s1").querySelector('[data-milestone-menu="s1"]')!;
    // Rename in the ⋯ is for a coarse pointer; a mouse double-clicks the title.
    await key(ship(), "Enter");
    expect(item('[data-act="rename"]').className).toContain("[@media(pointer:fine)]:hidden");
    await key(item('[data-act="rename"]'), "Escape");
    await tick();
    await choose(ship(), '[data-act="rename"]');
    await page.waitFor(() => !!line("pri-2", "s1").querySelector("[data-rename-input]"));
    const input = line("pri-2", "s1").querySelector("[data-rename-input]") as HTMLInputElement;
    await typeInto(input, "Auto-deploy every green main");
    await key(input, "Enter");
    expect(line("pri-2", "s1").textContent).toContain("Auto-deploy every green main");
    expect(await dispatched("renamePriorityStep")).toEqual([["pri-2", "s1", "Auto-deploy every green main"]]);

    await choose(ship(), '[data-act="tier"]');
    expect(stored("pri-2").steps[0].tier).toBe("polish");
    expect(await dispatched("setPriorityStepTier")).toEqual([["pri-2", "s1", "polish"]]);

    await choose(line("pri-1", "s2").querySelector('[data-milestone-menu="s2"]')!, '[data-act="correct"]');
    await page.waitFor(() => !!document.querySelector("[data-correct-text]"));
    await typeInto(document.querySelector("[data-correct-text]") as HTMLTextAreaElement, "This is the flow design, not the requests");
    await press(document.querySelector("[data-correct-save]")!);
    await tick();
    expect(line("pri-1", "s2").querySelector("[data-correction-pending]")).not.toBeNull();
    expect(await dispatched("correctPriority")).toEqual([["pri-1", "This is the flow design, not the requests", "s2", expect.any(String)]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Drop… asks first, then the milestone leaves the row and rides dropPriorityStep", async () => {
  const page = await mount(<Live />);
  try {
    await choose(line("pri-1", "s2").querySelector('[data-milestone-menu="s2"]')!, '[data-act="drop"]');
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Drop milestone"]'));
    expect(line("pri-1", "s2")).not.toBeNull();
    const confirm = [...document.querySelectorAll('[data-switch-review] button')].find((b) => b.textContent?.trim().startsWith("Drop")) as HTMLElement;
    await press(confirm);
    await tick();
    expect(line("pri-1", "s2")).toBeNull();
    expect(stored("pri-1").counts).toEqual({ critical_done: 0, critical_total: 1 });
    expect(await dispatched("dropPriorityStep")).toEqual([["pri-1", "s2"]]);
=======
    expect(block("pri-2").querySelector("[data-correction-pending]")).toBeNull();
    await choose(priorityMenu("pri-2"), '[data-act="correct"]');
    await page.waitFor(() => !!document.querySelector("[data-correct-popover]"));
    const box = document.querySelector("[data-correct-text]") as HTMLTextAreaElement;
    expect(box.getAttribute("placeholder")).toBe("What did it get wrong?");
    expect(document.querySelector("[data-correct-popover]")!.textContent).toContain("The next pass keeps this.");
    await typeInto(box, "  The ship flow is two priorities, not one  ");
    await press(document.querySelector("[data-correct-save]")!);
    await tick();
    expect(block("pri-2").querySelector("[data-correction-pending]")).not.toBeNull();
    expect(await dispatched("correctPriority")).toEqual([["pri-2", "The ship flow is two priorities, not one", expect.any(String)]]);
>>>>>>> theirs
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the row's actions sit right-justified over the day strip on a mouse, on a ground that fades in over what is under them; on touch the ⋯ follows the title", async () => {
  const MOUSE = "[@media(hover:hover)_and_(pointer:fine)]:";
  for (const layout of ["wide", "phone"] as const) {
    const page = await mount(<Live layout={layout} />);
    try {
      const head = block("pri-2").querySelector("[data-priority-head]")!;
      // The whole head is the hover group and the actions' anchor.
      expect(head.className).toContain("group/head");
      expect(head.className.split(/\s+/)).toContain("relative");
      const headTitle = head.querySelector("[data-head-title]")!;
      expect(headTitle.firstElementChild!.hasAttribute("data-priority-title")).toBe(true);
<<<<<<< ours
      const actions = head.querySelector("[data-head-actions]")!;
      expect(actions.querySelector('[data-priority-menu="pri-2"]')).not.toBeNull();
      expect(acts(actions)).toEqual(["snooze", "defer", "stash", "close"]);
      for (const c of ["absolute", "inset-y-0", "right-0", "pl-10", "opacity-0", "group-hover/head:opacity-100", "bg-[linear-gradient(to_right,transparent,var(--sol-bg)_2.5rem)]"]) expect(actions.className).toContain(`${MOUSE}${c}`);
      // Off a mouse it is in the title's row, shown: none of its classes apply there bare.
      expect(actions.className.split(/\s+/).filter((c) => !c.startsWith(MOUSE))).toEqual(["flex", "shrink-0", "items-center", "gap-0.5"]);
      // A milestone's ⋯ sits with its chevron at the line's end: floated on a mouse while the line is closed, and the title fades under them.
      const tail = line("pri-2", "s1").querySelector("[data-line-tail]")!;
      expect(tail.querySelector('[data-milestone-menu="s1"]') && tail.querySelector("[data-line-chevron]")).not.toBeNull();
      expect(tail.className).toContain(`${MOUSE}absolute`);
      expect(line("pri-2", "s1").querySelector("[data-milestone-title]")!.parentElement!.parentElement!.className).toContain(`${MOUSE}group-hover/line:[mask-image:`);
      const ms = line("pri-2", "s1").querySelector('[data-milestone-menu="s1"]')!;
      for (const c of ["opacity-0", "[@media(hover:none)]:opacity-100", "[@media(pointer:coarse)]:opacity-100"]) expect(ms.className).toContain(c);
||||||| base
      expect(headTitle.nextElementSibling!.querySelector('[data-priority-menu="pri-2"]')).not.toBeNull();
      expect(headTitle.className).toContain(`${MOUSE}group-hover/head:[mask-image:`);
      expect(headTitle.nextElementSibling!.className).toContain(`${MOUSE}absolute`);
      // A milestone's ⋯ sits with its chevron at the line's end: floated on a mouse while the line is closed, and the title fades under them.
      const tail = line("pri-2", "s1").querySelector("[data-line-tail]")!;
      expect(tail.querySelector('[data-milestone-menu="s1"]') && tail.querySelector("[data-line-chevron]")).not.toBeNull();
      expect(tail.className).toContain(`${MOUSE}absolute`);
      expect(line("pri-2", "s1").querySelector("[data-milestone-title]")!.parentElement!.parentElement!.className).toContain(`${MOUSE}group-hover/line:[mask-image:`);
      for (const b of [priorityMenu("pri-2"), line("pri-2", "s1").querySelector('[data-milestone-menu="s1"]')!]) {
        for (const c of ["opacity-0", "[@media(hover:none)]:opacity-100", "[@media(pointer:coarse)]:opacity-100"]) expect(b.className).toContain(c);
      }
=======
      expect(headTitle.nextElementSibling!.querySelector('[data-priority-menu="pri-2"]')).not.toBeNull();
      expect(headTitle.className).toContain(`${MOUSE}group-hover/head:[mask-image:`);
      expect(headTitle.nextElementSibling!.className).toContain(`${MOUSE}absolute`);
      // A session item's ⋯ ends its line, shown while the line is hovered.
      const sessionMenu = itemLine("pri-1", FEED.short_id).querySelector(`[data-session-menu="${FEED.short_id}"]`)!;
      expect(itemLine("pri-1", FEED.short_id).lastElementChild!.contains(sessionMenu)).toBe(true);
      expect(sessionMenu.className).toContain("group-hover/item:opacity-100");
      for (const b of [priorityMenu("pri-2"), sessionMenu]) {
        for (const c of ["opacity-0", "[@media(hover:none)]:opacity-100", "[@media(pointer:coarse)]:opacity-100"]) expect(b.className).toContain(c);
      }
>>>>>>> theirs
    } finally {
      await page.unmount();
    }
  }
}, 60_000);

test("a teammate's priority is on the list under their name, with no drag handle; a set-aside one only once its fold opens", async () => {
  const page = await mount(<Live />);
  try {
    expect(block("pri-4")).not.toBeNull();
    expect(block("pri-4")!.querySelector("[data-rank-handle]")).toBeNull();
    expect(block("pri-5")).toBeNull();
    await openPast();
    expect(block("pri-5")).not.toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

const DETAIL = (r: any = rows()[1], over: Record<string, unknown> = {}) => ({
  ...r, other_sessions: [], shipped_sessions: [], correction_pending: true,
  corrections: [{ _id: fixtureId("corr1"), text: "Deploy notes are polish", status: "pending", created_at: NOW - DAY }],
  ...over,
});
const inRouter = (node: React.ReactNode, path = "/priorities/pri-2") => mountSurface(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);

test("the page: Brainstorm beside Share opens the docked composer; a correction's delete takes it off", async () => {
  answers["priorities:show"] = DETAIL();
  answers["priorities:history"] = { days, lanes: [] };
  const page = await inRouter(<PriorityPage id="pri-2" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-corrections]"));
<<<<<<< ours
    expect(page.container.querySelector("[data-correct-priority]")).toBeNull();
    await press(page.container.querySelector("[data-brainstorm-priority]")!);
    expect(lastCompose()).toMatchObject({ mode: "dock" });
    expect(lastCompose()?.text).toContain("Let's think through pri-2 together.");
||||||| base
    await press(page.container.querySelector("[data-correct-priority]")!);
    await page.waitFor(() => !!document.querySelector("[data-correct-text]"));
    await typeInto(document.querySelector("[data-correct-text]") as HTMLTextAreaElement, "Notes belong to the deploy milestone");
    await press(document.querySelector("[data-correct-save]")!);
    await tick();
=======
    await press(page.container.querySelector("[data-correct-priority]")!);
    await page.waitFor(() => !!document.querySelector("[data-correct-text]"));
    await typeInto(document.querySelector("[data-correct-text]") as HTMLTextAreaElement, "Notes belong to the deploy task");
    await press(document.querySelector("[data-correct-save]")!);
    await tick();
>>>>>>> theirs
    const listed = () => [...page.container.querySelectorAll("[data-correction]")].map((n) => n.textContent);
<<<<<<< ours
    expect(listed()[0]).toContain("Deploy notes are polish");
||||||| base
    expect(listed()[0]).toContain("Notes belong to the deploy milestone");
    expect(await dispatched("correctPriority")).toEqual([["pri-2", "Notes belong to the deploy milestone", null, expect.any(String)]]);
    // The one still on its way deletes by its local id (the server finds it by its client key), as the stored one does by its own.
    const pending = [...page.container.querySelectorAll("[data-delete-correction]")].map((n) => n.getAttribute("data-delete-correction")!);
    expect(pending).toHaveLength(2);
    const local = pending.find((id) => id.startsWith("local-correction-"))!;
    expect(local).toBeDefined();
=======
    expect(listed()[0]).toContain("Notes belong to the deploy task");
    expect(await dispatched("correctPriority")).toEqual([["pri-2", "Notes belong to the deploy task", expect.any(String)]]);
    // The one still on its way deletes by its local id (the server finds it by its client key), as the stored one does by its own.
    const pending = [...page.container.querySelectorAll("[data-delete-correction]")].map((n) => n.getAttribute("data-delete-correction")!);
    expect(pending).toHaveLength(2);
    const local = pending.find((id) => id.startsWith("local-correction-"))!;
    expect(local).toBeDefined();
>>>>>>> theirs
    await press(page.container.querySelector(`[data-delete-correction="${fixtureId("corr1")}"]`)!);
    expect(listed().some((t) => t?.includes("Deploy notes are polish"))).toBe(false);
<<<<<<< ours
    expect(await dispatched("deletePriorityCorrection")).toEqual([[fixtureId("corr1")]]);
||||||| base
    await press(page.container.querySelector(`[data-delete-correction="${local}"]`)!);
    expect(listed().some((t) => t?.includes("Notes belong to the deploy milestone"))).toBe(false);
    expect(await dispatched("deletePriorityCorrection")).toEqual([[fixtureId("corr1")], [local]]);
=======
    await press(page.container.querySelector(`[data-delete-correction="${local}"]`)!);
    expect(listed().some((t) => t?.includes("Notes belong to the deploy task"))).toBe(false);
    expect(await dispatched("deletePriorityCorrection")).toEqual([[fixtureId("corr1")], [local]]);
>>>>>>> theirs
  } finally {
    await page.unmount();
    useInboxStore.setState({ composes: [] } as any);
  }
}, 60_000);

test("the page: every item in one list, none cut to the list's few, and the header's ⋯ holds the priority's controls", async () => {
  const many = Array.from({ length: 7 }, (_, i) => task(`ct-21${i}`, `Task ${i}`, "open", "high"));
  // The page draws the list's row when the list holds it whole (lib/priorityDetail), so both say the same.
  const r2 = row(2, "One simple ship flow", 2, many);
  useInboxStore.getState().syncTable("priorities", [r2] as any, { isDelta: true });
  answers["priorities:show"] = DETAIL(r2);
  const page = await inRouter(<PriorityPage id="pri-2" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-items]"));
    expect(page.container.querySelectorAll("[data-items] li[data-item]")).toHaveLength(7);
    expect(page.container.querySelector("[data-items-more]")).toBeNull();
    await key(page.container.querySelector('[data-priority-menu="pri-2"]')!, "Enter");
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["rename", "snooze", "defer", "stash", "mark-done", "close", "merge", "brainstorm", "copy-link"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the page opened at a session (?session=) highlights its line; a done session's opens the done fold", async () => {
  const DONE = sess("olddone", "Shipped the first cut", "done", 30);
  const r1 = row(1, "Cam's eval requests flow", 1, [FEED, task("ct-101", "Work the open eval requests", "open", "high"), DONE]);
  useInboxStore.getState().syncTable("priorities", [r1] as any, { isDelta: true });
  answers["priorities:show"] = DETAIL(r1);
  const focusedIds = (c: HTMLElement) => [...c.querySelectorAll("[data-item][data-focus]")].map((n) => n.getAttribute("data-item"));
  const open = await inRouter(<PriorityPage id="pri-1" />, `/priorities/pri-1?session=${FEED.id}`);
  try {
    await open.waitFor(() => !!open.container.querySelector("[data-items]"));
    expect(focusedIds(open.container)).toEqual([FEED.short_id]);
    // The done one stays folded: nothing names it.
    expect(open.container.querySelector("[data-items-done-list]")).toBeNull();
  } finally {
    await open.unmount();
  }
  const done = await inRouter(<PriorityPage id="pri-1" />, `/priorities/pri-1?session=${DONE.id}`);
  try {
    await done.waitFor(() => !!done.container.querySelector("[data-items]"));
    expect(done.container.querySelector("[data-items-done]")!.getAttribute("aria-expanded")).toBe("true");
    expect(done.container.querySelector(`[data-items-done-list] li[data-item="${DONE.short_id}"]`)!.hasAttribute("data-focus")).toBe(true);
    expect(focusedIds(done.container)).toEqual([DONE.short_id]);
  } finally {
    await done.unmount();
  }
  const none = await inRouter(<PriorityPage id="pri-1" />, "/priorities/pri-1");
  try {
    await none.waitFor(() => !!none.container.querySelector("[data-items]"));
    expect(focusedIds(none.container)).toEqual([]);
  } finally {
    await none.unmount();
  }
}, 60_000);

test("the page and the card of a teammate's priority show no write control", async () => {
  answers["priorities:show"] = DETAIL(rows()[3], { corrections: [], correction_pending: false });
  const page = await inRouter(<PriorityPage id="pri-4" />);
  try {
<<<<<<< ours
    await page.waitFor(() => !!page.container.querySelector("[data-milestones]"));
    for (const sel of ["[data-brainstorm-priority]", "[data-row-act]", "[data-milestone-menu]", "[data-session-menu]", "[data-state-action]", "[data-delete-correction]"]) expect(page.container.querySelector(sel)).toBeNull();
||||||| base
    await page.waitFor(() => !!page.container.querySelector("[data-milestones]"));
    for (const sel of ["[data-correct-priority]", "[data-milestone-menu]", "[data-session-menu]", "[data-state-action]", "[data-delete-correction]"]) expect(page.container.querySelector(sel)).toBeNull();
=======
    await page.waitFor(() => !!page.container.querySelector("[data-items]"));
    for (const sel of ["[data-correct-priority]", "[data-session-menu]", "[data-delete-correction]"]) expect(page.container.querySelector(sel)).toBeNull();
>>>>>>> theirs
    // Its title is no rename.
    await act(async () => { page.container.querySelector("h1")!.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })); });
    expect(page.container.querySelector("[data-rename-input]")).toBeNull();
    // Each item shows its state: Sam's session sleeps.
    expect(page.container.querySelector('[data-items] li[data-item="jx7sams"]')!.getAttribute("data-state")).toBe("idle");
  } finally {
    await page.unmount();
  }
  const card = await mount(<PriorityCard row={stored("pri-4")} />);
  try {
    for (const sel of ["[data-session-menu]", "[data-priority-menu]"]) expect(card.container.querySelector(sel)).toBeNull();
  } finally {
    await card.unmount();
  }
}, 60_000);

test("the card: the rank badge, and its open items with their states", async () => {
  const card = await mount(<PriorityCard row={stored("pri-1")} />);
  try {
    expect(card.container.querySelector("[data-rank-mark]")?.textContent).toBe("1");
    const listed = [...card.container.querySelectorAll("[data-priority-items] li[data-item]")].map((li) => `${li.getAttribute("data-item")}:${li.getAttribute("data-state")}`);
    expect(listed).toEqual([`${FEED.short_id}:idle`, "ct-101:unstarted", "ct-102:unstarted"]);
    expect(card.container.querySelector(`li[data-item="ct-101"] a`)!.getAttribute("href")).toBe("/tasks/ct-101");
  } finally {
    await card.unmount();
  }
}, 60_000);

test("the row's correction pending sits by its title, on both layouts", async () => {
  useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-2"), correction_pending: true }] as any, { isDelta: true });
  for (const layout of ["wide", "phone"] as const) {
    const page = await mount(<Live layout={layout} />);
    try {
      expect(block("pri-2").querySelector("[data-priority-head] [data-correction-pending]")).not.toBeNull();
      // The title itself never fades: on hover the actions' own ground covers what is under them.
      expect(block("pri-2").querySelector("[data-head-title]")!.className).not.toMatch(/mask-image/);
    } finally {
      await page.unmount();
    }
  }
}, 60_000);

test("on the desktop list each ⋯ keeps its 24px look and a coarse pointer presses 44px around it", async () => {
  const page = await mount(<Live />);
  try {
    for (const b of [priorityMenu("pri-1"), itemLine("pri-1", FEED.short_id).querySelector(`[data-session-menu="${FEED.short_id}"]`)!]) {
      expect(b.className).toContain("size-6");
      expect(b.className).toContain("[@media(pointer:coarse)]:after:-inset-2.5");
    }
    expect(itemLine("pri-1", FEED.short_id).className).toContain("[@media(pointer:coarse)]:min-h-11");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a refused write takes back only what it painted, keeps a server push that landed meanwhile, and says why", async () => {
  let refuse: (e: Error) => void = () => {};
  (useInboxStore.getState() as any)._setDispatch((action: string, args: unknown[]) => {
    calls.push([action, args]);
    return new Promise((_, reject) => { refuse = reject; });
  });
  toasts.length = 0;
  const page = await mount(<Live />);
  try {
    await choose(priorityMenu("pri-3"), '[data-act="mark-done"]');
    expect(stored("pri-3").status).toBe("done");
    await dispatched("markPriorityDone");
    // A push from the server (a pass, another window) lands on another row before the refusal.
    useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-2"), title: "One ship flow, renamed by the pass" }] as any, { isDelta: true });
    await tick();
    await act(async () => { refuse(new Error("[CONVEX M(dispatch:dispatch)] [Request ID: x] Server Error\nUncaught Error: pri-3 is Sam's priority; only they can change it")); });
    // The receipt's toast is up already: wait for the refusal's.
    await page.waitFor(() => stored("pri-3").status === "active" && !!block("pri-3") && toasts.length > 1);
    expect(stored("pri-2").title).toBe("One ship flow, renamed by the pass");
    expect(block("pri-2").textContent).toContain("One ship flow, renamed by the pass");
    // The check-off's receipt, then why the server refused it.
    expect(toasts).toEqual(["Marked “Cut eval spend” done", "pri-3 is Sam's priority; only they can change it"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a push that changes only a task item's status repaints its line", async () => {
  const page = await mount(<Live />);
  try {
    const status = () => itemLine("pri-3", "ct-301").querySelector("[data-task-status]")!.getAttribute("data-task-status");
    expect(status()).toBe("open");
    const r3 = stored("pri-3");
    await act(async () => { useInboxStore.getState().syncTable("priorities", [{ ...r3, items: r3.items.map((i: any) => ({ ...i, status: "in_review", state: "idle" })) }] as any, { isDelta: true }); });
    await page.waitFor(() => status() === "in_review");
  } finally {
    await page.unmount();
  }
}, 60_000);


test("the row's ⋯ for a sole priority: who placed it, the session verbs, no Merge (nothing to merge into), then Brainstorm and Copy link", async () => {
  useInboxStore.getState().syncTable("priorities", [{ ...rows()[2], rank: 1, ai_rank: 1 }] as any);
  const page = await mount(<Live />);
  try {
    await key(priorityMenu("pri-3"), "Enter");
    const menu = document.querySelector('[role="menu"]')!;
    // What a mouse sees: the touch-only Rename is hidden on a fine pointer.
    const seen = [...menu.children].filter((n) => !n.className.includes("[@media(pointer:fine)]:hidden"))
      .map((n) => (n.getAttribute("role") === "separator" ? "|" : n.getAttribute("data-act") ?? (n.hasAttribute("data-menu-rank-by") ? "rank-by" : "?")));
    expect(seen).toEqual(["rank-by", "snooze", "defer", "stash", "mark-done", "close", "|", "brainstorm", "copy-link"]);
  } finally {
    await page.unmount();
  }
}, 60_000);
