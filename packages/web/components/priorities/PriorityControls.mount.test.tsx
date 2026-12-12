// The person's controls over their priorities, mounted in jsdom over the
// store (the list reads the `priorities` collection, the page its detail) with
// the store's dispatch captured. Proves, per control, that the press paints at
// once and rides dispatch to the override of the same name
// (convex/dispatch.ts): the row's hover actions and ⋯ (Snooze, Defer, Stash,
// Mark done, Close, Restore, Merge into… behind its review, Brainstorm), each
// milestone's ⋯ (Done, Rename in place, Move to polish, Drop… behind its
// review, Brainstorm), the Sleeping fold and its wake, the timeline's ✕ and
// Hide, a drag of the rank, and the page's Brainstorm and correction delete
// (a session's ⋯ is PrioritySessionMenu.mount.test.tsx). Rank provenance
// reads once per surface. A teammate's priority shows no write control anywhere.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityControls.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

// What a refusal tells the person (the writes report it as a toast).
const toasts: string[] = [];
// The Undo on a check-off's receipt, by the receipt's line.
const undoButtons = new Map<string, () => void>();
const realSonner = { ...(await import("sonner")) };
const fakeToast = Object.assign((m: unknown, o?: { action?: { label: string; onClick: () => void } }) => {
  toasts.push(String(m));
  if (o?.action?.label === "Undo") undoButtons.set(String(m), o.action.onClick);
}, realSonner.toast, { error: (m: unknown) => { toasts.push(String(m)); } });
mock.module("sonner", () => ({ ...realSonner, toast: fakeToast }));
afterAll(() => mock.module("sonner", () => realSonner));

const React = await import("react");
const { act } = React as any;
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { PrioritiesView } = await import("./PrioritiesPage");
const { default: PriorityPage } = await import("./PriorityPage");
const { PriorityCard } = await import("./PriorityRef");
const { usePriorities } = await import("../../hooks/usePriorities");
const { lastDays } = await import("../../lib/priorityList");
const { tickCoarseClocks } = await import("../../hooks/useCoarseNow");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const days = lastDays(10, NOW);
const MATE = fixtureId("teammate");

const step = (key: string, title: string, tier: "critical" | "polish", done = false) => ({ key, title, tier, tier_set_by: "pass", refs: [], done });
const sess = (tag: string, title: string, state: string, extra: Record<string, unknown> = {}) => ({
  short_id: `jx7${tag}`.slice(0, 7), conversation_id: fixtureId(tag), title, state, mine: true, workflow: false, why: ["mapped"], last_active_at: NOW - HOUR, ...extra,
});
const links = (key: string, sessions: unknown[], extra: Record<string, unknown> = {}) => ({ key, sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false, ...extra });
const counts = (steps: any[]) => ({ critical_done: steps.filter((s) => s.tier === "critical" && s.done).length, critical_total: steps.filter((s) => s.tier === "critical").length });
const base = { summary: "", person_pos: null, rank_source: "ai", serves: null, workspace: `team:${TEAM_ID}`, user_id: VIEWER_ID, owner: "Dana Viewer", owner_image: null, mine: true, first_seen_at: NOW - 3 * DAY, last_active_at: NOW, done_at: null, session_count: 1, session_count_more: false, status: "active", status_set_by: "pass", correction_pending: false, plan: null };
const row = (id: number, title: string, rank: number, steps: any[], extra: Record<string, unknown> = {}) => ({
  ...base, _id: fixtureId(`pri${id}`), short_id: `pri-${id}`, title, rank, ai_rank: rank, steps, counts: counts(steps), sessions: [], links: steps.map((s) => links(s.key, [])), ...extra,
});

const FEED = sess("feed01", "Eval feed redesign", "dormant");
const rows = () => [
  row(1, "Cam's eval requests flow", 1, [step("s1", "Work the open eval requests", "critical"), step("s2", "Change request flow design", "critical")], {
    sessions: [{ short_id: FEED.short_id, title: FEED.title, step_key: "s1" }],
    links: [links("s1", [FEED]), links("s2", [])],
  }),
  row(2, "One simple ship flow", 2, [step("s1", "Auto-deploy from main", "critical"), step("p1", "Deploy notes", "polish")]),
  row(3, "Cut eval spend", 3, [step("s1", "Deploy drops the eval job", "critical")]),
  row(4, "Sam's own priority", 1, [step("s1", "Sam's milestone", "critical")], {
    user_id: MATE, owner: "Sam Teammate", mine: false, session_count: 1,
    links: [links("s1", [sess("samses", "Sam's session", "dormant", { mine: false })])],
  }),
  row(5, "An old set-aside one", 0, [step("s1", "Old", "critical")], { status: "set_aside", rank: null, ai_rank: null }),
];

let calls: Array<[string, unknown[]]> = [];
beforeEach(() => {
  calls = [];
  // The stub dispatch never settles a write's locks (lib/dispatchBinding does), so each test starts with none.
  useInboxStore.setState({ pending: {} } as any);
  const st = useInboxStore.getState() as any;
  st._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return null; });
  st.syncTable("priorities", rows());
});
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());

/** The list as /priorities draws it, read from the store so each paint shows. */
function Live({ layout = "wide" }: { layout?: "wide" | "phone" }) {
  const live = usePriorities();
  return <PrioritiesView rows={live} history={{ days, lanes: [] } as any} layout={layout} />;
}
const mount = (node: React.ReactNode) => mountSurface(<MemoryRouter initialEntries={["/priorities"]}>{node}</MemoryRouter>);

const stored = (id: string) => (Object.values(useInboxStore.getState().priorities) as any[]).find((r) => r.short_id === id);
const block = (id: string) => document.querySelector(`li[data-priority="${id}"]`) as HTMLElement;
const line = (id: string, key: string) => block(id).querySelector(`li[data-milestone="${key}"]`) as HTMLElement;
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true })); });
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const item = (sel: string) => document.querySelector(`[role="menuitem"]${sel}`) as HTMLElement;
async function choose(trigger: Element, sel: string) {
  await key(trigger, "Enter");
  const it = item(sel);
  expect(it).not.toBeNull();
  await press(it);
  await tick();
}
async function openSub(trigger: Element, sub: string) {
  await key(trigger, "Enter");
  await press(item(sub));
  await tick();
}
const dispatched = async (name: string) => {
  for (let i = 0; i < 50 && !calls.some(([a]) => a === name); i++) await tick();
  return calls.filter(([a]) => a === name).map(([, args]) => args);
};
const openPast = () => press(document.querySelector("[data-past-toggle]")!);
const openSleeping = () => press(document.querySelector("[data-sleeping-toggle]")!);
const acts = (el: Element) => [...el.querySelectorAll("[data-row-act]")].map((b) => b.getAttribute("data-row-act"));
const rowAct = (id: string, act: string) => block(id).querySelector(`[data-row-act="${act}"]`) as HTMLElement;
/** The last composer opened: its mode and the text it was prefilled with. */
const lastCompose = () => { const c = (useInboxStore.getState() as any).composes.at(-1); return c && { mode: c.mode, text: c.initialQuery as string }; };
const priorityMenu = (id: string) => block(id).querySelector(`[data-priority-menu="${id}"]`)!;
const ranks = () => [...document.querySelectorAll("li[data-priority]")].filter((li) => li.getAttribute("data-status") === "active").map((li) => `${li.getAttribute("data-priority")}#${li.querySelector("[data-rank-source]")?.textContent}`);

async function typeInto(el: HTMLTextAreaElement | HTMLInputElement, text: string) {
  await act(async () => { el.value = text; el.dispatchEvent(new window.Event("input", { bubbles: true })); });
}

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

const setView = (v: Record<string, unknown> | undefined) => useInboxStore.setState((st: any) => ({ clientState: { ...st.clientState, ui: { ...st.clientState.ui, priorities_view: v } } }));
const PERSONAL = row(7, "Wardrobe", 1, [step("s1", "Shop", "critical")], { workspace: `user:${VIEWER_ID}` });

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
    expect(entry.querySelector("[data-closed-pill]")!.textContent).toBe("Closed");
    expect(entry.querySelector("[data-done-pill]")).toBeNull();
    expect(await dispatched("closePriority")).toEqual([["pri-1"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the hover actions follow where a priority stands: open, stashed, sleeping, done; none for a teammate's", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), row(6, "Snoozed for a while", 0, [step("s1", "Later", "critical")], { snoozed_until: NOW + DAY })] as any);
  const page = await mount(<Live />);
  try {
    expect(acts(block("pri-2"))).toEqual(["snooze", "defer", "stash", "close"]);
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
    // A sleeping one's ⋯: Wake now and Close, then Brainstorm and Copy link.
    await key(priorityMenu("pri-6"), "Enter");
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["rename", "restore", "close", "brainstorm", "copy-link"]);
    expect(item('[data-act="restore"]').textContent).toBe("Wake now");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Snooze offers its presets; one puts the priority to sleep in the Sleeping fold at once, the ranks closing over it, and rides snoozePriority", async () => {
  const page = await mount(<Live />);
  try {
    await key(rowAct("pri-2", "snooze"), "Enter");
    expect([...document.querySelectorAll("[data-snooze]")].map((n) => `${n.getAttribute("data-snooze")}:${n.textContent}`)).toEqual(["tomorrow:Tomorrow", "monday:Next Monday", "2w:In 2 weeks", "month:Next month"]);
    const before = Date.now();
    await press(item('[data-snooze="tomorrow"]'));
    await tick();
    const [[id, until]] = await dispatched("snoozePriority") as [[string, number]];
    expect(id).toBe("pri-2");
    const wake = new Date(until);
    expect([wake.getHours(), wake.getMinutes()]).toEqual([9, 0]);
    expect(until - before).toBeGreaterThan(0);
    expect(until - before).toBeLessThan(DAY + 10 * HOUR);
    // Out of the ranked list: the rest renumbered with no gap, the fold holding it.
    expect(block("pri-2")).toBeNull();
    expect(ranks().slice(0, 2)).toEqual(["pri-1#1", "pri-3#2"]);
    const fold = document.querySelector("[data-sleeping-priorities]")!;
    expect(fold.textContent).toContain("Sleeping1");
    await openSleeping();
    expect(block("pri-2").querySelector("[data-wakes]")!.textContent).toMatch(/^Wakes tomorrow 9 AM$/);
    // From the ⋯ too: Snooze… is a submenu of the same presets.
    await openSub(priorityMenu("pri-3"), '[data-act="snooze"]');
    await press(item('[data-snooze="2w"]'));
    await tick();
    expect((await dispatched("snoozePriority")).map(([r]) => r)).toEqual(["pri-2", "pri-3"]);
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

test("a closed priority's ✕ entry hides from the timeline through archivePriority, and the receipt's Undo shows it again", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), row(6, "Abandoned idea", 0, [step("s1", "Try it", "critical")], { status: "done", abandoned: true, status_set_by: "person", done_at: NOW - HOUR, rank: null, ai_rank: null })] as any);
  toasts.length = 0;
  undoButtons.clear();
  const page = await mount(<Live />);
  const entry = () => document.querySelector('[data-timeline-entry="pri-6"]');
  try {
    expect(entry()!.querySelector("[data-timeline-node]")!.getAttribute("data-timeline-node")).toBe("closed");
    const hide = entry()!.querySelector('[data-row-act="hide"]') as HTMLElement;
    // Right-aligned on hover, mouse only, as the row's actions are.
    expect(hide.closest("[data-timeline-actions]")!.className).toContain("ml-auto");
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

test("a check-off leaves the open milestones (or the active list), and its receipt's Undo (or ⌘Z) brings it back as it was", async () => {
  const { performUndo } = await import("../../store/undoStack");
  const page = await mount(<Live />);
  try {
    // A milestone (one of two critical ones): off the row with the done ones (drawn only while Done shows), then back open and the pass's again.
    await choose(line("pri-1", "s1").querySelector('[data-milestone-menu="s1"]')!, '[data-act="step-done"]');
    expect(line("pri-1", "s1")).toBeNull();
    const undoStep = undoButtons.get("Marked “Work the open eval requests” done");
    expect(undoStep).toBeDefined();
    await act(async () => undoStep!());
    expect(line("pri-1", "s1")).not.toBeNull();
    expect(stored("pri-1").steps[0]).toMatchObject({ done: false });
    expect(stored("pri-1").steps[0].done_set_by).toBeUndefined();
    expect(await dispatched("undoPriorityStepDone")).toEqual([["pri-1", "s1", null]]);

    // A priority: gone from the active list into Past, then back at #1 by ⌘Z.
    await choose(priorityMenu("pri-1"), '[data-act="mark-done"]');
    expect(block("pri-1")).toBeNull();
    expect(toasts).toContain("Marked “Cam's eval requests flow” done");
    await act(async () => { performUndo(); });
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    expect([stored("pri-1").status, stored("pri-1").status_set_by]).toEqual(["active", "pass"]);
    expect(await dispatched("undoPriorityDone")).toEqual([["pri-1", { status: "active", ai_rank: 1 }]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("checking off a priority's last critical milestone moves it into the Completed timeline, where it stays actionable; unchecking it there brings it back to its rank on the same paint", async () => {
  const page = await mount(<Live />);
  const entry = () => document.querySelector('[data-timeline-entry="pri-3"]') as HTMLElement | null;
  try {
    await choose(line("pri-3", "s1").querySelector('[data-milestone-menu="s1"]')!, '[data-act="step-done"]');
    // Out of the ranked list and into the timeline, the rest renumbered with no gap.
    expect(block("pri-3")).toBeNull();
    expect(entry()).not.toBeNull();
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-4#1"]);
    expect(entry()!.querySelector("[data-timeline-meta]")!.textContent).toContain("1 critical milestone");
    // Its ⋯ and its page are there; its critical milestones fold behind the meta line.
    expect(entry()!.querySelector('[data-priority-menu="pri-3"]')).not.toBeNull();
    expect(entry()!.querySelector("a[data-priority-title]")!.getAttribute("href")).toBe("/priorities/pri-3");
    expect(entry()!.querySelector('li[data-milestone="s1"]')).toBeNull();
    await press(entry()!.querySelector("[data-timeline-critical]")!);
    const s1 = entry()!.querySelector('li[data-milestone="s1"]') as HTMLElement;
    expect(s1.hasAttribute("data-done")).toBe(true);
    // Undone from its own ⋯: back in the list at #3 in the same act, and gone from the timeline.
    await key(s1.querySelector('[data-milestone-menu="s1"]')!, "Enter");
    expect(item('[data-act="step-done"]').textContent).toBe("Undone");
    await act(async () => { item('[data-act="step-done"]').click(); });
    expect(entry()).toBeNull();
    expect(ranks().slice(0, 3)).toEqual(["pri-1#1", "pri-2#2", "pri-3#3"]);
    expect(await dispatched("setPriorityStepDone")).toEqual([["pri-3", "s1", true], ["pri-3", "s1", false]]);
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
    expect(stored("pri-2").steps.map((s: any) => s.title)).toEqual(["Auto-deploy from main", "Deploy notes", "Deploy drops the eval job"]);
    expect(await dispatched("mergePriority")).toEqual([["pri-3", "pri-2"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Brainstorm, on a row's ⋯ and a milestone's, opens the docked composer prefilled with the priority (or pri-N/sK)", async () => {
  const page = await mount(<Live />);
  try {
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

const DETAIL = (over: Record<string, unknown> = {}) => {
  const r = rows()[1];
  return {
    ...r, steps: r.steps.map((s) => ({ ...s, sessions: [] })), other_sessions: [], correction_pending: true,
    corrections: [{ _id: fixtureId("corr1"), step_key: null, text: "Deploy notes are polish", status: "pending", created_at: NOW - DAY }],
    ...over,
  };
};
const inRouter = (node: React.ReactNode) => mountSurface(<MemoryRouter initialEntries={["/priorities/pri-2"]}>{node}</MemoryRouter>);

test("the page: Brainstorm beside Share opens the docked composer; a correction's delete takes it off", async () => {
  answers["priorities:show"] = DETAIL();
  answers["priorities:history"] = { days, lanes: [] };
  const page = await inRouter(<PriorityPage id="pri-2" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-corrections]"));
    expect(page.container.querySelector("[data-correct-priority]")).toBeNull();
    await press(page.container.querySelector("[data-brainstorm-priority]")!);
    expect(lastCompose()).toMatchObject({ mode: "dock" });
    expect(lastCompose()?.text).toContain("Let's think through pri-2 together.");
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

test("the page: a milestone's ⋯ writes as on the list, and the header's ⋯ holds the priority's controls", async () => {
  answers["priorities:show"] = DETAIL();
  const page = await inRouter(<PriorityPage id="pri-2" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-milestones]"));
    await choose(page.container.querySelector('[data-milestones] [data-milestone-menu="s1"]')!, '[data-act="step-done"]');
    expect(stored("pri-2").steps[0].done).toBe(true);
    // The page draws every milestone in one list: the done one stays, last, still open.
    const s1 = () => page.container.querySelector('[data-milestones] li[data-milestone="s1"]')!;
    expect(s1().getAttribute("data-state")).toBe("done");
    expect(page.container.querySelector("[data-milestones] li[data-milestone]:last-child")).toBe(s1());
    expect(await dispatched("setPriorityStepDone")).toEqual([["pri-2", "s1", true]]);
    // A polish milestone is in the list as it is, marked Polish beside its title, and its ⋯ makes it critical.
    expect(page.container.querySelector('[data-milestones] [data-milestone="p1"] [data-polish]')).not.toBeNull();
    await choose(page.container.querySelector('[data-milestones] [data-milestone-menu="p1"]')!, '[data-act="tier"]');
    expect(page.container.querySelector('[data-milestones] [data-milestone="p1"] [data-polish]')).toBeNull();
    expect(await dispatched("setPriorityStepTier")).toEqual([["pri-2", "p1", "critical"]]);
    await key(page.container.querySelector('[data-priority-menu="pri-2"]')!, "Enter");
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["rename", "snooze", "defer", "stash", "mark-done", "close", "merge", "brainstorm", "copy-link"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the page and the card of a teammate's priority show no write control", async () => {
  answers["priorities:show"] = { ...DETAIL(), ...rows()[3], steps: rows()[3].steps.map((s) => ({ ...s, sessions: [] })), corrections: [], other_sessions: [] };
  const page = await inRouter(<PriorityPage id="pri-4" />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-milestones]"));
    for (const sel of ["[data-brainstorm-priority]", "[data-row-act]", "[data-milestone-menu]", "[data-session-menu]", "[data-state-action]", "[data-delete-correction]"]) expect(page.container.querySelector(sel)).toBeNull();
    // Its title is no rename.
    await act(async () => { page.container.querySelector("h1")!.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })); });
    expect(page.container.querySelector("[data-rename-input]")).toBeNull();
    // Each milestone shows its state: Sam's session sleeps on it.
    expect(page.container.querySelector('[data-milestones] li[data-milestone="s1"]')!.getAttribute("data-state")).toBe("dormant");
  } finally {
    await page.unmount();
  }
  const card = await mount(<PriorityCard row={stored("pri-4")} />);
  try {
    expect(card.container.querySelector("[data-state-action]")).toBeNull();
  } finally {
    await card.unmount();
  }
}, 60_000);

test("the card: the rank badge, and its open milestones with their states", async () => {
  const card = await mount(<PriorityCard row={stored("pri-1")} />);
  try {
    expect(card.container.querySelector("[data-rank-mark]")?.textContent).toBe("1");
    const listed = [...card.container.querySelectorAll("li[data-milestone]")].map((li) => `${li.getAttribute("data-milestone")}:${li.getAttribute("data-state")}`);
    expect(listed).toEqual(["s1:dormant", "s2:start"]);
    expect(card.container.querySelector('[data-state-action="start"]')!.getAttribute("href")).toContain("pri-1");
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
    for (const b of [priorityMenu("pri-1"), line("pri-1", "s1").querySelector('[data-milestone-menu="s1"]')!]) {
      expect(b.className).toContain("size-6");
      expect(b.className).toContain("[@media(pointer:coarse)]:after:-inset-2.5");
    }
    expect(line("pri-1", "s1").querySelector('[role="button"]')!.className).toContain("[@media(pointer:coarse)]:min-h-11");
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
    await choose(line("pri-3", "s1").querySelector('[data-milestone-menu="s1"]')!, '[data-act="step-done"]');
    expect(stored("pri-3").steps[0].done).toBe(true);
    await dispatched("setPriorityStepDone");
    // A push from the server (a pass, another window) lands on another row before the refusal.
    useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-2"), title: "One ship flow, renamed by the pass" }] as any, { isDelta: true });
    await tick();
    await act(async () => { refuse(new Error("[CONVEX M(dispatch:dispatch)] [Request ID: x] Server Error\nUncaught Error: pri-3 is Sam's priority; only they can change it")); });
    // The receipt's toast is up already: wait for the refusal's.
    await page.waitFor(() => stored("pri-3").steps[0].done === false && !!line("pri-3", "s1") && toasts.length > 1);
    expect(stored("pri-3").steps[0].done).toBe(false);
    expect(stored("pri-2").title).toBe("One ship flow, renamed by the pass");
    expect(block("pri-2").textContent).toContain("One ship flow, renamed by the pass");
    // The check-off's receipt, then why the server refused it.
    expect(toasts).toEqual(["Marked “Deploy drops the eval job” done", "pri-3 is Sam's priority; only they can change it"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Looks done? is the owner's button: it marks the milestone done through setPriorityStepDone, and a refusal puts it back", async () => {
  useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-3"), links: [links("s1", [], { looks_done: true })] }] as any, { isDelta: true });
  let refuse: (e: Error) => void = () => {};
  (useInboxStore.getState() as any)._setDispatch((action: string, args: unknown[]) => {
    calls.push([action, args]);
    return new Promise((_, reject) => { refuse = reject; });
  });
  toasts.length = 0;
  const page = await mount(<Live />);
  try {
    const looks = line("pri-3", "s1").querySelector("[data-looks-done]") as HTMLElement;
    expect(looks.tagName).toBe("BUTTON");
    // The press itself is 44px under a coarse pointer; the pill inside is the look.
    for (const c of ["[@media(pointer:coarse)]:min-h-11", "[@media(pointer:coarse)]:min-w-11"]) expect(looks.className).toContain(c);
    expect(looks.querySelector("span")!.className).toContain("rounded-full");
    // A marked line keeps its ⋯ and chevron beside the title on every pointer, so hovering never covers Looks done?.
    expect(line("pri-3", "s1").querySelector("[data-line-tail]")!.className).not.toContain("absolute");
    expect(looks.closest("[data-milestone-marks]")!.parentElement!.className).not.toContain("mask-image");
    await press(looks);
    expect(stored("pri-3").steps[0].done).toBe(true);
    // The press marks it done (its only critical milestone, so the priority leaves for the Completed timeline); it never opens the line.
    expect(block("pri-3")).toBeNull();
    expect(document.querySelector('[data-timeline-entry="pri-3"]')).not.toBeNull();
    expect(document.querySelector("[data-connected]")).toBeNull();
    expect(await dispatched("setPriorityStepDone")).toEqual([["pri-3", "s1", true]]);
    await act(async () => { refuse(new Error("[CONVEX M(dispatch:dispatch)] [Request ID: x] Server Error\nUncaught Error: pri-3 changed under you")); });
    // The receipt's toast is up already: wait for the refusal's.
    await page.waitFor(() => stored("pri-3").steps[0].done === false && toasts.length > 1);
    expect(toasts).toEqual(["Marked “Deploy drops the eval job” done", "pri-3 changed under you"]);
    // Its Undo finds it open already and sends nothing.
    await act(async () => undoButtons.get("Marked “Deploy drops the eval job” done")!());
    expect(calls.some(([a]) => a === "undoPriorityStepDone")).toBe(false);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Drop and Merge count linked sessions the same way, from the links; Drop says the sessions stay on the priority", async () => {
  // pri-1: the feed session on s1 with two more s1 counts but does not carry, and the same session again on s2.
  useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-1"), session_count: 9, links: [links("s1", [FEED], { sessions_more: 2 }), links("s2", [FEED])] }] as any, { isDelta: true });
  const page = await mount(<Live />);
  try {
    await choose(line("pri-1", "s1").querySelector('[data-milestone-menu="s1"]')!, '[data-act="drop"]');
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Drop milestone"]'));
    const drop = document.querySelector('[data-switch-review="Drop milestone"]')!.textContent!;
    expect(drop).toContain("3linked sessions");
    expect(drop).toContain("Stay on the priority, without that milestone");
    // The keyboard hints (esc, ⌘↵) are gone under a coarse pointer.
    const keys = [...document.querySelectorAll("[data-switch-review] [data-switch-keys]")];
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k.className).toContain("[@media(pointer:coarse)]:hidden");
    await press([...document.querySelectorAll("[data-switch-review] button")].find((b) => b.textContent?.trim().startsWith("Cancel")) as HTMLElement);
    await page.waitFor(() => !document.querySelector("[data-switch-review]"));
    await openSub(priorityMenu("pri-1"), '[data-act="merge"]');
    await press(item('[data-merge-into="pri-2"]'));
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Merge priority"]'));
    // The feed session once across both milestones, plus the two s1 does not carry; never the server's session_count.
    expect(document.querySelector('[data-switch-review="Merge priority"]')!.textContent).toContain("3sessions move");
    // The confirm's buttons are 44px under a coarse pointer, as every confirm's are.
    for (const b of document.querySelectorAll("[data-switch-cancel], [data-switch-confirm]")) expect(b.className).toContain("[@media(pointer:coarse)]:h-11");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Merge counts the sessions of one of the viewer's own rows past the list's link budget, from its mapped links", async () => {
  // Past OWN_LINKED the list sends the viewer's own row mapped links only (convex priorityRead listFor).
  const { links: _full, ...rest } = stored("pri-1") as any;
  useInboxStore.setState((st: any) => ({ priorities: { ...st.priorities, [rest._id]: { ...rest, session_count: 9, mapped_links: [links("s1", [FEED], { sessions_more: 2 }), links("s2", [FEED])] } } }));
  const page = await mount(<Live />);
  try {
    expect(stored("pri-1").links).toBeUndefined();
    await openSub(priorityMenu("pri-1"), '[data-act="merge"]');
    await press(item('[data-merge-into="pri-2"]'));
    await page.waitFor(() => !!document.querySelector('[data-switch-review="Merge priority"]'));
    expect(document.querySelector('[data-switch-review="Merge priority"]')!.textContent).toContain("3sessions move");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a push that changes only a milestone's looks done repaints its line", async () => {
  const page = await mount(<Live />);
  try {
    expect(line("pri-3", "s1").querySelector("[data-looks-done]")).toBeNull();
    await act(async () => { useInboxStore.getState().syncTable("priorities", [{ ...stored("pri-3"), links: [links("s1", [], { looks_done: true })] }] as any, { isDelta: true }); });
    await page.waitFor(() => !!line("pri-3", "s1").querySelector("[data-looks-done]"));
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
