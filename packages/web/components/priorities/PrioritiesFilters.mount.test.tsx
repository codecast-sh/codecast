// /priorities' filters and sorts (lib/priorityFilters, hooks/usePriorities
// usePriorityFiltersState, components/priorities/PrioritiesToolbar), mounted
// in jsdom over list fixtures in two workspaces with two teammates. Proves:
// the Filter menu narrows by person, status, milestone state (from the live
// models), open critical milestones, a plan and text, each option with its
// faceted count; pills and Clear all; the two empty states; the address is
// the truth (a link opens its slice and writes no pref, a change rewrites the
// address and the pref, a bare address opens the remembered view and names
// it); the search text reaches the address only after a pause and is never
// remembered; the sorts, with drag only under rank and every rank number the
// owner's; rows keep their elements across filter and sort changes; and the
// header count reads "n of m" while narrowed.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesFilters.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { useLocation } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { SEARCH_ADDRESS_MS } = await import("../../hooks/usePriorities");
const { PL_1075, block, links, mount, order, row, seedNeedsYou, sess, step, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

const OTHER_TEAM = "team-aardvark";
useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: OTHER_TEAM, name: "Aardvark", role: "member", icon: "rocket", features: { priorities: true } },
  { _id: "team-gamma", name: "Gamma", role: "member", features: { priorities: true } },
] as any);
const TEAM = `team:${TEAM_ID}`;
const AARD = `team:${OTHER_TEAM}`;
const GAMMA = "team:team-gamma";
const sam = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };
const kim = { ...sam, user_id: "user-kim", owner: "Kim Teammate" };

// The viewer: two in Degrade Co (one asking them), one in Aardvark (worked on, with a plan), one done (the Completed timeline's). Sam: one.
// Kim: only a set-aside one, so nothing of hers is listed until a status filter asks for it.
const ROWS = [
  row(1, "Ship the redesign", 1, [step("s1", "Land it", "critical"), step("s2", "Write the notes", "critical")], { links: [links("s1", [sess("ask1", "Redesign review", "needs_you", 1)]), links("s2", [])], last_active_at: 10, first_seen_at: 1 }),
  row(2, "Cut eval spend", 2, [step("s1", "Drop the broker job", "critical"), step("p1", "Tidy", "polish")], { links: [links("s1", []), links("p1", [])], last_active_at: 30, first_seen_at: 4 }),
  row(3, "Union launch", 1, [step("s1", "Pick a date", "critical")], { workspace: AARD, plan: PL_1075, links: [links("s1", [sess("work1", "Launch prep", "working", 0)])], last_active_at: 20, first_seen_at: 2 }),
  row(5, "Sharded engine", 1, [step("s1", "Shadow mode", "critical"), step("s2", "Soak", "critical")], { ...sam, mapped_links: [links("s1", []), links("s2", [])], last_active_at: 40, first_seen_at: 3 }),
  row(8, "Old broker thing", null, [step("s1", "Done", "critical", true)], { status: "done", done_at: 5 }),
  row(9, "Parked idea", null, [step("s1", "Think", "critical")], { ...kim, status: "set_aside" }),
];

// What the router holds: the test's address bar.
let location = "";
function Probe() {
  const l = useLocation();
  location = l.pathname + l.search;
  return null;
}
let counted: string | null = null;
const page = (path = "/priorities", over: Record<string, unknown> = {}) => mount(<><Probe />{view({ rows: ROWS, onCount: (c: string | null) => { counted = c; }, ...over })}</>, path);
const pref = () => useInboxStore.getState().clientState.ui?.priorities_view;
const setPref = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: v } } }));
afterEach(() => { setPref(undefined); counted = null; });
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const params = () => Object.fromEntries(new URLSearchParams(location.split("?")[1] ?? ""));
const pills = (c: Element) => [...c.querySelectorAll("[data-filter-pill]")].map((p) => p.getAttribute("data-filter-pill"));
const openMenu = (c: Element, sel: string) => act(async () => { c.querySelector(sel)!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
const option = (id: string) => document.querySelector(`[data-filter-option="${id}"]`) as HTMLElement | null;
const countOf = (id: string) => option(id)?.querySelector("[data-filter-count]")?.textContent;
const ranks = (c: Element) => Object.fromEntries([...c.querySelectorAll("li[data-priority]")].map((li) => [li.getAttribute("data-priority"), li.querySelector("[data-rank]")?.getAttribute("data-rank") ?? ""]));
const typeInto = (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const pause = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

test("person: each option counts what it would list; a person with nothing listed is left out until picked", async () => {
  const p = await page();
  const c = p.container;
  try {
    await openMenu(c, "[data-filter-menu]");
    expect([countOf(`person:${VIEWER_ID}`), countOf("person:user-sam"), option("person:user-kim")]).toEqual(["3", "1", null]);
    expect([countOf(`ws:${TEAM}`), countOf(`ws:${AARD}`), countOf("status:active"), countOf("status:completed"), countOf("status:set_aside")]).toEqual(["3", "1", "4", "1", "1"]);
    await press(option("person:user-sam")!);
    expect(order(c)).toEqual(["pri-5"]);
    expect(pills(c)).toEqual(["person:user-sam"]);
    expect(c.querySelector('[data-filter-pill="person:user-sam"]')!.textContent).toBe("Sam Teammate");
    expect(params()).toEqual({ person: "user-sam" });
    expect(pref()).toMatchObject({ filters: { people: ["user-sam"] }, sort: "rank" });
    // A change that leaves the workspaces alone leaves the pref's hidden alone.
    expect(pref()).not.toHaveProperty("hidden");
    // Its own facet still counts everyone; the others count Sam's.
    expect([countOf(`person:${VIEWER_ID}`), countOf("status:active"), countOf("status:completed")]).toEqual(["3", "1", "0"]);
    expect(counted).toBe("1 of 4");
    // Kim appears once a status filter lists her row.
    await press(option("status:set_aside")!);
    expect(countOf("person:user-kim")).toBe("1");
    // The pill takes its filter off.
    await press(c.querySelector('[data-filter-pill="person:user-sam"] button')!);
    expect(order(c)).toEqual(["pri-9"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a status filter lists its rows in place of the fold; drag is not offered and the rank numbers stay the owner's; the timeline shows only with Completed", async () => {
  const p = await page();
  const c = p.container;
  const entries = () => [...c.querySelectorAll("[data-timeline-entry]")].map((e) => e.getAttribute("data-timeline-entry"));
  try {
    expect(c.querySelector("[data-past-toggle]")).not.toBeNull();
    expect(c.querySelector('[data-rank-handle="pri-1"]')).not.toBeNull();
    expect(entries()).toEqual(["pri-8"]);
    await openMenu(c, "[data-filter-menu]");
    await press(option("status:active")!);
    expect(entries()).toEqual([]);
    await press(option("status:completed")!);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(entries()).toEqual(["pri-8"]);
    expect(c.querySelector("[data-past-toggle]")).toBeNull();
    expect(c.querySelector("[data-rank-handle]")).toBeNull();
    expect(ranks(c)).toEqual({ "pri-1": "1", "pri-2": "2", "pri-5": "1", "pri-3": "1" });
    expect(params()).toEqual({ status: "active,completed" });
    // Completed alone: no section lists anything, and the timeline is the page.
    await press(option("status:active")!);
    expect(order(c)).toEqual([]);
    expect(entries()).toEqual(["pri-8"]);
    expect(c.textContent).not.toContain("No priorities match");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("milestone state comes from the live models; milestones outside it are dimmed", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page();
  const c = p.container;
  try {
    await openMenu(c, "[data-filter-menu]");
    // Nobody on it: pri-1's notes, pri-2's polish and both of Sam's (a teammate's open milestone can be started too).
    expect([countOf("ms:needs_you"), countOf("ms:working"), countOf("ms:start"), countOf("ms:dormant")]).toEqual(["1", "1", "3", "0"]);
    await press(option("ms:needs_you")!);
    expect(order(c)).toEqual(["pri-1"]);
    expect([...block(c, "pri-1").querySelectorAll("li[data-milestone]")].map((m) => `${m.getAttribute("data-milestone")}:${m.hasAttribute("data-dimmed")}`)).toEqual(["s1:false", "s2:true"]);
    await press(option("ms:working")!);
    expect(order(c)).toEqual(["pri-1", "pri-3"]);
    expect(pills(c)).toEqual(["ms:needs_you", "ms:working"]);
  } finally {
    await p.unmount();
    unseed();
  }
}, 60_000);

test("open critical milestones and a plan", async () => {
  const p = await page();
  const c = p.container;
  try {
    await openMenu(c, "[data-filter-menu]");
    expect([countOf("critical"), countOf("plan")]).toEqual(["4", "1"]);
    await press(option("critical")!);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    await press(option("plan")!);
    expect(order(c)).toEqual(["pri-3"]);
    expect(params()).toEqual({ critical: "1", plan: "1" });
    expect(pills(c)).toEqual(["critical", "plan"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("search: titles and milestone titles; the address follows after a pause, the pref never; Escape clears, then leaves", async () => {
  setPref({ group_by: "workspace_person" });
  const p = await page();
  const c = p.container;
  const box = c.querySelector("[data-priorities-search]") as HTMLInputElement;
  try {
    box.focus();
    await typeInto(box, "broker");
    // The open match is listed; the done one is in the Completed timeline below.
    expect(order(c)).toEqual(["pri-2"]);
    expect([...c.querySelectorAll("[data-timeline-entry]")].map((e) => e.getAttribute("data-timeline-entry"))).toEqual(["pri-8"]);
    expect(counted).toBe("1 of 4");
    expect(c.querySelector("[data-clear-filters]")).not.toBeNull();
    expect(params()).toEqual({});
    await pause(SEARCH_ADDRESS_MS + 50);
    expect(params()).toEqual({ q: "broker" });
    expect(pref()).toEqual({ group_by: "workspace_person" });
    await act(async () => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(box.value).toBe("");
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(document.activeElement).toBe(box);
    await act(async () => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.activeElement).not.toBe(box);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("Clear all clears every facet, the text and the hidden workspaces, and keeps the sort", async () => {
  const p = await page(`/priorities?person=user-sam&hide=${encodeURIComponent(AARD)}&q=engine&sort=recent&critical=1`);
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-5"]);
    expect((c.querySelector("[data-priorities-search]") as HTMLInputElement).value).toBe("engine");
    await press(c.querySelector("[data-clear-filters]")!);
    expect(params()).toEqual({ sort: "recent" });
    expect((c.querySelector("[data-priorities-search]") as HTMLInputElement).value).toBe("");
    // Recent activity within each group: Degrade Co (the viewer's, then Sam's), then Aardvark.
    expect(order(c)).toEqual(["pri-2", "pri-1", "pri-5", "pri-3"]);
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    expect(pref()).toEqual({ filters: { people: [], statuses: [], milestones: [], critical: false, plan: false }, sort: "recent", hidden: [] });
    expect(counted).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("empty states: nothing matches, and every workspace hidden, each with its way back", async () => {
  const p = await page("/priorities?q=kubernetes");
  try {
    expect(p.container.textContent).toContain("No priorities match");
    await press([...p.container.querySelectorAll("button")].find((b) => b.textContent === "Clear filters")!);
    expect(order(p.container)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await p.unmount();
  }
  const hidden = await page(`/priorities?hide=${encodeURIComponent(`${TEAM},${AARD}`)}`);
  try {
    expect(hidden.container.textContent).toContain("Every workspace is hidden");
    expect(hidden.container.textContent).not.toContain("No priorities match");
    await press([...hidden.container.querySelectorAll("button")].find((b) => b.textContent === "Show all")!);
    expect(order(hidden.container)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(params()).toEqual({});
  } finally {
    await hidden.unmount();
  }
}, 60_000);

test("sorts: each orders within its group, drag only under rank, rank numbers unchanged, rows keep their elements", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page();
  const c = p.container;
  try {
    const rankBy = ranks(c);
    const before = new Map(["pri-1", "pri-2", "pri-3", "pri-5"].map((id) => [id, block(c, id)]));
    await openMenu(c, "[data-sort-picker]");
    expect([...document.querySelectorAll("[data-sort-option]")].map((o) => o.textContent)).toEqual(["Rank", "Recent activity", "Needs you first", "Most open critical", "Newest"]);
    expect(c.querySelector("[data-sort-picker] [data-off-default]")).toBeNull();
    await press(document.querySelector('[data-sort-option="recent"]')!);
    expect(c.querySelector("[data-sort-picker]")!.textContent).toBe("Sort: Recent activity");
    // Off its default the field is filled, with a dot shown only where it folds to an icon (under 760px).
    expect(c.querySelector("[data-sort-picker]")!.className).toContain("bg-sol-text/[0.08]");
    expect(c.querySelector("[data-sort-picker] [data-off-default]")!.className).toContain("hidden [@container(max-width:759px)]:block");
    expect(params()).toEqual({ sort: "recent" });
    expect(order(c)).toEqual(["pri-2", "pri-1", "pri-5", "pri-3"]);
    expect(c.querySelector("[data-rank-handle]")).toBeNull();
    expect(ranks(c)).toEqual(rankBy);
    expect([...before].every(([id, el]) => block(c, id) === el)).toBe(true);
    await openMenu(c, "[data-sort-picker]");
    await press(document.querySelector('[data-sort-option="rank"]')!);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(c.querySelector('[data-rank-handle="pri-1"]')).not.toBeNull();
    expect(params()).toEqual({});
    expect(c.querySelector("[data-sort-picker] [data-off-default]")).toBeNull();
    expect(c.querySelector("[data-sort-picker]")!.className).not.toContain("bg-sol-text/[0.08]");
  } finally {
    await p.unmount();
  }
  for (const [sort, want] of [["newest", ["pri-2", "pri-1", "pri-5", "pri-3"]], ["needs_you", ["pri-1", "pri-2", "pri-5", "pri-3"]], ["critical", ["pri-1", "pri-2", "pri-5", "pri-3"]]] as const) {
    const s = await page(`/priorities?sort=${sort}`);
    try {
      expect(order(s.container)).toEqual([...want]);
    } finally {
      await s.unmount();
    }
  }
  unseed();
}, 60_000);

test("a link opens its slice and writes no pref", async () => {
  setPref({ group_by: "workspace_person" });
  const p = await page(`/priorities?person=user-sam&hide=${encodeURIComponent(AARD)}`);
  try {
    expect(order(p.container)).toEqual(["pri-5"]);
    expect(pref()).toEqual({ group_by: "workspace_person" });
    expect(counted).toBe("1 of 4");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a change rewrites the address and the pref; the link's other params ride along", async () => {
  const p = await page("/priorities?sort=recent");
  try {
    await press(p.container.querySelector(`[data-workspace-chip="${AARD}"]`)!);
    expect(params()).toEqual({ hide: AARD, sort: "recent" });
    expect(pref()).toMatchObject({ hidden: [AARD], sort: "recent" });
    expect(order(p.container)).toEqual(["pri-2", "pri-1", "pri-5"]);
    expect(counted).toBe("3 of 4");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a bare address opens the remembered view and is rewritten to name it", async () => {
  setPref({ hidden: [AARD], sort: "recent", filters: { people: [VIEWER_ID], statuses: [], milestones: [], critical: false, plan: false } });
  const p = await page();
  try {
    expect(order(p.container)).toEqual(["pri-2", "pri-1"]);
    expect(params()).toEqual({ person: VIEWER_ID, hide: AARD, sort: "recent" });
  } finally {
    await p.unmount();
  }
}, 60_000);

// The page with rows that can change under it, as a priorities push changes them.
let pushRows: (rows: unknown[]) => void = () => {};
function LiveRows({ initial }: { initial: unknown[] }) {
  const [rows, setRows] = React.useState(initial);
  pushRows = setRows;
  return view({ rows, onCount: (c: string | null) => { counted = c; } });
}
const sortTo = async (c: Element, sort: string) => {
  await openMenu(c, "[data-sort-picker]");
  await press(document.querySelector(`[data-sort-option="${sort}"]`)!);
};

test("a workspace whose priorities land after the address is written starts shown, and a sort change keeps the pref's hidden", async () => {
  setPref({ hidden: [AARD] });
  const p = await mount(<><Probe /><LiveRows initial={ROWS} /></>, "/priorities");
  const c = p.container;
  try {
    expect(params()).toEqual({ hide: AARD });
    // Gamma's first priority lands (a new team turns Priorities on).
    await act(async () => { pushRows([...ROWS, row(11, "Gamma kickoff", 1, [step("s1", "Pick a lead", "critical")], { workspace: GAMMA })]); });
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-11"]);
    expect(c.querySelector(`[data-workspace-chip="${GAMMA}"]`)!.getAttribute("aria-pressed")).toBe("true");
    await sortTo(c, "recent");
    expect(params()).toEqual({ hide: AARD, sort: "recent" });
    expect(pref()).toMatchObject({ hidden: [AARD], sort: "recent" });
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a sort change after a link with hide= leaves the pref's hidden as it was", async () => {
  setPref({ hidden: [TEAM] });
  const p = await page(`/priorities?hide=${encodeURIComponent(AARD)}`);
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5"]);
    await sortTo(c, "recent");
    expect(params()).toEqual({ hide: AARD, sort: "recent" });
    expect(pref()).toMatchObject({ hidden: [TEAM], sort: "recent" });
    // A chip press names the hidden workspaces, so it writes them.
    await press(c.querySelector(`[data-workspace-chip="${AARD}"]`)!);
    expect(pref()).toMatchObject({ hidden: [], sort: "recent" });
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a press that leaves a link's view at its defaults keeps the link's workspaces shown", async () => {
  setPref({ hidden: [AARD] });
  const p = await page("/priorities?sort=recent");
  const c = p.container;
  try {
    expect(order(c)).toContain("pri-3");
    await sortTo(c, "rank");
    expect(params()).toEqual({ hide: "" });
    expect(order(c)).toContain("pri-3");
    expect(pref()).toMatchObject({ hidden: [AARD], sort: "rank" });
  } finally {
    await p.unmount();
  }
}, 60_000);

test("phone: chips and pills share one sideways scroller, Clear all pinned after it; Sort, Group by and Compact are icons", async () => {
  const p = await page("/priorities?person=user-sam", { layout: "phone" });
  const c = p.container;
  try {
    const scroller = c.querySelector("[data-workspace-chips]")!;
    expect([...scroller.children].map((el) => el.getAttribute("data-workspace-chip") ?? el.getAttribute("data-filter-pill"))).toEqual([TEAM, AARD, "person:user-sam"]);
    expect(scroller.nextElementSibling!.hasAttribute("data-clear-filters")).toBe(true);
    for (const sel of ["[data-sort-picker]", "[data-group-by-picker]", "[data-compact-toggle]"]) expect(c.querySelector(sel)!.textContent).toBe("");
    expect(c.querySelector("[data-filter-menu]")!.textContent).toBe("1");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("phone: a Sort off its default is filled and carries a dot; the default Group by carries none", async () => {
  const p = await page("/priorities?sort=recent", { layout: "phone" });
  const c = p.container;
  try {
    expect(c.querySelector("[data-sort-picker]")!.className).toContain("bg-sol-text/[0.08]");
    expect(c.querySelector("[data-sort-picker] [data-off-default]")!.className).not.toContain("hidden");
    expect(c.querySelector("[data-group-by-picker] [data-off-default]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("while anything narrows the page, a line at the top says how many of how many show, what narrows them, and Clear", async () => {
  const p = await page();
  const c = p.container;
  try {
    expect(c.querySelector("[data-filter-summary]")).toBeNull();
    await openMenu(c, "[data-filter-menu]");
    await press(option("person:user-sam")!);
    await press(c.querySelector(`[data-workspace-chip="${AARD}"]`)!);
    await typeInto(c.querySelector("[data-priorities-search]") as HTMLInputElement, "engine");
    const line = c.querySelector("[data-filter-summary]")!;
    expect(line.textContent).toBe("1 of 4·Sam Teammate, ‘engine’, Aardvark hidden" + "Clear");
    await press(line.querySelector("[data-filter-summary-clear]")!);
    expect(c.querySelector("[data-filter-summary]")).toBeNull();
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("the foot says what the filters hide and how many of those need you; one press shows them, in the empty state too", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page("/priorities?person=user-sam");
  const c = p.container;
  try {
    // pri-1 (asking the viewer), pri-2 and pri-3 are hidden by the person filter.
    expect(c.querySelector("[data-hidden-foot] [data-hidden-by-filters]")!.textContent).toBe("3 more hidden by filters·1 needs you");
    await press(c.querySelector("[data-show-hidden]")!);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(c.querySelector("[data-hidden-foot]")).toBeNull();
  } finally {
    await p.unmount();
  }
  const empty = await page("/priorities?q=kubernetes");
  try {
    expect(empty.container.querySelector("[data-hidden-by-filters]")!.textContent).toBe("4 hidden by filters·1 needs you");
    expect(empty.container.querySelector("[data-hidden-foot]")).toBeNull();
  } finally {
    await empty.unmount();
    unseed();
  }
}, 60_000);

test("a filter that is on never looks like a chip that is merely there: filled, square-cornered, with its ×; a chip turned off is struck through", async () => {
  const p = await page(`/priorities?person=user-sam&hide=${encodeURIComponent(AARD)}`);
  const c = p.container;
  try {
    const pill = c.querySelector('[data-filter-pill="person:user-sam"]')!;
    const chipOn = c.querySelector(`[data-workspace-chip="${TEAM}"]`)!;
    const chipOff = c.querySelector(`[data-workspace-chip="${AARD}"]`)!;
    expect(pill.className).toContain("bg-sol-text");
    expect(pill.className).toContain("rounded-[5px]");
    expect(pill.querySelector('button[aria-label="Remove Sam Teammate"] svg')).not.toBeNull();
    expect(chipOn.className).toContain("rounded-full");
    expect(chipOn.className).not.toContain("bg-sol-text ");
    expect(chipOff.className).toContain("border-dashed");
    expect(chipOff.className).toContain("line-through");
    expect(chipOff.getAttribute("aria-pressed")).toBe("false");
    // Turned off, it carries an × as a pill does; pressing it shows the workspace again.
    expect(chipOff.querySelector("[data-chip-x]")).not.toBeNull();
    expect(chipOn.querySelector("[data-chip-x]")).toBeNull();
    await press(chipOff);
    expect(params()).toEqual({ person: "user-sam" });
    expect(c.querySelector(`[data-workspace-chip="${AARD}"]`)!.getAttribute("aria-pressed")).toBe("true");
    expect(c.querySelector(`[data-workspace-chip="${AARD}"] [data-chip-x]`)).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a one-workspace page whose workspace is remembered as hidden shows it and is not narrowed", async () => {
  setPref({ hidden: [TEAM] });
  const p = await page("/priorities", { rows: ROWS.filter((r) => r.workspace !== AARD) });
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5"]);
    expect(counted).toBeNull();
    expect(c.querySelector("[data-filter-summary]")).toBeNull();
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    expect(c.querySelector("[data-hidden-foot]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);
