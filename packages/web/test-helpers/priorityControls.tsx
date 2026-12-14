// The fixtures and helpers the priority controls' mount tests share
// (components/priorities/PriorityControls.mount.test.tsx and
// PriorityLifecycle.mount.test.tsx): the priorities they act on, the list as
// /priorities draws it, the store's dispatch captured, and the presses and
// reads. A test file installs the DOM and the backend (missingBackend.tsx)
// first, then imports this with `await import`, as test-helpers/prioritiesList.
import React from "react";
import { MemoryRouter } from "react-router";
import { useInboxStore } from "../store/inboxStore";
import { PrioritiesView } from "../components/priorities/PrioritiesPage";
import { usePriorities } from "../hooks/usePriorities";
import { lastDays } from "../lib/priorityList";
import { expect } from "bun:test";
import { fixtureId, mountSurface, TEAM_ID, VIEWER_ID } from "./missingBackend";
import { counts, sess, task } from "./prioritiesList";
export { counts, fixtureId, sess, task, TEAM_ID, VIEWER_ID };

const { act } = React as any;

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const NOW = Date.now();
export const days = lastDays(10, NOW);
export const MATE = fixtureId("teammate");

export const FEED = sess("feed01", "Eval feed redesign", "dormant", 1);
export const base = { summary: "", person_pos: null, rank_source: "ai", serves: null, workspace: `team:${TEAM_ID}`, user_id: VIEWER_ID, owner: "Dana Viewer", owner_image: null, mine: true, first_seen_at: NOW - 3 * DAY, last_active_at: NOW, done_at: null, session_count_more: false, status: "active", status_set_by: "pass", correction_pending: false };
/** A priority row over its items (the flat model): its sessions and their count follow its session items. */
export const row = (id: number, title: string, rank: number | null, items: any[], extra: Record<string, unknown> = {}) => {
  const sessions = items.filter((i) => i.kind === "session");
  return {
    ...base, _id: fixtureId(`pri${id}`), short_id: `pri-${id}`, title, rank, ai_rank: rank, items, counts: counts(items),
    sessions: sessions.map((s) => ({ short_id: s.short_id, title: s.title })), session_count: sessions.length, ...extra,
  };
};

export const rows = () => [
  row(1, "Cam's eval requests flow", 1, [FEED, task("ct-101", "Work the open eval requests", "open", "high"), task("ct-102", "Change request flow design", "open", "high")]),
  row(2, "One simple ship flow", 2, [task("ct-201", "Auto-deploy from main", "open", "high"), task("ct-202", "Deploy notes", "open", "low")]),
  row(3, "Cut eval spend", 3, [task("ct-301", "Deploy drops the eval job", "open", "high")]),
  row(4, "Sam's own priority", 1, [sess("samses", "Sam's session", "dormant", 1, { mine: false, started_by_viewer: false })], {
    user_id: MATE, owner: "Sam Teammate", mine: false,
  }),
  row(5, "An old set-aside one", null, [task("ct-501", "Old", "open", "high")], { status: "set_aside" }),
];

/** What the store dispatched since the last reset, in order. */
export const calls: Array<[string, unknown[]]> = [];
/** Each test's start: no locks, the dispatch captured, the rows in the store, everyone shown unless a view was chosen. */
export function resetPriorities() {
  calls.length = 0;
  // The stub dispatch never settles a write's locks (lib/dispatchBinding does), so each test starts with none.
  useInboxStore.setState({ pending: {} } as any);
  const st = useInboxStore.getState() as any;
  st._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return null; });
  st.syncTable("priorities", rows());
  // A file that never chose a view sees everyone's rows; a view a test chose stays.
  if (!st.clientState?.ui?.priorities_view) setView(undefined);
}

/** The list as /priorities draws it, read from the store so each paint shows. */
export function Live({ layout = "wide" }: { layout?: "wide" | "phone" }) {
  const live = usePriorities();
  return <PrioritiesView rows={live} history={{ days, lanes: [] } as any} layout={layout} />;
}
export const mount = (node: React.ReactNode) => mountSurface(<MemoryRouter initialEntries={["/priorities"]}>{node}</MemoryRouter>);

export const stored = (id: string) => (Object.values(useInboxStore.getState().priorities) as any[]).find((r) => r.short_id === id);
export const block = (id: string) => document.querySelector(`li[data-priority="${id}"]`) as HTMLElement;
export const itemLine = (id: string, item: string) => block(id).querySelector(`li[data-item="${item}"]`) as HTMLElement;
export const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true })); });
export const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
export const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
export const item = (sel: string) => document.querySelector(`[role="menuitem"]${sel}`) as HTMLElement;
export async function choose(trigger: Element, sel: string) {
  await key(trigger, "Enter");
  const it = item(sel);
  expect(it).not.toBeNull();
  await press(it);
  await tick();
}
export async function openSub(trigger: Element, sub: string) {
  await key(trigger, "Enter");
  await press(item(sub));
  await tick();
}
export const dispatched = async (name: string) => {
  for (let i = 0; i < 50 && !calls.some(([a]) => a === name); i++) await tick();
  return calls.filter(([a]) => a === name).map(([, args]) => args);
};
export const openPast = () => press(document.querySelector("[data-past-toggle]")!);
export const openSleeping = () => press(document.querySelector("[data-sleeping-toggle]")!);
export const acts = (el: Element) => [...el.querySelectorAll("[data-row-act]")].map((b) => b.getAttribute("data-row-act"));
export const rowAct = (id: string, act: string) => block(id).querySelector(`[data-row-act="${act}"]`) as HTMLElement;
/** The last composer opened: its mode and the text it was prefilled with. */
export const lastCompose = () => { const c = (useInboxStore.getState() as any).composes.at(-1); return c && { mode: c.mode, text: c.initialQuery as string, start: c.context?.start }; };
export const priorityMenu = (id: string) => block(id).querySelector(`[data-priority-menu="${id}"]`)!;
export const ranks = () => [...document.querySelectorAll("li[data-priority]")].filter((li) => li.getAttribute("data-status") === "active").map((li) => `${li.getAttribute("data-priority")}#${li.querySelector("[data-rank-source]")?.textContent}`);

export async function typeInto(el: HTMLTextAreaElement | HTMLInputElement, text: string) {
  await act(async () => { el.value = text; el.dispatchEvent(new window.Event("input", { bubbles: true })); });
}
/** A view that chose everyone: filters never chosen show only the viewer's own (lib/priorityFilters storedFilters). */
export const EVERYONE = { filters: { people: [] } };
/** The viewer's view, everyone shown unless `v` names filters. */
export const setView = (v: Record<string, unknown> | undefined) => useInboxStore.setState((st: any) => ({ clientState: { ...st.clientState, ui: { ...st.clientState.ui, priorities_view: { ...EVERYONE, ...v } } } }));
