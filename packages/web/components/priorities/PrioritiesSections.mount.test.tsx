// /priorities across every workspace the viewer holds (lib/prioritySections,
// components/priorities/PrioritySections and PrioritiesToolbar), mounted in
// jsdom over the shared list fixtures. Proves: a section per workspace, the
// active one first, then by name; a Workspace option in the Filter menu per
// workspace that hides its section and is kept in the viewer's ui prefs; the
// header count over the sections shown; Group by's four groupings (None: one
// headingless list, faces on rows) and where drag to rank works; Compact (in
// View options) folds every priority to its head; and a teammate's priority
// reads like the viewer's own: ranks, faces, and Start on its milestones.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesSections.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { useInboxStore } = await import("../../store/inboxStore");
const { default: PrioritiesPage } = await import("./PrioritiesPage");
const { ThemeContext } = await import("../ThemeProvider");
const { HISTORY, block, links, listOf, mount, order, row, sess, step, states, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

const OTHER_TEAM = "team-aardvark";
useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: OTHER_TEAM, name: "Aardvark", role: "member", icon: "rocket", features: { priorities: true } },
] as any);

const TEAM = `team:${TEAM_ID}`;
const AARD = `team:${OTHER_TEAM}`;
const PERSONAL = `user:${VIEWER_ID}`;
const mate = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };

// The viewer: two in the active team, one in Aardvark, one personal. Sam: two in the active team, one in Aardvark.
const ROWS = [
  row(1, "Ship the redesign", 1, [step("s1", "Land it", "critical")], { links: [links("s1", [])] }),
  row(2, "Cut eval spend", 2, [step("s1", "Drop the job", "critical")], { links: [links("s1", [])] }),
  row(3, "Union launch", 1, [step("s1", "Pick a date", "critical")], { workspace: AARD, links: [links("s1", [])] }),
  row(4, "Wardrobe", 1, [step("s1", "Shop", "critical")], { workspace: PERSONAL, links: [links("s1", [])] }),
  row(5, "Sharded engine", 1, [step("s1", "Shadow mode", "critical"), step("s2", "Soak", "critical")], {
    ...mate,
    mapped_links: [links("s1", [sess("samwork", "Shadow mode run", "working", 0, { mine: false })]), links("s2", [])],
  }),
  row(6, "Meeting bots", 2, [step("s1", "Room kind", "critical")], { ...mate, mapped_links: [links("s1", [])] }),
  row(7, "Deploy pipeline", 1, [step("s1", "Release lane", "critical")], { ...mate, workspace: AARD, mapped_links: [links("s1", [])] }),
  row(8, "Old thing", null, [step("s1", "Done", "critical", true)], { ...mate, status: "set_aside" }),
];

const setView = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: v } } }));
afterEach(() => setView(undefined));

const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const openMenu = (c: Element, sel: string) => act(async () => { c.querySelector(sel)!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
/** The Filter menu's Workspace options: each workspace's name and whether it is shown. */
const workspaceOptions = () => [...document.querySelectorAll('[data-filter-option^="ws:"]')].map((o) => `${o.querySelector(".truncate")!.textContent}:${o.getAttribute("aria-checked")}`);
const toggleWorkspace = async (c: HTMLElement, key: string) => {
  if (!document.querySelector(`[data-filter-option="ws:${key}"]`)) await openMenu(c, "[data-filter-menu]");
  await press(document.querySelector(`[data-filter-option="ws:${key}"]`)!);
};
// A Group, Sort or View options pick runs after the menu's close (PrioritiesToolbar afterMenuCloses).
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const headings = (c: HTMLElement, attr: string) => [...c.querySelectorAll(`[${attr}] [data-heading-name]`)].map((h) => h.textContent);

test("a section per workspace, the active one first, then by name; the Filter menu's Workspace options hide a section and the choice is kept", async () => {
  const page = await mount(view({ rows: ROWS }));
  try {
    expect(describeFailures(page)).toBe("");
    await openMenu(page.container, "[data-filter-menu]");
    expect(workspaceOptions()).toEqual(["Degrade Co:true", "Aardvark:true", "Personal:true"]);
    expect(headings(page.container, "data-section-heading")).toEqual(["Degrade Co", "Aardvark", "Personal"]);
    // Within a workspace, the viewer first, then each teammate, each in rank order.
    expect(order(page.container)).toEqual(["pri-1", "pri-2", "pri-5", "pri-6", "pri-3", "pri-7", "pri-4"]);
    await toggleWorkspace(page.container, AARD);
    expect(workspaceOptions()).toEqual(["Degrade Co:true", "Aardvark:false", "Personal:true"]);
    expect(page.container.querySelector("[data-filter-face-text]")!.textContent).toBe("Not Aardvark");
    expect(order(page.container)).toEqual(["pri-1", "pri-2", "pri-5", "pri-6", "pri-4"]);
    // Kept as a list of the workspaces turned off, in the ui prefs that follow the viewer to every device, beside the filters and sort.
    expect(useInboxStore.getState().clientState.ui?.priorities_view).toEqual({ hidden: [AARD], filters: { people: [], statuses: [], milestones: [], critical: false, plan: false }, sort: "rank" });
    await toggleWorkspace(page.container, AARD);
    expect(order(page.container)).toContain("pri-3");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a page holding one workspace has no Workspace options and no section heading", async () => {
  const page = await mount(view({ rows: ROWS.filter((r) => r.workspace === TEAM) }));
  try {
    expect(page.container.querySelector("[data-section-heading]")).toBeNull();
    await openMenu(page.container, "[data-filter-menu]");
    expect(document.querySelector("[data-filter-option=\"show:done\"]")).not.toBeNull();
    expect(workspaceOptions()).toEqual([]);
    expect(page.container.querySelector("[data-group-by-picker]")).not.toBeNull();
  } finally {
    await page.unmount();
  }
  // The viewer alone: no Group by either, and no person labels.
  const solo = await mount(view({ rows: ROWS.filter((r) => r.workspace === TEAM && r.mine) }));
  try {
    expect(solo.container.querySelector("[data-group-by-picker], [data-person-label]")).toBeNull();
    await openMenu(solo.container, "[data-priorities-view-options]");
    expect(document.querySelector("[data-compact-toggle]")).not.toBeNull();
  } finally {
    await solo.unmount();
  }
}, 60_000);

test("the header count counts the active priorities, and what a hidden workspace leaves of them", async () => {
  answers["priorities:history"] = HISTORY;
  answers["priorities:list"] = listOf(ROWS);
  const page = await mount(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}><PrioritiesPage /></ThemeContext.Provider>,
  );
  const count = () => page.container.querySelector("[data-cc-page-count]")?.textContent;
  try {
    await page.waitFor(() => !!page.container.querySelector('li[data-priority="pri-7"]'));
    expect(count()).toBe("7");
    await toggleWorkspace(page.container, AARD);
    expect(count()).toBe("5 of 7");
  } finally {
    await page.unmount();
    answers["priorities:list"] = listOf([]);
  }
}, 60_000);

test("Group by: Workspace interleaves by rank with each owner's face; Person then workspace nests; the viewer's own ranks drag in both", async () => {
  const page = await mount(view({ rows: ROWS }));
  const c = page.container;
  try {
    expect(c.querySelector("[data-priorities]")!.getAttribute("data-group-by")).toBe("workspace_person");
    expect(block(c, "pri-1").querySelector("[data-rank-handle]")).not.toBeNull();
    expect(block(c, "pri-5").querySelector("[data-rank-handle]")).toBeNull();
    // Each grouping moves the same row elements: no block mounts afresh.
    const before = ["pri-1", "pri-5", "pri-7"].map((id) => block(c, id));
    const kept = () => ["pri-1", "pri-5", "pri-7"].map((id, i) => block(c, id) === before[i]);

    setView({ group_by: "workspace" });
    await act(async () => {});
    expect(c.querySelector("[data-priorities]")!.getAttribute("data-group-by")).toBe("workspace");
    // All the #1s, then the #2s, the viewer first within a rank.
    expect(order(c)).toEqual(["pri-1", "pri-5", "pri-2", "pri-6", "pri-3", "pri-7", "pri-4"]);
    expect(block(c, "pri-5").querySelector("[data-priority-face] [data-face]")!.getAttribute("data-face")).toBe("Sam Teammate");
    expect(block(c, "pri-1").querySelector("[data-priority-face] [data-face]")!.getAttribute("data-face")).toBe("You");
    expect(block(c, "pri-1").querySelector("[data-rank-handle]")).not.toBeNull();
    expect(block(c, "pri-5").querySelector("[data-rank-handle]")).toBeNull();
    // Its fold heading puts its mark in the rank column, as a section heading does.
    expect(c.querySelector("[data-past-toggle]")!.className).toContain("grid-cols-[20px_minmax(0,1fr)]");
    expect(kept()).toEqual([true, true, true]);

    setView({ group_by: "person_workspace" });
    await act(async () => {});
    expect(headings(c, "data-person-heading")).toEqual(["You", "Sam Teammate"]);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-3", "pri-4", "pri-5", "pri-6", "pri-7"]);
    expect(block(c, "pri-1").querySelector("[data-rank-handle]")).not.toBeNull();
    // Sam's set-aside priority is the last row of his group in the active workspace, folded.
    const fold = c.querySelector(`[data-priority-group="person:user-sam/ws:${TEAM}"] [data-past-toggle]`)!;
    expect(fold.textContent).toBe("Stashed1");
    expect(kept()).toEqual([true, true, true]);
    // The list's items are its priorities: headings are headings (a person's, then a workspace's under it), the fold is neither.
    const list = c.querySelector("[data-priority-list]")!;
    const items = [...list.children].filter((el) => el.tagName === "LI" || el.getAttribute("role") === "listitem");
    expect(items.map((el) => el.getAttribute("data-priority"))).toEqual(order(c).filter((id) => list.querySelector(`:scope > [data-priority="${id}"]`)));
    expect(c.querySelector('[data-person-heading="user-sam"]')!.getAttribute("role")).toBe("heading");
    expect(c.querySelector('[data-person-heading="user-sam"]')!.getAttribute("aria-level")).toBe("2");
    expect(c.querySelector(`[data-workspace-label="${TEAM}"]`)!.getAttribute("aria-level")).toBe("3");
    expect(list.querySelector("[data-past-priorities]")!.getAttribute("role")).toBe("presentation");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Group by None: one list with no headings, every row its owner's face, interleaved by rank; the viewer's own ranks drag", async () => {
  const page = await mount(view({ rows: ROWS }));
  const c = page.container;
  try {
    await openMenu(c, "[data-group-by-picker]");
    await press(document.querySelector('[data-group-by-option="none"]')!);
    await settle();
    expect(useInboxStore.getState().clientState.ui?.priorities_view).toEqual({ group_by: "none" });
    expect(c.querySelector("[data-priorities]")!.getAttribute("data-group-by")).toBe("none");
    expect(c.querySelector("[data-group-by-picker]")!.getAttribute("aria-label")).toBe("Group by: None");
    expect(c.querySelector("[role=heading]")).toBeNull();
    expect(order(c)).toEqual(["pri-1", "pri-3", "pri-4", "pri-5", "pri-7", "pri-2", "pri-6"]);
    expect(block(c, "pri-5").querySelector("[data-priority-face] [data-face]")!.getAttribute("data-face")).toBe("Sam Teammate");
    expect(block(c, "pri-1").querySelector("[data-priority-face] [data-face]")!.getAttribute("data-face")).toBe("You");
    expect(block(c, "pri-1").querySelector("[data-rank-handle]")).not.toBeNull();
    expect(block(c, "pri-5").querySelector("[data-rank-handle]")).toBeNull();
    // No heading to fold: View options has no Collapse all.
    await openMenu(c, "[data-priorities-view-options]");
    expect(document.querySelector("[data-collapse-all]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the Group by field offers Person then workspace only with more than one workspace shown, and None; it keeps the choice", async () => {
  const page = await mount(view({ rows: ROWS }));
  const c = page.container;
  const open = async () => {
    const trigger = c.querySelector("[data-group-by-picker]")!;
    await act(async () => { trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    return [...document.querySelectorAll("[data-group-by-option]")] as HTMLElement[];
  };
  try {
    expect(c.querySelector("[data-group-by-picker]")!.getAttribute("aria-label")).toBe("Group by: Workspace, then person");
    const options = await open();
    expect(options.map((o) => o.getAttribute("data-group-by-option"))).toEqual(["workspace_person", "person_workspace", "workspace", "none"]);
    // Not modal: no scroll lock or pointer block on the body, each of which restyles the whole page (~180ms on a busy account) when it comes and goes.
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
    expect(document.body.style.pointerEvents).toBe("");
    await press(options[2]);
    await settle();
    expect(useInboxStore.getState().clientState.ui?.priorities_view).toEqual({ group_by: "workspace" });
    expect(c.querySelector("[data-group-by-picker]")!.getAttribute("aria-label")).toBe("Group by: Workspace");
  } finally {
    await page.unmount();
  }
  setView({ hidden: [AARD, PERSONAL] });
  const one = await mount(view({ rows: ROWS }));
  try {
    const trigger = one.container.querySelector("[data-group-by-picker]")!;
    await act(async () => { trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect([...document.querySelectorAll("[data-group-by-option]")].map((o) => o.getAttribute("data-group-by-option"))).toEqual(["workspace_person", "workspace", "none"]);
  } finally {
    await one.unmount();
  }
}, 60_000);

const oneLine = (root: Element) => [...root.querySelectorAll("[data-priority-title]")].every((t) => t.className.split(" ").includes("truncate") && !t.className.includes("line-clamp"));

test("Compact folds every priority to one line, in every grouping", async () => {
  const page = await mount(view({ rows: ROWS }));
  const c = page.container;
  // Compact hides drawn milestones and keeps them mounted (PriorityBlock), so off shows the same elements again.
  const shown = () => [...c.querySelectorAll("li[data-milestone]")].filter((li) => !li.closest("[hidden]"));
  try {
    const first = shown()[0];
    expect(first).toBeDefined();
    await openMenu(c, "[data-priorities-view-options]");
    await press(document.querySelector("[data-compact-toggle]")!);
    expect(document.querySelector("[data-compact-toggle]")!.getAttribute("aria-checked")).toBe("true");
    expect(useInboxStore.getState().clientState.ui?.priorities_view).toEqual({ compact: true });
    expect(shown()).toHaveLength(0);
    expect(order(c)).toHaveLength(7);
    // One line per title at every width and pointer: truncated, never wrapping to two.
    expect(oneLine(c)).toBe(true);
    for (const g of ["workspace", "person_workspace"]) {
      setView({ compact: true, group_by: g });
      await act(async () => {});
      expect(shown()).toHaveLength(0);
      expect(order(c)).toHaveLength(7);
      expect(oneLine(c)).toBe(true);
    }
    setView({ compact: false });
    await act(async () => {});
    expect(shown()).toContain(first);
    setView({ compact: true });
    await act(async () => {});
  } finally {
    await page.unmount();
  }
  setView({ compact: true });
  const phone = await mount(view({ rows: ROWS, layout: "phone" }));
  try {
    expect(phone.container.querySelectorAll("[data-priority-title]").length).toBeGreaterThan(0);
    expect(oneLine(phone.container)).toBe(true);
  } finally {
    await phone.unmount();
  }
}, 60_000);

test("a teammate's priority reads like the viewer's own: its rank, its milestones' real states, and Start linked to their milestone", async () => {
  const page = await mount(view({ rows: ROWS }));
  try {
    const b = block(page.container, "pri-5");
    expect(b.querySelector("[data-rank]")!.textContent).toBe("1");
    expect(block(page.container, "pri-6").querySelector("[data-rank]")!.textContent).toBe("2");
    // mapped_links carry their marks: working on one milestone, Start on the other.
    expect(states(b)).toEqual({ s1: "working", s2: "start" });
    const start = new URL(b.querySelector('[data-milestone="s2"] [data-state-action="start"]')!.getAttribute("href")!, "https://app.test");
    const { parseComposeLink } = await import("../../lib/composeLink");
    expect(parseComposeLink(start.searchParams)).toMatchObject({ priority: "pri-5", step: "s2" });
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a teammate's session that asks reads Needs you on their milestone, as the viewer's own would", async () => {
  const asking = row(9, "Referral partners", 1, [step("s1", "Read the backlog", "critical")], {
    ...mate,
    mapped_links: [links("s1", [sess("samask", "Backlog dry run", "needs_you", 1, { mine: false })])],
  });
  const page = await mount(view({ rows: [...ROWS, asking] }));
  try {
    expect(states(block(page.container, "pri-9"))).toEqual({ s1: "needs_you" });
  } finally {
    await page.unmount();
  }
}, 60_000);


test("the session menu on a teammate's milestone: a session the viewer started may leave their priority, and nothing else; a teammate's or a co-owned one has no menu", async () => {
  const theirs = row(10, "Shared grader", 1, [step("s1", "Pair on it", "critical")], {
    ...mate,
    mapped_links: [links("s1", [sess("minesess", "My pairing", "dormant", 1, { started_by_viewer: true }), sess("samsess", "Sam's run", "dormant", 2, { mine: false }), sess("coowned", "Co-owned run", "dormant", 3, { started_by_viewer: false })])],
  });
  const page = await mount(view({ rows: [...ROWS, theirs] }));
  try {
    const b = block(page.container, "pri-10");
    await press(b.querySelector('[data-milestone="s1"] [role=button]')!);
    const menus = [...b.querySelectorAll("[data-session-menu]")].map((m) => m.getAttribute("data-session-menu"));
    expect(menus).toEqual([sess("minesess", "", "dormant", 0).short_id]);
    await act(async () => { b.querySelector("[data-session-menu]")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["not-priority"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("on a phone the first section sits right under the toolbar; later ones space themselves from the one before", async () => {
  const page = await mount(view({ rows: ROWS, layout: "phone" }));
  try {
    // Sections space themselves from each other, never from the toolbar before the first.
    const [first, second] = [...page.container.querySelectorAll("[data-section-heading]")];
    expect(first.className.split(/\s+/)).not.toContain("mt-5");
    expect(second.className.split(/\s+/)).toContain("mt-5");
    expect(first.parentElement!.previousElementSibling?.hasAttribute("data-priorities-toolbar")).toBe(true);
    expect(first.previousElementSibling).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

