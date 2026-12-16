// The /priorities list's test fixtures, shared by components/priorities/PrioritiesPage.mount.test.tsx and
// PrioritiesLines.mount.test.tsx: rows shaped like priorities.list's contract, its history, and the views
// and helpers over them. A test file installs the DOM and the backend (missingBackend.tsx) first, then
// imports this with `await import`, so the app modules below load against them.
import React from "react";
import { MemoryRouter } from "react-router";
import { useInboxStore } from "../store/inboxStore";
import { PrioritiesView } from "../components/priorities/PrioritiesPage";
import { lastDays } from "../lib/priorityList";
import { taskItemState } from "../lib/priorityLive";
import { isCriticalTask, sessionFinished, sessionInFlight, taskInFlight, type PrioritySessionState } from "@codecast/shared/contracts/priorities";
import { itemStateOfSession } from "@codecast/shared/contracts/priorityDerive";
import { fixtureId, mountSurface, TEAM_ID, VIEWER_ID } from "./missingBackend";


export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const NOW = Date.now();
export const days = lastDays(10, NOW);

/** A session item (PrioritySessionItem): `state` is the server's session state; the item's own state follows it (itemStateOfSession). */
export const sess = (tag: string, title: string, state: PrioritySessionState, ageHours: number, extra: Record<string, unknown> = {}) => ({
  kind: "session" as const, id: fixtureId(tag), short_id: `jx7${tag}`.slice(0, 7), title, state: itemStateOfSession(state), session_state: state,
  mine: true, started_by_viewer: true, last_active_at: NOW - ageHours * HOUR, ...extra,
});
/** A task item (PriorityTaskItem); critical follows its priority (high or urgent). Made a day ago: its line reads "1d ago". */
export const task = (shortId: string, title: string, status = "open", priority = "medium", extra: Record<string, unknown> = {}) => ({
  kind: "task" as const, id: `tk${shortId.replace(/\D/g, "")}`, short_id: shortId, title, status, priority, critical: isCriticalTask({ priority, status }),
  state: taskItemState(status), last_active_at: NOW - 2 * HOUR, created_at: NOW - DAY, by: "pass", ...extra,
});
/** A plan item (PriorityPlanItem). */
export const plan = (shortId: string, title: string, done: number, total: number, extra: Record<string, unknown> = {}) => ({
  kind: "plan" as const, id: `pl${shortId.replace(/\D/g, "")}`, short_id: shortId, title, status: done === total ? "done" : "active", done, total,
  state: done === total ? "done" : done === 0 ? "unstarted" : "idle", last_active_at: NOW - 3 * HOUR, by: "pass", ...extra,
});
export const PL_1075 = plan("pl-1075", "Every change merges green through one flow", 24, 37);
export const base = { summary: "", person_pos: null, rank_source: "ai", serves: null, workspace: `team:${TEAM_ID}`, user_id: VIEWER_ID, owner: "Dana Viewer", owner_image: null, mine: true, first_seen_at: NOW - 3 * DAY, last_active_at: NOW, done_at: null, session_count: 0, session_count_more: false, sessions: [] as any[], status: "active", status_set_by: "pass", correction_pending: false, steps: [] as any[] };
/** A row's counts over its items: its critical tasks (and the tasks its sessions stand for), and its work path (its tasks and sessions). */
export const counts = (items: any[]) => {
  const tasks = items.flatMap((i) => (i.kind === "task" ? [{ priority: i.priority, status: i.status }] : i.kind === "session" && i.task_priority ? [{ priority: i.task_priority, status: i.task_status }] : []));
  const critical = tasks.filter(isCriticalTask);
  const own = items.filter((i) => i.kind === "task");
  const sessions = items.filter((i) => i.kind === "session");
  return {
    critical_done: critical.filter((t) => t.status === "done").length, critical_total: critical.length,
    finished: own.filter((t) => t.status === "done").length + sessions.filter((s) => sessionFinished(s.session_state)).length,
    in_flight: own.filter((t) => taskInFlight(t.status)).length + sessions.filter((s) => sessionInFlight(s.session_state)).length,
  };
};
export const row = (id: number, title: string, rank: number | null, items: any[], extra: Record<string, unknown> = {}) => ({ ...base, _id: `p${id}`, short_id: `pri-${id}`, title, rank, ai_rank: rank, items, counts: counts(items), ...extra });

/**
 * Puts the conversations `tags` name in the store as the sidebar files them
 * under Needs You (blocked on the viewer, theirs): only such a row makes an
 * item read Needs you. The viewer's own session the store does not hold reads
 * idle, whatever the server says. Returns the cleanup.
 */
export function seedNeedsYou(...tags: string[]): () => void {
  const asking = { message_count: 4, status: "completed", updated_at: NOW - 10 * 60_000, last_turn_at: NOW - 11 * 60_000, user_id: VIEWER_ID, thread_state_status: "blocked", thread_state_at: NOW - 10 * 60_000 };
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, ...Object.fromEntries(tags.map((t) => [fixtureId(t), { _id: fixtureId(t), title: t, ...asking }])) } }));
  return () => useInboxStore.setState((s: any) => {
    const rest = { ...s.sessions };
    for (const t of tags) delete rest[fixtureId(t)];
    return { sessions: rest };
  });
}

export const DRIVER = sess("drive1", "Deploy redesign", "dormant", 1);
export const ROWS = [
  row(1, "Cam's eval requests flow", 1, [
    sess("evalrq", "Eval Requests", "dormant", 5),
    sess("crflow", "Change requests flow design", "needs_you", 1),
    task("ct-101", "Work the open eval requests", "open", "high"),
    task("ct-102", "Old polish", "done", "low", { last_active_at: NOW - DAY }),
  ]),
  row(2, "One simple ship flow", 2, [
    DRIVER,
    sess("review1", "Review · ct-9001 red main", "killed", 21),
    sess("review3", "Review · ct-9003 web deploys", "idle", 2),
    // Made four days ago: older than the plan's last activity (3h), so the plan lists before it.
    task("ct-201", "Auto-deploy from main", "in_progress", "high", { created_at: NOW - 4 * DAY }),
    task("ct-202", "Red main reaches the Release Captain", "open", "high"),
    task("ct-203", "Direct pushes move onto change flow", "open", "urgent"),
    PL_1075,
  ]),
  row(3, "Cut eval spend", 3, [
    sess("evalcost", "Eval cost reduction", "working", 0),
    task("ct-301", "Deploy drops the eval job", "open", "high"),
    task("ct-302", "Grader budget", "open", "low"),
  ]),
  // The server says these two ask; only the ones a test seeds into the sidebar's Needs You (seedNeedsYou) read Needs you.
  row(4, "Priorities for Union", 4, [
    sess("calib1", "Priorities feature build", "needs_you", 3),
    sess("mapping", "Session mapping", "needs_you", 7),
  ]),
  row(5, "Trustworthy eval suite", 5, [
    task("ct-501", "Get grader faults under 10%", "open", "high"),
    task("ct-502", "Re-measure grader faults", "done", "high", { last_active_at: NOW - 2 * DAY }),
  ], { first_seen_at: NOW - 20 * DAY }),
  row(6, "An old finished thing", null, [task("ct-601", "Done long ago", "done", "high")], { status: "done", done_at: NOW - 3 * DAY }),
];
export const at = (n: number) => days.map((_, i) => (i === days.length - 1 ? n : 0));
export const HISTORY = {
  days,
  lanes: [
    { key: "pri-1", short_id: "pri-1", title: "Cam's eval requests flow", status: "active", workspace: `team:${TEAM_ID}`, counts: at(4), total: 4 },
    { key: "pri-2", short_id: "pri-2", title: "One simple ship flow", status: "active", workspace: `team:${TEAM_ID}`, counts: at(1), total: 1 },
    { key: "pri-4", short_id: "pri-4", title: "Priorities for Union", status: "active", workspace: `team:${TEAM_ID}`, counts: at(1), total: 1 },
    { key: "unassigned", short_id: null, title: "Unassigned", status: null, counts: at(4), total: 4 },
  ],
  unassigned_by_workspace: { [`team:${TEAM_ID}`]: at(4) },
  sessions: { jx7crflo: at(4) },
  unassigned_today: [
    { short_id: "jx7jamie", conversation_id: fixtureId("jamie"), title: "Jamie's workflow review", last_active_at: NOW - 60_000, count: 3 },
    { short_id: "jx7ship", conversation_id: fixtureId("shiprules"), title: "Shipping rules design", last_active_at: NOW - 2 * 60_000, count: 1 },
  ],
};

export const listOf = (priorities: unknown[], timing: { next_pass_at?: number | null; behind_by_ms?: number | null } = {}) =>
  ({ priorities, own_truncated: false, teammates_truncated: false, next_pass_at: null, behind_by_ms: null, ...timing });
/** /priorities asking for everyone: a viewer who never chose filters sees only their own (lib/priorityFilters storedFilters). */
export const EVERYONE_PATH = "/priorities?person=";
export const mount = (node: React.ReactNode, path = "/priorities") => mountSurface(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
export const order = (el: HTMLElement) => [...el.querySelectorAll("li[data-priority]")].map((n) => n.getAttribute("data-priority"));
export const view = (over: Record<string, unknown> = {}) => <PrioritiesView rows={ROWS as any} history={HISTORY as any} layout="wide" {...over} />;
export const block = (el: HTMLElement, id: string) => el.querySelector(`li[data-priority="${id}"]`) as HTMLElement;
/** Each item line's state, by short id, in the order drawn. */
export const states = (b: HTMLElement) => Object.fromEntries([...b.querySelectorAll("li[data-item]")].map((li) => [li.getAttribute("data-item"), li.getAttribute("data-state")]));
/** The item lines' short ids, in the order drawn. */
export const itemIds = (b: HTMLElement) => [...b.querySelectorAll("li[data-item]")].map((li) => li.getAttribute("data-item"));
