// /priorities with its keyboard focus, folds and helping-on strip wired in
// (components/priorities/PrioritiesPage PrioritiesView), mounted in jsdom
// under the real shortcut provider over list fixtures in two workspaces with
// a teammate. Proves: j/k walk priorities and their drawn items in page
// order, a folded heading is one stop that Enter unfolds, Enter on a priority
// opens its page, Escape clears; a fold drops its rows, keeps its count, is
// written to priorities_view.collapsed and survives a re-mount; a heading's
// whole line is one fold button, name then count then its chevron last, the
// name the only part that shrinks, 44px tall under a coarse pointer;
// Collapse all / Expand all from View options; the helping-on strip lists a
// session the viewer started on a teammate's priority and is gone when none;
// the focus survives a push that removes its row and a fold of its group;
// the strip stays when the filters match no priority; a heading inside a
// section counts its active priorities.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesGlance.mount.test.tsx
import { beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
(window as any).HTMLElement.prototype.scrollIntoView ??= function () {};
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { useLocation } = await import("react-router");
const { ShortcutProvider } = await import("../../shortcuts");
const { useInboxStore } = await import("../../store/inboxStore");
const { PrioritiesView } = await import("./PrioritiesPage");
const { HISTORY, mount, order, row, sess, task } = await import("../../test-helpers/prioritiesList");

const OTHER_TEAM = "team-aardvark";
useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: OTHER_TEAM, name: "Aardvark", role: "member", icon: "rocket", features: { priorities: true } },
] as any);
const TEAM = `team:${TEAM_ID}`;
const AARD = `team:${OTHER_TEAM}`;
const sam = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };

// The viewer: two in Degrade Co (the first draws two items, a working session first), one in Aardvark (sleeping). Sam: one in
// Degrade Co with a session the viewer started, working.
const MINE_1 = row(1, "Ship the redesign", 1, [sess("work1", "Redesign work", "working", 0), task("ct-12", "Write the notes", "open", "high")]);
const MINE_2 = row(2, "Cut eval spend", 2, [task("ct-21", "Drop the broker job", "open", "high")]);
const MINE_3 = row(3, "Union launch", 1, [sess("nap1", "Launch prep", "dormant", 3)], { workspace: AARD });
const SAM_5 = row(5, "Sharded engine", 1, [sess("help1", "Shadow mode help", "working", 0, { started_by_viewer: true, mine: true }), task("ct-52", "Soak", "open", "high")], sam);
const ROWS = [MINE_1, MINE_2, MINE_3, SAM_5];

let location = "";
function Probe() {
  const l = useLocation();
  location = l.pathname + l.search;
  return null;
}
let setRows!: (rows: unknown[]) => void;
function Page({ initial }: { initial: unknown[] }) {
  const [rows, set] = React.useState(initial);
  setRows = set;
  return <PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />;
}
const page = (rows: unknown[] = ROWS) => mount(<ShortcutProvider><Probe /><Page initial={rows} /></ShortcutProvider>);

const pref = () => useInboxStore.getState().clientState.ui?.priorities_view;
// Everyone shown unless `v` names filters: filters never chosen show only the viewer's own.
const setPref = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: { filters: { people: [] }, ...v } } } }));
beforeEach(() => setPref(undefined));

const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });
async function press(key: string) {
  await act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
}
const focusedKeys = (c: Element) => [...c.querySelectorAll("[data-kb-focus]")].map((e) => e.getAttribute("data-kb-focus"));
const heading = (c: Element, key: string) => c.querySelector(`[role=heading][data-section="${key}"], [role=heading][data-workspace-label="${key}"], [role=heading][data-person-label="${key}"]`) as HTMLElement;
const chevron = (h: Element) => h.querySelector("[data-fold-toggle]") as HTMLElement;

test("j/k walk priorities and their drawn items in page order; Enter opens a priority; Escape clears", async () => {
  const p = await page();
  const c = p.container;
  try {
    expect(focusedKeys(c)).toEqual([]);
    const walk: string[] = [];
    for (let i = 0; i < 8; i++) { await press("j"); walk.push(focusedKeys(c)[0]!); }
    // Degrade Co (the active workspace): the viewer's two, then Sam's; then Aardvark.
    expect(walk).toEqual(["row:pri-1", "it:pri-1/jx7work", "it:pri-1/ct-12", "row:pri-2", "it:pri-2/ct-21", "row:pri-5", "it:pri-5/jx7help", "it:pri-5/ct-52"]);
    // Exactly one element carries the focus, and it reads as an outline.
    expect(c.querySelectorAll("[data-kb-focus]")).toHaveLength(1);
    expect(c.querySelector("[data-kb-focus]")!.className).toContain("outline");
    await press("j"); await press("j");
    expect(focusedKeys(c)).toEqual(["it:pri-3/jx7nap1"]);
    await press("j"); // the end: it stays
    expect(focusedKeys(c)).toEqual(["it:pri-3/jx7nap1"]);
    for (let i = 0; i < 6; i++) await press("k");
    expect(focusedKeys(c)).toEqual(["row:pri-2"]);
    // A row carries it on its head (an item on its line).
    expect(c.querySelector('[data-kb-focus="row:pri-2"]')!.hasAttribute("data-priority-head")).toBe(true);
    await press("Enter");
    expect(location).toBe("/priorities/pri-2");
    await press("Escape");
    expect(focusedKeys(c)).toEqual([]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("after the sections, j walks the Completed timeline: each entry, then what it left open; Enter opens what it is on", async () => {
  // Completed: its one critical task done; a done low one from days ago, and an open low one it left behind.
  const done = row(4, "Fix laptop load", null, [
    task("ct-41", "Crash fix", "done", "high", { last_active_at: Date.now() - 3_600_000 }),
    task("ct-42", "Old polish", "done", "low", { last_active_at: Date.now() - 2 * 86_400_000 }),
    task("ct-43", "Faster boot", "open", "low"),
  ], { status: "done", done_at: Date.now() - 3_600_000 });
  const p = await page([...ROWS, done]);
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(c.querySelector('[data-timeline-entry="pri-4"]')).not.toBeNull();
    // Folded by default: nothing it left open drawn until its chevron expands it.
    expect(c.querySelector('[data-timeline-entry="pri-4"] [data-item]')).toBeNull();
    await click(c.querySelector('[data-timeline-entry="pri-4"] [data-row-act="expand"]'));
    // Only the open low task is drawn under it, quiet: no toggle, and nothing done or critical.
    expect([...c.querySelectorAll('[data-timeline-entry="pri-4"] [data-item]')].map((e) => [e.getAttribute("data-item"), e.hasAttribute("data-quiet")])).toEqual([["ct-43", true]]);
    expect(c.querySelector("[data-timeline-critical]")).toBeNull();
    for (let i = 0; i < 10; i++) await press("j");
    expect(focusedKeys(c)).toEqual(["it:pri-3/jx7nap1"]);
    await press("j");
    expect(focusedKeys(c)).toEqual(["row:pri-4"]);
    // The entry's head carries the focus, inside the timeline.
    expect(c.querySelector('[data-kb-focus="row:pri-4"]')!.closest("[data-timeline-entry]")).not.toBeNull();
    const walk: string[] = [];
    for (let i = 0; i < 2; i++) { await press("j"); walk.push(focusedKeys(c)[0]!); }
    expect(walk).toEqual(["it:pri-4/ct-43", "it:pri-4/ct-43"]);
    await press("Enter");
    expect(location).toBe("/tasks/ct-43");
    await press("k");
    expect(focusedKeys(c)).toEqual(["row:pri-4"]);
    await press("Enter");
    expect(location).toBe("/priorities/pri-4");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("ungrouped across workspaces, each line ends flush right in its numbers, with its workspace's mark just left of them", async () => {
  setPref({ group_by: "none" });
  const done = row(4, "Fix laptop load", null, [task("ct-43", "Faster boot", "open", "low")], { status: "done", done_at: Date.now() - 3_600_000, workspace: AARD });
  const p = await page([...ROWS, done]);
  const c = p.container;
  try {
    // A row's head: its mark, then its day strip last.
    const end = c.querySelector('[data-priority="pri-3"] [data-head-end]')!;
    expect([...end.children].map((e) => e.hasAttribute("data-head-mark") ? "mark" : e.matches("[data-day-strip], :has([data-day-strip])") ? "strip" : "?")).toEqual(["mark", "strip"]);
    // An item line: its age ends the title's line, pushed flush right.
    const meta = c.querySelector('li[data-item="jx7nap1"] [data-item-meta]')!;
    expect(meta.parentElement!.lastElementChild).toBe(meta);
    expect(meta.className).toContain("ml-auto");
    // A completed entry: its mark, then its days last.
    const tail = c.querySelector('[data-timeline-entry="pri-4"] [data-timeline-end]')!;
    expect([...tail.children].map((e) => e.hasAttribute("data-timeline-workspace") ? "mark" : e.hasAttribute("data-timeline-days") ? "days" : "?")).toEqual(["mark", "days"]);
    expect(tail.querySelector("[data-timeline-workspace]")!.getAttribute("title")).toBe("Aardvark");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("one workspace shown: no workspace marks anywhere", async () => {
  const p = await page([MINE_1, MINE_2]);
  try {
    expect(p.container.querySelector("[data-head-mark], [data-timeline-workspace]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a folded heading is one stop, and Enter on it unfolds it", async () => {
  setPref({ collapsed: [`ws:${AARD}`] });
  const p = await page();
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5"]);
    for (let i = 0; i < 9; i++) await press("j");
    expect(focusedKeys(c)).toEqual([`head:ws:${AARD}`]);
    const h = heading(c, AARD);
    expect(h.getAttribute("data-kb-focus")).toBe(`head:ws:${AARD}`);
    await press("Enter");
    expect(pref()?.collapsed).toEqual([]);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    // What the unfold revealed takes the focus.
    expect(focusedKeys(c)).toEqual(["row:pri-3"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a fold drops its rows, keeps its count, is remembered and survives a re-mount", async () => {
  const p = await page();
  const c = p.container;
  try {
    const h = heading(c, TEAM);
    expect(chevron(h).getAttribute("aria-expanded")).toBe("true");
    await click(chevron(h));
    expect(pref()?.collapsed).toEqual([`ws:${TEAM}`]);
    expect(order(c)).toEqual(["pri-3"]);
    const folded = heading(c, TEAM);
    expect(folded.hasAttribute("data-folded")).toBe(true);
    expect(chevron(folded).getAttribute("aria-expanded")).toBe("false");
    // Its count stays.
    expect(folded.querySelector("[data-heading-count]")!.textContent).toBe("3");
    // Its person groups are folded away with it.
    expect(c.querySelectorAll(`[data-person-label="${VIEWER_ID}"]`)).toHaveLength(1);
    expect(c.querySelector('[data-person-label="user-sam"]')).toBeNull();
  } finally {
    await p.unmount();
  }
  const again = await page();
  try {
    expect(order(again.container)).toEqual(["pri-3"]);
    // The name is part of the fold button: a press on it unfolds.
    await click(heading(again.container, TEAM).querySelector("[data-heading-name]"));
    expect(pref()?.collapsed).toEqual([]);
    expect(order(again.container)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await again.unmount();
  }
}, 60_000);

test("a heading's whole line is one fold button: its name, its count, then its chevron last; only the name shrinks", async () => {
  const p = await page();
  const c = p.container;
  try {
    const h = () => c.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"]`)!;
    const button = chevron(h());
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("aria-label")).toBe("Collapse You");
    expect(button.querySelector("[data-heading-name]")!.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    expect(button.querySelector("[data-heading-count]")!.className.split(/\s+/)).toContain("shrink-0");
    expect(button.lastElementChild!.tagName.toLowerCase()).toBe("svg");
    expect(c.querySelector("[data-fold-summary], [data-state-counts]")).toBeNull();
    await click(button);
    expect(pref()?.collapsed).toEqual([`ws:${TEAM}/person:${VIEWER_ID}`]);
    expect(order(c)).toEqual(["pri-5", "pri-3"]);
    expect(chevron(h()).getAttribute("aria-label")).toBe("Expand You");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a heading inside a section counts its active priorities, open and folded, in both nested groupings", async () => {
  const countOf = (h: Element) => h.querySelector("[data-heading-count]")?.textContent;
  const p = await page();
  const c = p.container;
  try {
    // Workspace, then person: the viewer has two in Degrade Co, Sam one.
    const me = () => c.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"]`)!;
    expect(countOf(me())).toBe("2");
    expect(countOf(c.querySelector('[role=heading][data-person-label="user-sam"]')!)).toBe("1");
    await click(chevron(me()));
    expect(me().hasAttribute("data-folded")).toBe(true);
    expect(countOf(me())).toBe("2");
  } finally {
    await p.unmount();
  }
  setPref({ group_by: "person_workspace" });
  const q = await page();
  try {
    // Person, then workspace: the viewer's Degrade Co two, Aardvark one; Sam's Degrade Co one.
    const labels = [...q.container.querySelectorAll("[role=heading][data-workspace-label]")].map((h) => [h.getAttribute("data-workspace-label"), countOf(h)]);
    expect(labels).toEqual([[TEAM, "2"], [AARD, "1"], [TEAM, "1"]]);
  } finally {
    await q.unmount();
  }
}, 60_000);

test("under a coarse pointer each heading's fold button is 44px tall, with no overhanging touch area", async () => {
  const p = await page();
  try {
    const targets = [...p.container.querySelectorAll("[role=heading] [data-fold-toggle]")];
    expect(targets.length).toBeGreaterThan(1);
    for (const t of targets) {
      const cls = t.className.split(/\s+/);
      expect(cls).toContain("[@media(pointer:coarse)]:min-h-11");
      // TOUCH_AREA's ::after overhang is what made neighbours overlap.
      expect(cls.some((c) => c.includes(":after:"))).toBe(false);
    }
  } finally {
    await p.unmount();
  }
}, 60_000);

const openViewOptions = (c: Element) => act(async () => { c.querySelector("[data-priorities-view-options]")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
// A View options pick runs after the menu's close (PrioritiesToolbar afterMenuCloses).
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

test("Collapse all (in View options) folds every heading drawn; Expand all opens them again", async () => {
  const p = await page();
  const c = p.container;
  try {
    const button = () => document.querySelector("[data-collapse-all]") as HTMLElement;
    await openViewOptions(c);
    expect(button().textContent).toBe("Collapse all");
    await click(button());
    await settle();
    expect(new Set(pref()?.collapsed)).toEqual(new Set([`ws:${TEAM}`, `ws:${TEAM}/person:${VIEWER_ID}`, `ws:${TEAM}/person:user-sam`, `ws:${AARD}`, `ws:${AARD}/person:${VIEWER_ID}`]));
    expect(order(c)).toEqual([]);
    expect(c.querySelectorAll("[role=heading][data-folded]")).toHaveLength(2);
    await openViewOptions(c);
    expect(button().textContent).toBe("Expand all");
    await click(button());
    await settle();
    expect(pref()?.collapsed).toEqual([]);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("View options: the last week's Completed entries start open, Expand completed opens every one (a chevron still folds one), Show completed off drops the timeline and its stops", async () => {
  const done = row(4, "Fix laptop load", null, [task("ct-43", "Faster boot", "open", "low")], { status: "done", done_at: Date.now() - 3_600_000 });
  const old = row(7, "Old cleanup", null, [task("ct-71", "Sweep logs", "open", "low")], { status: "done", done_at: Date.now() - 20 * 86_400_000 });
  const p = await page([...ROWS, done, old]);
  const c = p.container;
  const itemsOf = (id: string) => c.querySelectorAll(`[data-timeline-entry="${id}"] [data-item]`).length;
  const entryItems = () => itemsOf("pri-4");
  // A checkbox pick keeps the menu open (onSelect preventDefault), so open it only when it is closed.
  const pick = async (sel: string) => { if (!document.querySelector("[data-compact-toggle]")) await openViewOptions(c); await click(document.querySelector(sel)); await settle(); };
  try {
    expect(c.querySelector("[data-priorities-view-options] [data-off-default]")).toBeNull();
    expect([entryItems(), itemsOf("pri-7")]).toEqual([1, 0]);
    await openViewOptions(c);
    expect(document.querySelector("[data-show-completed]")!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector("[data-expand-recent]")!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector("[data-expand-completed]")!.getAttribute("aria-checked")).toBe("false");
    await pick("[data-expand-recent]");
    expect([pref()?.recent_open, entryItems(), itemsOf("pri-7")]).toEqual([false, 0, 0]);
    expect(c.querySelector("[data-priorities-view-options] [data-off-default]")).not.toBeNull();
    await pick("[data-expand-completed]");
    expect([pref()?.completed_open, entryItems(), itemsOf("pri-7")]).toEqual([true, 1, 1]);
    await press("Escape");
    await click(c.querySelector('[data-timeline-entry="pri-4"] [data-row-act="expand"]'));
    expect(entryItems()).toBe(0);
    await pick("[data-expand-completed]");
    expect([pref()?.completed_open, entryItems()]).toEqual([false, 0]);
    await pick("[data-expand-recent]");
    expect([pref()?.recent_open, entryItems(), itemsOf("pri-7")]).toEqual([true, 1, 0]);
    await pick("[data-show-completed]");
    expect(pref()?.show_completed).toBe(false);
    expect(c.querySelector("[data-timeline-entry]")).toBeNull();
    expect(document.querySelector("[data-expand-completed]")).toBeNull();
    await press("Escape");
    // Nothing else matching, the page says completed ones are hidden and offers the option back, not Clear filters.
    setPref({ ...pref(), filters: { people: [], statuses: ["completed"], items: [], critical: false, plan: false } });
    await settle();
    expect(c.textContent).toContain("Completed priorities are hidden");
    expect(c.textContent).not.toContain("Clear filters");
    await click([...c.querySelectorAll("button")].find((b) => b.textContent === "Show completed") ?? null);
    expect(pref()?.show_completed).toBe(true);
    expect(c.querySelector('[data-timeline-entry="pri-4"]')).not.toBeNull();
    await click(c.querySelector("[data-clear-filters]"));
    await pick("[data-show-completed]");
    await press("Escape");
    for (let i = 0; i < 12; i++) await press("j");
    expect(focusedKeys(c)[0]).not.toMatch(/pri-4/);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("no heading drawn: no Collapse all", async () => {
  const p = await page([MINE_1, MINE_2]);
  try {
    expect(p.container.querySelector("[role=heading]")).toBeNull();
    await openViewOptions(p.container);
    expect(document.querySelector("[data-compact-toggle]")).not.toBeNull();
    expect(document.querySelector("[data-collapse-all]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("helping on lists a session the viewer started on a teammate's priority, and is gone when there is none", async () => {
  const p = await page();
  try {
    const strip = p.container.querySelector("[data-helping-on]")!;
    expect(strip).not.toBeNull();
    const items = [...strip.querySelectorAll("[data-helping-item]")];
    expect(items).toHaveLength(1);
    expect(items[0].getAttribute("aria-label")).toBe("Sharded engine — Shadow mode help — Working");
    // Above the sections, below the toolbar.
    const list = p.container.querySelector("[data-priority-list]")!;
    expect(strip.compareDocumentPosition(list) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    await p.unmount();
  }
  const none = await page([MINE_1, MINE_2, MINE_3, row(5, "Sharded engine", 1, [sess("help1", "Sam's own", "working", 0, { mine: false, started_by_viewer: false }), task("ct-52", "Soak", "open", "high")], sam)]);
  try {
    expect(none.container.querySelector("[data-helping-on]")).toBeNull();
  } finally {
    await none.unmount();
  }
}, 60_000);

test("the focus survives a push that removes its row, and a fold of its group moves it to the folded heading", async () => {
  const p = await page();
  const c = p.container;
  try {
    for (let i = 0; i < 4; i++) await press("j");
    expect(focusedKeys(c)).toEqual(["row:pri-2"]);
    // pri-2 goes: the focus takes the next stop.
    await act(async () => { setRows([MINE_1, MINE_3, SAM_5]); });
    expect(focusedKeys(c)).toEqual(["row:pri-5"]);
    await press("j");
    expect(focusedKeys(c)).toEqual(["it:pri-5/jx7help"]);
    expect(c.querySelector('[data-kb-focus="it:pri-5/jx7help"]')!.getAttribute("data-item")).toBe("jx7help");
    // Sam's group folds: the focus lands on its heading.
    await click(chevron(c.querySelector('[role=heading][data-person-label="user-sam"]')!));
    expect(focusedKeys(c)).toEqual([`head:ws:${TEAM}/person:user-sam`]);
    await press("k");
    expect(focusedKeys(c)).toEqual(["it:pri-1/ct-12"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("helping on stays when the filters match no priority: it reads only the hidden workspaces", async () => {
  setPref({ filters: { people: ["user-nobody"], statuses: [], items: [], critical: false, plan: false } });
  const p = await page();
  try {
    expect(order(p.container)).toEqual([]);
    expect(p.container.textContent).toContain("No priorities match");
    expect(p.container.querySelectorAll("[data-helping-item]")).toHaveLength(1);
  } finally {
    await p.unmount();
  }
}, 60_000);
