// A session's ⋯ on the priorities list, mounted in jsdom over the store with
// the store's dispatch captured: Not this milestone, Not this priority and
// Move to…, which lists this priority's milestones, then the person's other
// priorities here, then theirs in other workspaces under each one's name.
// Each press paints at once and rides dispatch to its override
// (convex/dispatch.ts). Split from PriorityControls.mount.test.tsx.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritySessionMenu.mount.test.tsx
import { afterAll, beforeEach, expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { PrioritiesView } = await import("./PrioritiesPage");
const { usePriorities } = await import("../../hooks/usePriorities");
const { lastDays } = await import("../../lib/priorityList");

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
const priorityMenu = (id: string) => block(id).querySelector(`[data-priority-menu="${id}"]`)!;
const PERSONAL = row(7, "Wardrobe", 1, [step("s1", "Shop", "critical")], { workspace: `user:${VIEWER_ID}` });

test("a session's Move to… lists the person's priorities in their other workspaces under each one's name, and moves there", async () => {
  useInboxStore.getState().syncTable("priorities", [...rows(), PERSONAL] as any);
  const page = await mount(<Live />);
  try {
    await press(line("pri-1", "s1").querySelector('[role="button"]')!);
    await page.waitFor(() => !!line("pri-1", "s1").querySelector("[data-connected]"));
    await openSub(line("pri-1", "s1").querySelector(`[data-session-menu="${FEED.short_id}"]`)!, '[data-act="move-session"]');
    const group = document.querySelector(`[data-move-workspace="user:${VIEWER_ID}"]`)!;
    expect(group.textContent).toContain("your personal workspace");
    expect([...group.querySelectorAll("[data-move-session-priority]")].map((n) => n.getAttribute("data-move-session-priority"))).toEqual(["pri-7"]);
    // This workspace's own come first, outside any group.
    expect([...document.querySelectorAll("[data-move-session-priority]")].map((n) => n.getAttribute("data-move-session-priority"))).toEqual(["pri-2", "pri-3", "pri-7"]);
    await key(group.querySelector('[data-move-session-priority="pri-7"]')!, "ArrowRight");
    await page.waitFor(() => !!item('[data-move-session-to="pri-7/s1"]'));
    await press(item('[data-move-session-to="pri-7/s1"]'));
    await tick();
    expect((await dispatched("movePrioritySession")).at(-1)).toEqual([FEED.short_id, "pri-1", "pri-7", "s1"]);
  } finally {
    await page.unmount();
    useInboxStore.getState().syncTable("priorities", rows() as any);
  }
}, 60_000);

test("a session's ⋯: Not this milestone, Move to… and Not this priority paint and ride their overrides", async () => {
  const page = await mount(<Live />);
  try {
    const open = async () => {
      await press(line("pri-1", "s1").querySelector('[role="button"]')!);
      await page.waitFor(() => !!line("pri-1", "s1").querySelector("[data-connected]"));
    };
    await open();
    const sessionMenu = () => line("pri-1", "s1").querySelector(`[data-session-menu="${FEED.short_id}"]`)!;
    await openSub(sessionMenu(), '[data-act="move-session"]');
    expect([...document.querySelectorAll("[data-move-session-to]")].map((n) => n.getAttribute("data-move-session-to"))).toEqual(["pri-1/s2"]);
    expect([...document.querySelectorAll("[data-move-session-priority]")].map((n) => n.getAttribute("data-move-session-priority"))).toEqual(["pri-2", "pri-3"]);
    await press(item('[data-move-session-to="pri-1/s2"]'));
    await tick();
    expect(stored("pri-1").links.map((l: any) => [l.key, l.sessions.map((s: any) => s.short_id)])).toEqual([["s1", []], ["s2", [FEED.short_id]]]);
    expect(stored("pri-1").sessions[0]).toMatchObject({ short_id: FEED.short_id, step_key: "s2", set_by_person: true });
    expect(await dispatched("movePrioritySession")).toEqual([[FEED.short_id, "pri-1", "pri-1", "s2"]]);

    await press(line("pri-1", "s2").querySelector('[role="button"]')!);
    await page.waitFor(() => !!line("pri-1", "s2").querySelector("[data-connected]"));
    await choose(line("pri-1", "s2").querySelector(`[data-session-menu="${FEED.short_id}"]`)!, '[data-act="not-milestone"]');
    expect(stored("pri-1").links.every((l: any) => l.sessions.length === 0)).toBe(true);
    expect(stored("pri-1").sessions[0].step_key).toBeNull();
    expect((await dispatched("movePrioritySession")).at(-1)).toEqual([FEED.short_id, "pri-1", "pri-1", null]);

    // Back on a milestone, then off the priority. The server's answer lands once
    // the moves are acknowledged, which the stub dispatch never says.
    useInboxStore.setState({ pending: {} } as any);
    useInboxStore.getState().syncTable("priorities", rows() as any);
    await page.waitFor(() => stored("pri-1").links[0].sessions.length === 1 && !!line("pri-1", "s1"));
    if (!line("pri-1", "s1").querySelector("[data-connected]")) await open();
    await page.waitFor(() => !!sessionMenu());
    await choose(sessionMenu(), '[data-act="not-priority"]');
    expect(stored("pri-1").sessions).toEqual([]);
    expect(stored("pri-1").session_count).toBe(0);
    expect(await dispatched("prioritySessionNotThis")).toEqual([[FEED.short_id, "pri-1"]]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Move to… lists this priority's milestones under its name, polish after a separator; Merge into… and Move to… fit the screen, their names wrapping", async () => {
  const r1 = stored("pri-1");
  useInboxStore.getState().syncTable("priorities", [{ ...r1, steps: [...r1.steps, step("p1", "Request digest", "polish")], links: [...r1.links, links("p1", [])] }] as any, { isDelta: true });
  const page = await mount(<Live />);
  try {
    await press(line("pri-1", "s1").querySelector('[role="button"]')!);
    await page.waitFor(() => !!line("pri-1", "s1").querySelector("[data-connected]"));
    await openSub(line("pri-1", "s1").querySelector(`[data-session-menu="${FEED.short_id}"]`)!, '[data-act="move-session"]');
    const list = document.querySelector('[data-sub-list="move-session"]')!;
    const parts = [...list.children].map((n) => n.hasAttribute("data-move-here") ? `head:${n.textContent}` : n.hasAttribute("data-move-polish") ? "polish-sep" : n.getAttribute("data-move-session-to") ?? (n.getAttribute("role") === "separator" ? "sep" : n.querySelector("[data-move-session-priority]")?.getAttribute("data-move-session-priority") ?? n.getAttribute("data-move-session-priority") ?? n.tagName));
    expect(parts).toEqual(["head:Cam's eval requests flow", "pri-1/s2", "polish-sep", "pri-1/p1", "sep", "pri-2", "pri-3"]);
    // Never wider than the room beside its parent menu, and its names wrap rather than clip.
    expect(list.className).toContain("max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))]");
    expect(list.querySelector('[data-move-session-to="pri-1/p1"] span')!.className).toContain("whitespace-normal");
  } finally {
    await page.unmount();
  }
  const merge = await mount(<Live />);
  try {
    await openSub(priorityMenu("pri-3"), '[data-act="merge"]');
    const list = document.querySelector('[data-sub-list="merge"]')!;
    expect(list.className).toContain("max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))]");
    expect(list.querySelector("[data-merge-into] span:last-child")!.className).toContain("whitespace-normal");
  } finally {
    await merge.unmount();
  }
}, 60_000);
