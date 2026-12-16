// /priorities' filters and sorts (lib/priorityFilters, hooks/usePriorities
// usePriorityFiltersState, components/priorities/PrioritiesToolbar), mounted
// in jsdom over list fixtures in two workspaces with two teammates. Proves:
// the Filter menu narrows by person, status, item state (from the live
// models), a workspace and text, each option with its faceted count; the Filter face names every term (the search, each
// filter, the workspaces shown) and its × clears them all; the search opens across the row and closes on
// Enter, keeping its text; the two empty states; the address is the truth (a
// link opens its slice and writes no pref, a change rewrites the address and
// the pref, a bare address opens the remembered view and names it); the
// search text reaches the address only after a pause and is never
// remembered; the sorts, with drag only under rank and every rank number the
// owner's; rows keep their elements across filter and sort changes; and the
// header count reads "n of m" while narrowed.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesFilters.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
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
const { PL_1075, block, mount, order, row, seedNeedsYou, sess, task, view } = await import("../../test-helpers/prioritiesList");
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
  row(1, "Ship the redesign", 1, [sess("ask1", "Redesign review", "needs_you", 1), task("ct-12", "Write the notes", "open", "high")], { last_active_at: 10, first_seen_at: 1 }),
  row(2, "Cut eval spend", 2, [task("ct-21", "Drop the broker job", "open", "high"), task("ct-22", "Tidy", "open", "low")], { last_active_at: 30, first_seen_at: 4 }),
  row(3, "Union launch", 1, [sess("work1", "Launch prep", "working", 0), task("ct-31", "Pick a date", "open", "high"), PL_1075], { workspace: AARD, last_active_at: 20, first_seen_at: 2 }),
  row(5, "Sharded engine", 1, [task("ct-51", "Shadow mode", "open", "high"), task("ct-52", "Soak", "open", "high")], { ...sam, last_active_at: 40, first_seen_at: 3 }),
  row(8, "Old broker thing", null, [task("ct-81", "Done", "done", "high")], { status: "done", done_at: 5 }),
  row(9, "Parked idea", null, [task("ct-91", "Think", "open", "high")], { ...kim, status: "set_aside" }),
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
// Everyone shown unless `v` names filters: filters never chosen show only the viewer's own.
const setPref = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: { filters: { people: [] }, ...v } } } }));
beforeEach(() => setPref(undefined));
afterEach(() => { counted = null; });
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const params = () => Object.fromEntries(new URLSearchParams(location.split("?")[1] ?? ""));
/** What the Filter face says: its terms, or "Filter" with none. */
const face = (c: Element) => c.querySelector("[data-filter-face-text]")!.textContent;
const openMenu = (c: Element, sel: string) => act(async () => { c.querySelector(sel)!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
const option = (id: string) => document.querySelector(`[data-filter-option="${id}"]`) as HTMLElement | null;
const countOf = (id: string) => option(id)?.querySelector("[data-filter-count]")?.textContent;
const ranks = (c: Element) => Object.fromEntries([...c.querySelectorAll("li[data-priority]")].map((li) => [li.getAttribute("data-priority"), li.querySelector("[data-rank]")?.getAttribute("data-rank") ?? ""]));
/** Opens the search field across the row (the toolbar's search button). */
const openSearch = async (c: Element) => {
  await press(c.querySelector("[data-priorities-search-open]")!);
  return c.querySelector("[data-priorities-search]") as HTMLInputElement;
};
const typeInto = (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const pause = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

test("a viewer who never chose filters opens on their own; taking themselves off shows everyone, and that choice is kept", async () => {
  setPref({ group_by: "workspace_person", filters: undefined });
  let p = await page();
  try {
    expect(order(p.container)).toEqual(["pri-1", "pri-2", "pri-3"]);
    // The default is not a filter the face names.
    expect(face(p.container)).toBe("Filter");
    // Not written to the address: a choice that arrives later still decides the visit.
    expect(params()).toEqual({});
    await openMenu(p.container, "[data-filter-menu]");
    await press(option(`person:${VIEWER_ID}`)!);
    expect(order(p.container)).toContain("pri-5");
    expect(pref()).toMatchObject({ filters: { people: [] } });
  } finally {
    await p.unmount();
  }
  p = await page();
  try {
    expect(order(p.container)).toContain("pri-5");
  } finally {
    await p.unmount();
  }
});

test("a viewer with no active priority of their own opens on everyone's, never on an empty page", async () => {
  setPref({ filters: undefined });
  const p = await page("/priorities", { rows: ROWS.filter((r) => r.mine === false || r.status !== "active") });
  try {
    expect(order(p.container)).toEqual(["pri-5"]);
    expect(face(p.container)).toBe("Filter");
  } finally {
    await p.unmount();
  }
});

test("a saved everyone that arrives after the page opened on the viewer's own takes over, and the address names it", async () => {
  setPref({ filters: undefined });
  const p = await page();
  try {
    expect(order(p.container)).toEqual(["pri-1", "pri-2", "pri-3"]);
    await act(async () => { setPref(undefined); });
    expect(order(p.container)).toContain("pri-5");
    expect(params().person).toBeUndefined();
  } finally {
    await p.unmount();
  }
});

test("person: each option counts what it would list; a person with nothing listed is left out until picked", async () => {
  const p = await page();
  const c = p.container;
  try {
    await openMenu(c, "[data-filter-menu]");
    expect([countOf(`person:${VIEWER_ID}`), countOf("person:user-sam"), option("person:user-kim")]).toEqual(["3", "1", null]);
    expect([countOf(`ws:${TEAM}`), countOf(`ws:${AARD}`), countOf("status:active"), countOf("status:completed"), countOf("status:set_aside")]).toEqual(["3", "1", "4", "1", "1"]);
    await press(option("person:user-sam")!);
    expect(order(c)).toEqual(["pri-5"]);
    expect(face(c)).toBe("Sam Teammate");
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
    // Its option again takes it off.
    await press(option("person:user-sam")!);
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

test("item state comes from the live models", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page();
  const c = p.container;
  try {
    await openMenu(c, "[data-filter-menu]");
    // The sidebar's Needs You holds ask1; the plan (24 of 37) is idle; every open task is not started.
    expect([countOf("item:needs_you"), countOf("item:working"), countOf("item:idle"), countOf("item:unstarted")]).toEqual(["1", "1", "1", "4"]);
    await press(option("item:needs_you")!);
    expect(order(c)).toEqual(["pri-1"]);
    expect(params()).toEqual({ item: "needs_you" });
    await press(option("item:working")!);
    expect(order(c)).toEqual(["pri-1", "pri-3"]);
    expect(face(c)).toBe("Needs you, Working");
  } finally {
    await p.unmount();
    unseed();
  }
}, 60_000);

test("Needs you with nothing listed is a win: All clear when nothing needs the viewer anywhere, with the way to what is working", async () => {
  const p = await page("/priorities?item=needs_you");
  const c = p.container;
  try {
    expect(c.querySelector("[data-cleared]")?.getAttribute("data-cleared")).toBe("all");
    expect(c.textContent).toContain("All clear");
    expect(c.textContent).toContain("Nothing needs you · 1 working");
    expect(c.textContent).not.toContain("No priorities match");
    // Opened already clear: no burst.
    expect(c.querySelector("[data-cleared-burst]")).toBeNull();
    await press(c.querySelector("[data-cleared-working]")!);
    expect(params()).toEqual({ item: "working" });
    expect(order(c)).toEqual(["pri-3"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("clear in one workspace while the viewer is needed in another: a scoped win whose press opens the rest", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page(`/priorities?item=needs_you&hide=${encodeURIComponent(`${TEAM},${GAMMA}`)}`);
  const c = p.container;
  try {
    expect(c.querySelector("[data-cleared]")?.getAttribute("data-cleared")).toBe("here");
    expect(c.textContent).toContain("Aardvark is clear");
    await press(c.querySelector("[data-cleared-elsewhere]")!);
    expect(c.querySelector("[data-cleared]")).toBeNull();
    expect(order(c)).toEqual(["pri-1"]);
    expect(params()).toEqual({ item: "needs_you", person: VIEWER_ID });
  } finally {
    await p.unmount();
    unseed();
  }
}, 60_000);

test("answering the last thing that needs the viewer bursts once; a search that finds nothing is no win, and its need-you count opens them", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page("/priorities?item=needs_you");
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1"]);
    await act(async () => { unseed(); });
    expect(c.querySelector("[data-cleared]")?.getAttribute("data-cleared")).toBe("all");
    expect(c.querySelector("[data-cleared-burst]")).not.toBeNull();
  } finally {
    await p.unmount();
    unseed();
  }
  const reseed = seedNeedsYou("ask1");
  const q = await page("/priorities?q=kubernetes");
  try {
    expect(q.container.querySelector("[data-cleared]")).toBeNull();
    expect(q.container.textContent).toContain("No priorities match");
    // Sam's are hidden too, but only the viewer's own count as needing them.
    expect(q.container.querySelector("[data-hidden-need-you]")?.textContent).toBe("1 needs you");
    await press(q.container.querySelector("[data-hidden-need-you]")!);
    expect(order(q.container)).toEqual(["pri-1"]);
  } finally {
    await q.unmount();
    reseed();
  }
}, 60_000);

test("the menu's sections are Workspace, Status, the items' states and Person; an old critical or plan address narrows nothing", async () => {
  const p = await page("/priorities?critical=1&plan=1");
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(face(c)).toBe("Filter");
    await openMenu(c, "[data-filter-menu]");
    const labels = [...document.querySelectorAll("[role=menu] > div:not([role])")].map((e) => e.textContent);
    expect(labels).toEqual(["Workspace", "Status", "Has 1+ items with status", "Person"]);
    expect([option("critical"), option("plan")]).toEqual([null, null]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("search: titles and item titles; the address follows after a pause, the pref never; Escape clears and closes", async () => {
  setPref({ group_by: "workspace_person" });
  const p = await page();
  const c = p.container;
  try {
    expect(c.querySelector("[data-priorities-search]")).toBeNull();
    const box = await openSearch(c);
    expect(document.activeElement).toBe(box);
    await typeInto(box, "broker");
    // The open match is listed; the done one is in the Completed timeline below.
    expect(order(c)).toEqual(["pri-2"]);
    expect([...c.querySelectorAll("[data-timeline-entry]")].map((e) => e.getAttribute("data-timeline-entry"))).toEqual(["pri-8"]);
    expect(counted).toBe("1 of 4");
    expect(params()).toEqual({});
    await pause(SEARCH_ADDRESS_MS + 50);
    expect(params()).toEqual({ q: "broker" });
    expect(pref()).toEqual({ filters: { people: [] }, group_by: "workspace_person" });
    await act(async () => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(c.querySelector("[data-priorities-search]")).toBeNull();
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(face(c)).toBe("Filter");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("on the viewer's own, the face names only what narrows it further, and its × keeps the viewer's own", async () => {
  setPref({ filters: { people: [VIEWER_ID], items: ["unstarted"] } });
  const p = await page();
  const c = p.container;
  try {
    expect(face(c)).toBe("Not started");
    await press(c.querySelector("[data-clear-filters]")!);
    expect(face(c)).toBe("Filter");
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-3"]);
    expect(pref()).toMatchObject({ filters: { people: [VIEWER_ID], items: [] } });
  } finally {
    await p.unmount();
  }
});

test("the Filter face's × clears every facet, the text and the hidden workspaces, and keeps the sort", async () => {
  const p = await page(`/priorities?person=user-sam&hide=${encodeURIComponent(AARD)}&q=engine&sort=recent&item=unstarted`);
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-5"]);
    expect(face(c)).toBe("‘engine’, Sam Teammate, Not started, Degrade Co");
    await press(c.querySelector("[data-clear-filters]")!);
    expect(params()).toEqual({ sort: "recent" });
    expect(face(c)).toBe("Filter");
    // Recent activity within each group: Degrade Co (the viewer's, then Sam's), then Aardvark.
    expect(order(c)).toEqual(["pri-2", "pri-1", "pri-5", "pri-3"]);
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    expect(pref()).toEqual({ filters: { people: [], statuses: [], items: [] }, sort: "recent", hidden: [] });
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
    expect(c.querySelector("[data-sort-picker]")!.getAttribute("aria-label")).toBe("Sort: Rank");
    await press(document.querySelector('[data-sort-option="recent"]')!);
    // The pick lands after the menu's close (afterMenuCloses).
    await pause(0);
    expect(c.querySelector("[data-sort-picker]")!.getAttribute("aria-label")).toBe("Sort: Recent activity");
    expect(params()).toEqual({ sort: "recent" });
    expect(order(c)).toEqual(["pri-2", "pri-1", "pri-5", "pri-3"]);
    expect(c.querySelector("[data-rank-handle]")).toBeNull();
    expect(ranks(c)).toEqual(rankBy);
    expect([...before].every(([id, el]) => block(c, id) === el)).toBe(true);
    await openMenu(c, "[data-sort-picker]");
    await press(document.querySelector('[data-sort-option="rank"]')!);
    await pause(0);
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
    expect(c.querySelector('[data-rank-handle="pri-1"]')).not.toBeNull();
    expect(params()).toEqual({});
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
    expect(pref()).toEqual({ filters: { people: [] }, group_by: "workspace_person" });
    expect(counted).toBe("1 of 4");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a change rewrites the address and the pref; the link's other params ride along", async () => {
  const p = await page("/priorities?sort=recent");
  try {
    await toggleWorkspace(p.container, AARD);
    expect(params()).toEqual({ hide: AARD, sort: "recent" });
    expect(pref()).toMatchObject({ hidden: [AARD], sort: "recent" });
    expect(order(p.container)).toEqual(["pri-2", "pri-1", "pri-5"]);
    expect(counted).toBe("3 of 4");
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a bare address opens the remembered view and is rewritten to name it", async () => {
  setPref({ hidden: [AARD], sort: "recent", filters: { people: [VIEWER_ID], statuses: [], items: [] } });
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
  await pause(0);
};
/** Turns a workspace on or off from the Filter menu's Workspace section. */
const toggleWorkspace = async (c: Element, key: string) => {
  if (!option(`ws:${key}`)) await openMenu(c, "[data-filter-menu]");
  await press(option(`ws:${key}`)!);
};

test("a workspace whose priorities land after the address is written starts shown, and a sort change keeps the pref's hidden", async () => {
  setPref({ hidden: [AARD] });
  const p = await mount(<><Probe /><LiveRows initial={ROWS} /></>, "/priorities");
  const c = p.container;
  try {
    expect(params()).toEqual({ hide: AARD });
    // Gamma's first priority lands (a new team turns Priorities on).
    await act(async () => { pushRows([...ROWS, row(11, "Gamma kickoff", 1, [task("ct-111", "Pick a lead", "open", "high")], { workspace: GAMMA })]); });
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-11"]);
    await openMenu(c, "[data-filter-menu]");
    expect(option(`ws:${GAMMA}`)!.getAttribute("aria-checked")).toBe("true");
    expect(option(`ws:${AARD}`)!.getAttribute("aria-checked")).toBe("false");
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
    // A workspace press names the hidden workspaces, so it writes them.
    await toggleWorkspace(c, AARD);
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

test("phone: the same one row; a control's 44px comes from a coarse pointer, never the width", async () => {
  const p = await page("/priorities?person=user-sam", { layout: "phone" });
  const c = p.container;
  try {
    const bar = c.querySelector("[data-priorities-toolbar]")!;
    for (const sel of ["[data-filter-menu]", "[data-clear-filters]", "[data-group-by-picker]", "[data-sort-picker]", "[data-priorities-search-open]", "[data-priorities-view-options]"]) {
      const el = bar.querySelector(sel)!;
      expect(el.className).toContain("[@media(pointer:coarse)]:h-11");
      expect(el.className).not.toMatch(/(^|\s)h-11(\s|$)/);
    }
    expect(face(c)).toBe("Sam Teammate");
    expect(c.querySelector("[data-workspace-chips], [data-filter-pill], [data-compact-toggle]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);

test("the Filter face names the search, each filter and the workspaces shown; its × clears them all", async () => {
  const p = await page();
  const c = p.container;
  try {
    expect(face(c)).toBe("Filter");
    expect(c.querySelector("[data-filter-menu]")!.hasAttribute("data-active")).toBe(false);
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    await openMenu(c, "[data-filter-menu]");
    await press(option("person:user-sam")!);
    await press(option(`ws:${AARD}`)!);
    await press(option("item:unstarted")!);
    const box = await openSearch(c);
    await typeInto(box, "engine");
    // Enter closes the field; its text stays, named first on the face.
    await act(async () => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(c.querySelector("[data-priorities-search]")).toBeNull();
    expect(face(c)).toBe("‘engine’, Sam Teammate, Not started, Degrade Co");
    expect(c.querySelector("[data-filter-menu]")!.hasAttribute("data-active")).toBe(true);
    expect(order(c)).toEqual(["pri-5"]);
    await press(c.querySelector("[data-clear-filters]")!);
    expect(face(c)).toBe("Filter");
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    expect(pref()).toMatchObject({ filters: { people: [], items: [] }, hidden: [] });
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5", "pri-3"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("the filters' hidden count shows only in the empty state, with how many of those need you", async () => {
  const unseed = seedNeedsYou("ask1");
  const p = await page("/priorities?person=user-sam");
  try {
    expect(p.container.querySelector("[data-hidden-by-filters]")).toBeNull();
  } finally {
    await p.unmount();
  }
  const empty = await page("/priorities?q=kubernetes");
  try {
    expect(empty.container.querySelector("[data-hidden-by-filters]")!.textContent).toBe("4 hidden by filters·1 needs you");
  } finally {
    await empty.unmount();
    unseed();
  }
}, 60_000);

test("a one-workspace page whose workspace is remembered as hidden shows it and is not narrowed", async () => {
  setPref({ hidden: [TEAM] });
  const p = await page("/priorities", { rows: ROWS.filter((r) => r.workspace !== AARD) });
  const c = p.container;
  try {
    expect(order(c)).toEqual(["pri-1", "pri-2", "pri-5"]);
    expect(counted).toBeNull();
    expect(face(c)).toBe("Filter");
    expect(c.querySelector("[data-clear-filters]")).toBeNull();
    expect(c.querySelector("[data-hidden-by-filters]")).toBeNull();
  } finally {
    await p.unmount();
  }
}, 60_000);
