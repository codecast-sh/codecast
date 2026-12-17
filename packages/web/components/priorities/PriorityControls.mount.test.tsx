// The person's controls over their priorities, mounted in jsdom over the
// store (the list reads the `priorities` collection, the page its detail) with
// the store's dispatch captured. Proves, per control, that the press paints at
// once and rides dispatch to the override of the same name
// (convex/dispatch.ts): the row's hover actions (New session, Pass to…
// behind its review, Mark done, Close) and ⋯ (Snooze, Stash, Mark done, Close, Restore, Merge into… behind its review, New session), the
// Sleeping fold and its wake, the timeline's ✕ and Hide, a drag of the rank,
// and the page's New session and correction delete. The page draws every item in one list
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
const { priorityInStore, withHomeItems } = await import("../../lib/priorityDetail");
const { DAY, FEED, Live, MATE, NOW, VIEWER_ID, acts, block, calls, choose, counts, days, dispatched, fixtureId, item, itemLine, key, lastCompose, mount, openPast, openSub, press, priorityMenu, ranks, row, rowAct, rows, sess, setView, stored, task, tick, typeInto, resetPriorities } = await import("../../test-helpers/priorityControls");
beforeEach(() => { resetPriorities(); setView(undefined); });
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());


test("the row's ⋯ says who placed it and offers no Move up, down or to, nor Defer", async () => {
  const page = await mount(<Live />);
  try {
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    await key(priorityMenu("pri-1"), "Enter");
    expect(document.querySelector("[data-menu-rank-by]")?.textContent).toBe("#1 · ranked by AI");
    expect(block("pri-1").querySelector("[data-rank-source]")!.getAttribute("title")).toBe("#1 · ranked by AI. Drag to move, or use the arrow keys.");
    for (const gone of ["move-up", "move-down", "move-to", "correct", "set-aside", "defer"]) expect(item(`[data-act="${gone}"]`)).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("an open row's hover strip is New session, Pass to…, Mark done and Close: Mark done rides the ⋯'s write, Close closes", async () => {
  const page = await mount(<Live />);
  try {
    expect(acts(block("pri-1"))).toEqual(["new-session", "pass", "mark-done", "close"]);
    await press(rowAct("pri-1", "mark-done"));
    await tick();
    expect(block("pri-1")).toBeNull();
    expect(stored("pri-1").status).toBe("done");
    expect(toasts).toContain("Marked “Cam's eval requests flow” done");
    await press(rowAct("pri-2", "close"));
    await tick();
    expect(block("pri-2")).toBeNull();
    expect(await dispatched("closePriority")).toEqual([["pri-2"]]);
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

const PERSONAL = row(7, "Wardrobe", 1, [task("ct-701", "Shop", "open", "high")], { workspace: `user:${VIEWER_ID}` });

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

test("a check-off leaves the active list, and its receipt's Undo (or ⌘Z) brings it back as it was", async () => {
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

test("a priority marked done moves into the Completed timeline, where it stays actionable: its ⋯ and its page, and Restore brings it back to the list", async () => {
  const page = await mount(<Live />);
  const entry = () => document.querySelector('[data-timeline-entry="pri-3"]') as HTMLElement | null;
  try {
    await choose(priorityMenu("pri-3"), '[data-act="mark-done"]');
    // Out of the ranked list and into the timeline, the rest renumbered with no gap.
    expect(block("pri-3")).toBeNull();
    expect(entry()).not.toBeNull();
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-4#1"]);
    // One line: its ⋯, its page, its days. Its one item is on the critical path, so nothing is left over under it.
    expect(entry()!.querySelector('[data-priority-menu="pri-3"]')).not.toBeNull();
    expect(entry()!.querySelector("a[data-priority-title]")!.getAttribute("href")).toBe("/priorities/pri-3");
    expect(entry()!.querySelector("[data-timeline-days]")).not.toBeNull();
    expect(entry()!.querySelector("[data-timeline-meta], [data-timeline-critical], [data-timeline-leftovers]")).toBeNull();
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
    // Its items join the one it merged into, and its counts add.
    expect(stored("pri-2").items.map((i: any) => i.short_id)).toEqual(["ct-201", "ct-202", "ct-301"]);
    expect(stored("pri-2").counts).toEqual({ critical_done: 0, critical_total: 2, finished: 0, in_flight: 0 });
    expect(await dispatched("mergePriority")).toEqual([["pri-3", "pri-2"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Pass to… on a priority from a team not open here reads Loading until its team answers, never that nobody can take it", async () => {
  delete answers["priorities:takers"];
  const page = await mount(<Live />);
  try {
    // The window is on another team, so its roster says nothing about pri-1's people.
    useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: fixtureId("otherteam") } } }) as any);
    await key(rowAct("pri-1", "pass"), "Enter");
    await page.waitFor(() => !!document.querySelector("[data-pass-loading]"));
    expect(document.querySelector("[data-pass-empty]")).toBeNull();
    expect(document.querySelectorAll("[data-pass-to]").length).toBe(0);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Pass to… on the hover strip lists the priority's teammates, asks first, then hands it over and rides passPriority", async () => {
  // Its team's people as the server answers them (priorities.takers): the viewer, its owner, is left out.
  answers["priorities:takers"] = { _id: "pri-1", people: [{ _id: MATE, name: "Sam Teammate", image: null }, { _id: VIEWER_ID, name: "Dana Viewer", image: null }] };
  const page = await mount(<Live />);
  try {
    await key(rowAct("pri-1", "pass"), "Enter");
    await page.waitFor(() => !!document.querySelector("[data-pass-to]"));
    expect([...document.querySelectorAll("[data-pass-to] [data-pass-name]")].map((n) => n.textContent)).toEqual(["Sam Teammate"]);
    await press(item(`[data-pass-to="${MATE}"]`));
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Pass priority"]'));
    // Nothing happened yet: the review stands between the press and the pass.
    expect(stored("pri-1").mine).toBe(true);
    expect(calls.some(([a]) => a === "passPriority")).toBe(false);
    const confirm = [...document.querySelectorAll("[data-switch-review] button")].find((b) => b.textContent?.trim().startsWith("Pass")) as HTMLElement;
    await press(confirm);
    await tick();
    expect(stored("pri-1")).toMatchObject({ mine: false, user_id: MATE, owner: "Sam Teammate", person_pos: null });
    expect(await dispatched("passPriority")).toEqual([["pri-1", { id: MATE, name: "Sam Teammate", image: null }]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a merge paints at once on a page whose items live on its detail, and the list reads that same home", async () => {
  const st = useInboxStore.getState() as any;
  const two = stored("pri-2");
  // pri-2 is past the list's link caps: its row lists none of its tasks, and its open page holds them all.
  st.syncTable("priorities", rows().map((r) => (r.short_id === "pri-2" ? { ...r, items: [], items_partial: true } : r)));
  st.syncTable("priorityDetails", [{ _id: two._id, short_id: "pri-2", corrections: [], shipped_sessions: [], items: two.items }]);
  try {
    void st.mergePriority("pri-3", "pri-2");
    // Before the dispatch settles: the page and the list read one home, painted.
    const now = useInboxStore.getState() as any;
    expect(priorityInStore(now, "pri-2")!.items.map((i) => i.short_id)).toEqual(["ct-201", "ct-202", "ct-301"]);
    expect(withHomeItems(stored("pri-2"), now.priorityDetails, now.tasks).items.map((i) => i.short_id)).toEqual(["ct-201", "ct-202", "ct-301"]);
    // The row's partial items are not a second copy written in step.
    expect(stored("pri-2").items).toEqual([]);
    // The page closes: its items go back to the list row, which the list's own feed keeps fresh.
    st.releasePriorityItems("pri-2");
    expect(useInboxStore.getState().priorityDetails[two._id].items).toBeUndefined();
  } finally {
    st.dropRows("priorityDetails", [two._id]);
  }
});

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

test("New session, on a row's ⋯ and on its hover, opens the docked composer filed under the priority, prefilled to read it", async () => {
  const page = await mount(<Live />);
  try {
    await choose(priorityMenu("pri-2"), '[data-act="new-session"]');
    expect(lastCompose()).toMatchObject({ mode: "dock", start: { priority: "pri-2" } });
    expect(lastCompose()?.text).toContain("new work under pri-2");
    expect(lastCompose()?.text).toContain("cast priorities show pri-2");
    expect(document.querySelector("[data-correct-popover]")).toBeNull();
    useInboxStore.setState({ composes: [] } as any);
    await press(block("pri-2").querySelector('[data-row-act="new-session"]')!);
    expect(lastCompose()).toMatchObject({ mode: "dock", start: { priority: "pri-2" } });
  } finally {
    await page.unmount();
    useInboxStore.setState({ composes: [] } as any);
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
      const actions = head.querySelector("[data-head-actions]")!;
      expect(actions.querySelector('[data-priority-menu="pri-2"]')).not.toBeNull();
      expect(acts(actions)).toEqual(["new-session", "pass", "mark-done", "close"]);
      for (const c of ["absolute", "inset-y-0", "right-0", "pl-10", "opacity-0", "group-hover/head:opacity-100", "bg-[linear-gradient(to_right,transparent,var(--sol-bg)_2.5rem)]"]) expect(actions.className).toContain(`${MOUSE}${c}`);
      // Off a mouse it is in the title's row, shown: none of its classes apply there bare.
      expect(actions.className.split(/\s+/).filter((c) => !c.startsWith(MOUSE))).toEqual(["flex", "shrink-0", "items-center", "gap-0.5"]);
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

test("the page: New session beside ⋯ opens the docked composer; a correction's delete takes it off", async () => {
  answers["priorities:show"] = DETAIL();
  answers["priorities:history"] = { days, lanes: [] };
  const page = await inRouter(<PriorityPage id="pri-2" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-corrections]"));
    expect(page.container.querySelector("[data-correct-priority]")).toBeNull();
    await press(page.container.querySelector("[data-new-session-priority]")!);
    expect(lastCompose()).toMatchObject({ mode: "dock", start: { priority: "pri-2" } });
    expect(lastCompose()?.text).toContain("new work under pri-2");
    const listed = () => [...page.container.querySelectorAll("[data-correction]")].map((n) => n.textContent);
    expect(listed()[0]).toContain("Deploy notes are polish");
    await press(page.container.querySelector(`[data-delete-correction="${fixtureId("corr1")}"]`)!);
    expect(listed().some((t) => t?.includes("Deploy notes are polish"))).toBe(false);
    expect(await dispatched("deletePriorityCorrection")).toEqual([[fixtureId("corr1")]]);
  } finally {
    await page.unmount();
    useInboxStore.setState({ composes: [] } as any);
  }
}, 60_000);

test("the page: its goal whole, every item in one list, none cut to the list's few, and the header's ⋯ holds the priority's controls", async () => {
  const many = Array.from({ length: 7 }, (_, i) => task(`ct-21${i}`, `Task ${i}`, "open", "high"));
  // The page draws the list's row when the list holds it whole (lib/priorityDetail), so both say the same.
  const doneWhen = "A change lands on main with no one watching.\nEvery target deploys itself, and a red one says why.";
  const r2 = row(2, "One simple ship flow", 2, many, { session_run: true, done_when: doneWhen });
  useInboxStore.getState().syncTable("priorities", [r2] as any, { isDelta: true });
  answers["priorities:show"] = DETAIL(r2);
  const page = await inRouter(<PriorityPage id="pri-2" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-items]"));
    expect(page.container.querySelectorAll("[data-items] li[data-item]")).toHaveLength(7);
    expect(page.container.querySelector("[data-items-more]")).toBeNull();
    // Its goal, condition by condition, under a small Goal heading.
    const goal = page.container.querySelector('[data-priority-goal="defined"]')!;
    expect([...goal.querySelectorAll("[data-goal-part]")].map((n) => n.textContent)).toEqual(doneWhen.split("\n"));
    await key(page.container.querySelector('[data-priority-menu="pri-2"]')!, "Enter");
    // Share is the menu's last item: the page has no Share icon of its own.
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["rename", "snooze", "stash", "mark-done", "close", "merge", "new-session", "pass", "copy-link", "share"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the page opened at a session (?session=) highlights its line; a done session's is highlighted in the Completed timeline, which the page never folds", async () => {
  const DONE = sess("olddone", "Shipped the first cut", "done", 30);
  const r1 = row(1, "Cam's eval requests flow", 1, [FEED, task("ct-101", "Work the open eval requests", "open", "high"), DONE]);
  useInboxStore.getState().syncTable("priorities", [r1] as any, { isDelta: true });
  answers["priorities:show"] = DETAIL(r1);
  const focusedIds = (c: HTMLElement) => [...c.querySelectorAll("[data-item][data-focus]")].map((n) => n.getAttribute("data-item"));
  const open = await inRouter(<PriorityPage id="pri-1" />, `/priorities/pri-1?session=${FEED.id}`);
  try {
    await open.waitFor(() => !!open.container.querySelector("[data-items]"));
    expect(focusedIds(open.container)).toEqual([FEED.short_id]);
    // The done one is drawn in the timeline all the same, not highlighted: nothing names it.
    expect(open.container.querySelector(`[data-items-timeline] li[data-item="${DONE.short_id}"]`)!.hasAttribute("data-focus")).toBe(false);
  } finally {
    await open.unmount();
  }
  const done = await inRouter(<PriorityPage id="pri-1" />, `/priorities/pri-1?session=${DONE.id}`);
  try {
    await done.waitFor(() => !!done.container.querySelector("[data-items]"));
    // No fold to open: the page draws it in its timeline.
    expect(done.container.querySelector("[data-items-done]")).toBeNull();
    expect(done.container.querySelector(`[data-items-timeline] li[data-item="${DONE.short_id}"]`)!.hasAttribute("data-focus")).toBe(true);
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

test("History holds the calls that changed the priority, by day among its done items: the quotes, what its session got and told; the call banner's link lights its entry", async () => {
  const DONE = sess("olddone", "Shipped the first cut", "done", 30);
  const r1 = row(1, "Cam's eval requests flow", 1, [FEED, DONE]);
  useInboxStore.getState().syncTable("priorities", [r1] as any, { isDelta: true });
  const quote = (from_seq: number, to_seq: number, speaker: string, text: string) => ({ from_seq, to_seq, speaker, mine: speaker === "Ana", text });
  const entry = {
    call: "cl-9", title: "Weekly sync", at: NOW - 60_000, started: false,
    quotes: [quote(1, 4, "Ana", "Eval requests should land in one place."), quote(5, 5, "Ben", "Agreed."), quote(9, 9, "Ana", "And Cam owns them.")],
    told: { session: "jx7orch", read: true },
    then: [{ kind: "send", session: "jx7wrkr", title: "Eval inbox", text: "Route every eval request into one inbox.", at: NOW - 30_000 }],
  };
  // A priority made from a call's action item (no listener note): no quotes, so it names the call, not lines.
  const made = { call: "cl-4", title: "Planning", at: NOW - 365 * DAY, started: true, quotes: [], told: { session: "jx7orch", read: true }, then: [] };
  answers["priorities:show"] = DETAIL(r1, { calls: [entry, made] });
  const history = (c: HTMLElement) => c.querySelector("[data-items-timeline]")!;
  const plain = await inRouter(<PriorityPage id="pri-1" />, "/priorities/pri-1");
  try {
    await plain.waitFor(() => !!plain.container.querySelector("[data-call-entry]"));
    const call = history(plain.container).querySelector('[data-call-entry="cl-9"]')!;
    expect(call.hasAttribute("data-lit")).toBe(false);
    expect(call.querySelector("[data-call-title]")!.getAttribute("href")).toBe("/calls/cl-9");
    // Two quotes until Show all; each opens the call at its lines.
    expect([...call.querySelectorAll("[data-call-quote]")].map((q) => [q.getAttribute("href"), q.textContent])).toEqual([
      // The owner's own lines read as theirs.
      ["/calls/cl-9?turns=1-4", "YouEval requests should land in one place."],
      ["/calls/cl-9?turns=5-5", "BenAgreed."],
    ]);
    await act(async () => (call.querySelector("[data-call-quotes-toggle]") as HTMLButtonElement).click());
    expect(call.querySelectorAll("[data-call-quote]")).toHaveLength(3);
    expect(call.querySelector("[data-call-told]")!.textContent).toContain("Sent to its session");
    expect(call.querySelector("[data-call-told]")!.textContent).toContain("· read");
    expect(call.querySelector('[data-call-then="send"] [data-call-then-text]')!.textContent).toBe("“Route every eval request into one inbox.”");
    // The newest first: the call came after the done session.
    expect([...history(plain.container).querySelectorAll("[data-call-entry], li[data-item]")].map((n) => n.getAttribute("data-call-entry") ?? n.getAttribute("data-item"))).toEqual(["cl-9", DONE.short_id, "cl-4"]);
    const started = history(plain.container).querySelector('[data-call-entry="cl-4"]')!;
    expect(started.textContent).toContain("Started from the call");
    expect(started.querySelector("[data-call-told]")!.textContent).toContain("started from this call");
    expect(started.querySelector("[data-call-quotes]")).toBeNull();
  } finally {
    await plain.unmount();
  }
  const lit = await inRouter(<PriorityPage id="pri-1" />, "/priorities/pri-1?call=cl-9");
  try {
    await lit.waitFor(() => !!lit.container.querySelector("[data-call-entry]"));
    const call = lit.container.querySelector('[data-call-entry="cl-9"]')!;
    expect(call.hasAttribute("data-lit")).toBe(true);
    // Opened in full.
    expect(call.querySelectorAll("[data-call-quote]")).toHaveLength(3);
  } finally {
    await lit.unmount();
  }
}, 60_000);

test("the page and the card of a teammate's priority show no write control", async () => {
  answers["priorities:show"] = DETAIL(rows()[3], { corrections: [], correction_pending: false });
  const page = await inRouter(<PriorityPage id="pri-4" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-items]"));
    for (const sel of ["[data-new-session-priority]", "[data-row-act]", "[data-delete-correction]"]) expect(page.container.querySelector(sel)).toBeNull();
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
    expect(card.container.querySelector("[data-priority-menu]")).toBeNull();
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
    const b = priorityMenu("pri-1");
    expect(b.className).toContain("size-6");
    expect(b.className).toContain("[@media(pointer:coarse)]:after:-inset-2.5");
    expect(itemLine("pri-1", FEED.short_id).className).toContain("[@media(pointer:coarse)]:min-h-11");
    // A narrow list keeps a line's age: it is the line's last activity.
    expect(itemLine("pri-1", FEED.short_id).querySelector("[data-item-meta]")!.className).not.toContain("hidden");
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


test("the row's ⋯ for a sole priority: who placed it, the session verbs, no Merge (nothing to merge into), then New session and Copy link", async () => {
  useInboxStore.getState().syncTable("priorities", [{ ...rows()[2], rank: 1, ai_rank: 1 }] as any);
  const page = await mount(<Live />);
  try {
    await key(priorityMenu("pri-3"), "Enter");
    const menu = document.querySelector('[role="menu"]')!;
    // What a mouse sees: the touch-only Rename is hidden on a fine pointer.
    const seen = [...menu.children].filter((n) => !n.className.includes("[@media(pointer:fine)]:hidden"))
      .map((n) => (n.getAttribute("role") === "separator" ? "|" : n.getAttribute("data-act") ?? (n.hasAttribute("data-menu-rank-by") ? "rank-by" : "?")));
    expect(seen).toEqual(["rank-by", "snooze", "stash", "mark-done", "close", "|", "new-session", "pass", "copy-link"]);
  } finally {
    await page.unmount();
  }
}, 60_000);
