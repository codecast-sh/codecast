// /priorities with its keyboard focus, folds, per-person counts and helping-on
// strip wired in (components/priorities/PrioritiesPage PrioritiesView), mounted
// in jsdom under the real shortcut provider over list fixtures in two
// workspaces with a teammate. Proves: j/k walk priorities and their drawn
// milestones in page order, a folded heading is one stop that Enter unfolds,
// Enter on a priority opens its page, Escape clears; a fold drops its rows,
// keeps its count and says what it folds, is written to
// priorities_view.collapsed and survives a re-mount; Collapse all / Expand
// all; each person heading counts their milestones by state and a count
// narrows the list to that person and state; the helping-on strip lists a
// session the viewer started on a teammate's milestone and is gone when none;
// the focus survives a push that removes its row and a fold of its group;
// the strip stays when the filters match no priority; a heading inside a
// section counts its active priorities; a folded heading's summary is cut
// before its name; coarse-pointer targets are 44px boxes that never overlap.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesGlance.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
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
const { HISTORY, links, mount, order, row, sess, step } = await import("../../test-helpers/prioritiesList");

const OTHER_TEAM = "team-aardvark";
useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: OTHER_TEAM, name: "Aardvark", role: "member", icon: "rocket", features: { priorities: true } },
] as any);
const TEAM = `team:${TEAM_ID}`;
const AARD = `team:${OTHER_TEAM}`;
const sam = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };

// The viewer: two in Degrade Co (the first draws two milestones, one working), one in Aardvark (sleeping). Sam: one in Degrade
// Co whose first milestone has a session the viewer started, working.
const MINE_1 = row(1, "Ship the redesign", 1, [step("s1", "Land it", "critical"), step("s2", "Write the notes", "critical")], { links: [links("s1", [sess("work1", "Redesign work", "working", 0)]), links("s2", [])] });
const MINE_2 = row(2, "Cut eval spend", 2, [step("s1", "Drop the broker job", "critical")], { links: [links("s1", [])] });
const MINE_3 = row(3, "Union launch", 1, [step("s1", "Pick a date", "critical")], { workspace: AARD, links: [links("s1", [sess("nap1", "Launch prep", "dormant", 3)])] });
const SAM_5 = row(5, "Sharded engine", 1, [step("s1", "Shadow mode", "critical"), step("s2", "Soak", "critical")], {
  ...sam,
  mapped_links: [links("s1", [sess("help1", "Shadow mode help", "working", 0, { started_by_viewer: true, mine: true })]), links("s2", [])],
});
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
const setPref = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: v } } }));
afterEach(() => setPref(undefined));

const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });
async function press(key: string) {
  await act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
}
const focusedKeys = (c: Element) => [...c.querySelectorAll("[data-kb-focus]")].map((e) => e.getAttribute("data-kb-focus"));
const heading = (c: Element, key: string) => c.querySelector(`[role=heading][data-section="${key}"], [role=heading][data-workspace-label="${key}"], [role=heading][data-person-label="${key}"]`) as HTMLElement;
const chevron = (h: Element) => h.querySelector("[data-fold-toggle]") as HTMLElement;

test("j/k walk priorities and their drawn milestones in page order; Enter opens a priority; Escape clears", async () => {
  const p = await page();
  const c = p.container;
  try {
    expect(focusedKeys(c)).toEqual([]);
    const walk: string[] = [];
    for (let i = 0; i < 8; i++) { await press("j"); walk.push(focusedKeys(c)[0]!); }
    // Degrade Co (the active workspace): the viewer's two, then Sam's; then Aardvark.
    expect(walk).toEqual(["row:pri-1", "ms:pri-1/s1", "ms:pri-1/s2", "row:pri-2", "ms:pri-2/s1", "row:pri-5", "ms:pri-5/s1", "ms:pri-5/s2"]);
    // Exactly one element carries the focus, and it reads as an outline.
    expect(c.querySelectorAll("[data-kb-focus]")).toHaveLength(1);
    expect(c.querySelector("[data-kb-focus]")!.className).toContain("outline");
    await press("j"); await press("j");
    expect(focusedKeys(c)).toEqual(["ms:pri-3/s1"]);
    await press("j"); // the end: it stays
    expect(focusedKeys(c)).toEqual(["ms:pri-3/s1"]);
    for (let i = 0; i < 6; i++) await press("k");
    expect(focusedKeys(c)).toEqual(["row:pri-2"]);
    // A milestone line carries it on its toggle; a row on its head.
    expect(c.querySelector('[data-kb-focus="row:pri-2"]')!.hasAttribute("data-priority-head")).toBe(true);
    await press("Enter");
    expect(location).toBe("/priorities/pri-2");
    await press("Escape");
    expect(focusedKeys(c)).toEqual([]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("after the sections, j walks the Completed timeline: each entry, then the polish it draws open, and a critical list once opened", async () => {
  // Completed: every critical milestone done; one polish open, one done (drawn after the open one).
  const done = row(4, "Fix laptop load", null, [step("s1", "Crash fix", "critical", true, { done_at: Date.now() - 3_600_000 }), step("p2", "Old polish", "polish", true), step("p1", "Faster boot", "polish")], {
    links: [links("s1", []), links("p1", []), links("p2", [])],
  });
  const p = await page([...ROWS, done]);
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(c.querySelector('[data-timeline-entry="pri-4"]')).not.toBeNull();
    for (let i = 0; i < 10; i++) await press("j");
    expect(focusedKeys(c)).toEqual(["ms:pri-3/s1"]);
    const walk: string[] = [];
    for (let i = 0; i < 4; i++) { await press("j"); walk.push(focusedKeys(c)[0]!); }
    expect(walk).toEqual(["row:pri-4", "ms:pri-4/p1", "ms:pri-4/p2", "ms:pri-4/p2"]);
    // The entry's head carries the focus, inside the timeline.
    await press("k"); await press("k");
    expect(c.querySelector('[data-kb-focus="row:pri-4"]')!.closest("[data-timeline-entry]")).not.toBeNull();
    // Opening its critical list makes those milestones stops too, before the polish.
    await click(c.querySelector('[data-timeline-entry="pri-4"] [data-timeline-critical]'));
    await press("j");
    expect(focusedKeys(c)).toEqual(["ms:pri-4/s1"]);
    // Folding the polish takes its milestones out of the walk.
    await click(c.querySelector('[data-timeline-entry="pri-4"] [data-section="polish"]'));
    await press("j");
    expect(focusedKeys(c)).toEqual(["ms:pri-4/s1"]);
    await press("Escape"); await press("k");
    expect(focusedKeys(c)).toEqual(["ms:pri-4/s1"]);
    await press("k"); await press("Enter");
    expect(location).toBe("/priorities/pri-4");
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

test("a fold drops its rows, keeps its count, says what it folds, is remembered and survives a re-mount", async () => {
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
    // Its count stays; its line names its people with their counts, the viewer first.
    expect(folded.textContent).toContain("3");
    expect(folded.querySelector("[data-fold-summary]")!.textContent).toBe("You 2 · Sam 1");
    // Its person groups are folded away with it.
    expect(c.querySelectorAll(`[data-person-label="${VIEWER_ID}"]`)).toHaveLength(1);
    expect(c.querySelector('[data-person-label="user-sam"]')).toBeNull();
  } finally {
    await p.unmount();
  }
  const again = await page();
  try {
    expect(order(again.container)).toEqual(["pri-3"]);
    expect(heading(again.container, TEAM).querySelector("[data-fold-summary]")!.textContent).toBe("You 2 · Sam 1");
    // The name toggles it too.
    await click(heading(again.container, TEAM).querySelector("[data-heading-name]"));
    expect(pref()?.collapsed).toEqual([]);
    expect(order(again.container)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await again.unmount();
  }
}, 60_000);

test("a person group folds to its first titles", async () => {
  const p = await page();
  const c = p.container;
  try {
    const key = `ws:${TEAM}/person:${VIEWER_ID}`;
    await click(chevron(c.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"]`)!));
    expect(pref()?.collapsed).toEqual([key]);
    expect(order(c)).toEqual(["pri-5", "pri-3"]);
    expect(c.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"] [data-fold-summary]`)!.textContent).toBe("#1 Ship the redesign · #2 Cut eval spend");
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

test("a folded heading's summary is cut first: the name, count, chevron and state counts never shrink", async () => {
  setPref({ collapsed: [`ws:${TEAM}/person:${VIEWER_ID}`] });
  const p = await page();
  try {
    const h = p.container.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"]`)!;
    const cls = (sel: string) => (h.querySelector(sel) as HTMLElement).className.split(/\s+/);
    // The name gives way only when it alone overflows: it shrinks (min-w-0), but the summary's basis is 0 so it never squeezes it.
    expect(cls("[data-heading-name]")).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    expect(cls("[data-heading-name]")).not.toContain("flex-1");
    for (const sel of ["[data-heading-count]", "[data-fold-toggle]", "[data-state-counts]"]) expect(cls(sel)).toContain("shrink-0");
    expect(cls("[data-fold-summary]")).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "truncate"]));
    // The summary comes last on the line.
    expect(h.querySelector("[data-fold-summary]")!.parentElement!.lastElementChild!.hasAttribute("data-fold-summary")).toBe(true);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("under a coarse pointer each count and the chevron is a real 44px box, with no overhanging touch area", async () => {
  const p = await page();
  try {
    const h = p.container.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"]`)!;
    const targets = [h.querySelector("[data-fold-toggle]")!, ...h.querySelectorAll("button[data-state-count]")];
    expect(targets.length).toBeGreaterThan(1);
    for (const t of targets) {
      const cls = t.className.split(/\s+/);
      expect(cls).toEqual(expect.arrayContaining(["[@media(pointer:coarse)]:h-11", "[@media(pointer:coarse)]:min-w-11", "[@media(pointer:coarse)]:justify-center"]));
      // TOUCH_AREA's ::after overhang is what made neighbours overlap.
      expect(cls.some((c) => c.includes(":after:"))).toBe(false);
    }
  } finally {
    await p.unmount();
  }
}, 60_000);

test("Collapse all folds every heading drawn; Expand all opens them again", async () => {
  const p = await page();
  const c = p.container;
  try {
    const button = () => c.querySelector("[data-collapse-all]") as HTMLElement;
    expect(button().textContent).toBe("Collapse all");
    await click(button());
    expect(new Set(pref()?.collapsed)).toEqual(new Set([`ws:${TEAM}`, `ws:${TEAM}/person:${VIEWER_ID}`, `ws:${TEAM}/person:user-sam`, `ws:${AARD}`, `ws:${AARD}/person:${VIEWER_ID}`]));
    expect(order(c)).toEqual([]);
    expect(c.querySelectorAll("[role=heading][data-folded]")).toHaveLength(2);
    expect(button().textContent).toBe("Expand all");
    await click(button());
    expect(pref()?.collapsed).toEqual([]);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("no heading drawn: no Collapse all", async () => {
  const p = await page([MINE_1, MINE_2]);
  try {
    expect(p.container.querySelector("[role=heading]")).toBeNull();
    expect(p.container.querySelector("[data-collapse-all]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("each person heading counts their milestones by state; a count narrows the list to that person and state", async () => {
  const p = await page();
  const c = p.container;
  try {
    const counts = (h: Element | null) => Object.fromEntries([...h!.querySelectorAll("[data-state-count]")].map((b) => [b.getAttribute("data-state-count"), b.getAttribute("aria-label")]));
    // The viewer in Degrade Co: pri-1's s1 working (s2 has nobody: not counted). In Aardvark: one sleeping. Sam: one working.
    expect(counts(c.querySelector(`[role=heading][data-person-label="${VIEWER_ID}"]`))).toEqual({ working: "1 working" });
    expect(counts(c.querySelector('[role=heading][data-person-label="user-sam"]'))).toEqual({ working: "1 working" });
    const aard = [...c.querySelectorAll(`[role=heading][data-person-label="${VIEWER_ID}"]`)][1];
    expect(counts(aard)).toEqual({ dormant: "1 sleeping" });
    // Workspace headings carry none.
    expect(heading(c, TEAM).querySelector(":scope > span > [data-state-counts]")).toBeNull();
    await click(c.querySelector('[role=heading][data-person-label="user-sam"] [data-state-count="working"]'));
    expect(location).toContain("person=user-sam");
    expect(order(c)).toEqual(["pri-5"]);
    expect(pref()?.filters).toMatchObject({ people: ["user-sam"], milestones: ["working"] });
  } finally {
    await p.unmount();
  }
}, 60_000);

test("helping on lists a session the viewer started on a teammate's milestone, and is gone when there is none", async () => {
  const p = await page();
  try {
    const strip = p.container.querySelector("[data-helping-on]")!;
    expect(strip).not.toBeNull();
    const items = [...strip.querySelectorAll("[data-helping-item]")];
    expect(items).toHaveLength(1);
    expect(items[0].getAttribute("aria-label")).toBe("Sharded engine — Shadow mode — Shadow mode help — Working");
    // Above the sections, below the toolbar.
    const list = p.container.querySelector("[data-priority-list]")!;
    expect(strip.compareDocumentPosition(list) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    await p.unmount();
  }
  const none = await page([MINE_1, MINE_2, MINE_3, { ...SAM_5, mapped_links: [links("s1", [sess("help1", "Sam's own", "working", 0, { mine: false })]), links("s2", [])] }]);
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
    expect(focusedKeys(c)).toEqual(["ms:pri-5/s1"]);
    // Sam's group folds: the focus lands on its heading.
    await click(chevron(c.querySelector('[role=heading][data-person-label="user-sam"]')!));
    expect(focusedKeys(c)).toEqual([`head:ws:${TEAM}/person:user-sam`]);
    await press("k");
    expect(focusedKeys(c)).toEqual(["ms:pri-1/s2"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("helping on stays when the filters match no priority: it reads only the hidden workspaces", async () => {
  setPref({ filters: { people: ["user-nobody"], statuses: [], milestones: [], critical: false, plan: false } });
  const p = await page();
  try {
    expect(order(p.container)).toEqual([]);
    expect(p.container.textContent).toContain("No priorities match");
    expect(p.container.querySelectorAll("[data-helping-item]")).toHaveLength(1);
  } finally {
    await p.unmount();
  }
}, 60_000);
