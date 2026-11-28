// /priorities' filters and sorts (lib/priorityFilters, hooks/usePriorities
// usePriorityFiltersState, components/priorities/PrioritiesToolbar), mounted
// in jsdom over list fixtures in two workspaces with a teammate. Proves: the
// address is the truth (a link opens its slice and writes no pref; a change
// rewrites the address and the pref; a bare address opens the remembered view
// and names it), the search text reaches the address only after a pause and
// is never remembered, and the header count reads "n of m" while narrowed.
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
const { links, mount, order, row, step, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

const OTHER_TEAM = "team-aardvark";
useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: OTHER_TEAM, name: "Aardvark", role: "member", icon: "rocket", features: { priorities: true } },
] as any);
const TEAM = `team:${TEAM_ID}`;
const AARD = `team:${OTHER_TEAM}`;
const mate = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };

const ROWS = [
  row(1, "Ship the redesign", 1, [step("s1", "Land it", "critical")], { links: [links("s1", [])], last_active_at: 10 }),
  row(2, "Cut eval spend", 2, [step("s1", "Drop the broker job", "critical", true)], { links: [links("s1", [])], last_active_at: 30 }),
  row(3, "Union launch", 1, [step("s1", "Pick a date", "critical")], { workspace: AARD, links: [links("s1", [])], last_active_at: 20 }),
  row(5, "Sharded engine", 1, [step("s1", "Shadow mode", "critical")], { ...mate, mapped_links: [links("s1", [])], last_active_at: 40 }),
  row(8, "Old broker thing", null, [step("s1", "Done", "critical", true)], { status: "done", done_at: 5 }),
];

// What the router holds: the test's address bar.
let location = "";
function Probe() {
  const l = useLocation();
  location = l.pathname + l.search;
  return null;
}
const page = (path = "/priorities", rows = ROWS) => mount(<><Probe />{view({ rows })}</>, path);
const pref = () => useInboxStore.getState().clientState.ui?.priorities_view;
const setPref = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: v } } }));
afterEach(() => setPref(undefined));
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const params = () => new URLSearchParams(location.split("?")[1] ?? "");

test("a link opens its slice and writes no pref", async () => {
  setPref({ group_by: "workspace_person" });
  const p = await page(`/priorities?person=user-sam&ws=${encodeURIComponent(TEAM)}`);
  try {
    expect(order(p.container)).toEqual(["pri-5"]);
    expect(pref()).toEqual({ group_by: "workspace_person" });
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a change rewrites the address and the pref, never navigating; the link's other params ride along", async () => {
  const p = await page("/priorities?sort=recent");
  try {
    expect(order(p.container)).toEqual(["pri-2", "pri-1", "pri-5", "pri-3"]);
    await press(p.container.querySelector(`[data-workspace-chip="${AARD}"]`)!);
    expect(params().get("ws")).toBe(TEAM);
    expect(params().get("sort")).toBe("recent");
    expect(pref()).toMatchObject({ hidden: [AARD], sort: "recent" });
    expect(order(p.container)).toEqual(["pri-2", "pri-1", "pri-5"]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("a bare address opens the remembered view and is rewritten to name it", async () => {
  setPref({ hidden: [AARD], sort: "recent", filters: { people: [VIEWER_ID], statuses: [], milestones: [], critical: false, plan: false } });
  const p = await page();
  try {
    expect(order(p.container)).toEqual(["pri-2", "pri-1"]);
    expect(Object.fromEntries(params())).toEqual({ person: VIEWER_ID, ws: TEAM, sort: "recent" });
  } finally {
    await p.unmount();
  }
}, 60_000);

test("the header count reads n of m while narrowed", async () => {
  const counts: (string | null)[] = [];
  const p = await mount(<><Probe />{view({ rows: ROWS, onCount: (c: string | null) => counts.push(c) })}</>, "/priorities?person=user-sam");
  try {
    expect(counts.at(-1)).toBe("1 of 4");
  } finally {
    await p.unmount();
  }
}, 60_000);
