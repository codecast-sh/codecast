// What each role's idle clock runs on, over the analyzer inputs' capped lists
// (orgInit.gatherInputs): the lists as read, what a role's scope or a session
// names past their caps, and whether a change could still be missing.
import { mapLimit } from "@codecast/shared/async";
import { isWholeWorkspaceRole } from "@codecast/shared/contracts/orgLead";
import { ANALYSIS_CAPS, IDLE_ROLE_DAYS } from "./lib/orgAnalysisCaps";
import { scopeIds } from "./lib/orgScope";
import { latestItemOf, scopeItemsOf } from "./orgHealth";
import type { ScopeIds, ScopeRows, SlimScan, WorkRows } from "./orgInputPages";

/** What the roles' clocks need of the work: each role's newest task or plan
 *  change, the projects and plans, and the tasks a scanned session is bound
 *  to. `complete`: no change since a role would count as idle was left out. */
export type ScopeWork = { latest: Record<string, number | null>; projects: string[]; plans: any[]; tasks: any[]; complete: boolean };
/** The items a role's scope or a session names that the capped lists do not hold. */
export function scopeIdsPastCaps(rows: WorkRows, scan: SlimScan): ScopeIds {
  const { projects, scope_plans, work } = rows;
  if (!projects || !scope_plans || !work) return { projects: [], plans: [], tasks: [] };
  const past = (cut: boolean, held: any[], wanted: Array<unknown>) => {
    if (!cut) return [];
    const ids = new Set(held.map((r) => String(r._id)));
    return Array.from(new Set(wanted.filter(Boolean).map(String))).filter((id) => !ids.has(id));
  };
  const scopes = scan.roles.filter((r) => !isWholeWorkspaceRole(r)).map((r) => scopeIds(r.scope));
  return {
    projects: past(rows.truncated.projects, projects, scopes.flatMap((s) => s.project_ids)),
    // A task filed under a plan alone reaches its project through it.
    plans: past(rows.truncated.plans, scope_plans, [...scopes.flatMap((s) => s.plan_ids), ...work.tasks.filter((t) => !t.project_id).map((t) => t.plan_id), ...scan.sessions.map((s) => s.active_plan_id)]),
    tasks: past(rows.truncated.tasks, work.tasks, scan.sessions.map((s) => s.active_task_id)),
  };
}
/** Those items, read by id in this workspace, a run of them per query. */
export async function readPastCaps(ids: ScopeIds, read: (ids: ScopeIds) => Promise<ScopeRows | null>): Promise<{ rows: ScopeRows; all: boolean }> {
  const asks = (["projects", "plans", "tasks"] as const).flatMap((table) => {
    const wanted = ids[table].slice(0, ANALYSIS_CAPS.scope_items);
    return Array.from({ length: Math.ceil(wanted.length / SCOPE_IDS_PER_READ) }, (_, i): ScopeIds => ({ projects: [], plans: [], tasks: [], [table]: wanted.slice(i * SCOPE_IDS_PER_READ, (i + 1) * SCOPE_IDS_PER_READ) }));
  });
  const got = await mapLimit(asks, 4, read);
  const found = got.filter((g): g is ScopeRows => !!g);
  return {
    rows: { projects: found.flatMap((g) => g.projects), plans: found.flatMap((g) => g.plans), tasks: found.flatMap((g) => g.tasks) },
    all: found.length === got.length && Object.values(ids).every((list) => list.length <= ANALYSIS_CAPS.scope_items),
  };
}
const SCOPE_IDS_PER_READ = 100;
export function scopeWorkOf(rows: WorkRows, scan: SlimScan | null, past: { rows: ScopeRows; all: boolean }, now: number): ScopeWork | null {
  if (!scan || !rows.projects || !rows.scope_plans || !rows.work || rows.changes_read_since === null) return null;
  const once = (list: any[]) => Array.from(new Map(list.map((r) => [String(r._id), r])).values());
  const all = { projects: new Set([...rows.projects.map((p) => String(p._id)), ...past.rows.projects]), plans: once([...rows.scope_plans, ...past.rows.plans]), tasks: once([...rows.work.tasks, ...past.rows.tasks]) };
  const bound = new Set(scan.sessions.map((s) => s.active_task_id).filter(Boolean));
  return {
    latest: Object.fromEntries(scan.roles.filter((r) => !isWholeWorkspaceRole(r)).map((r) => [String(r._id), latestItemOf(scopeItemsOf(r.scope, all))])),
    projects: Array.from(all.projects),
    plans: all.plans.map((p) => ({ _id: p._id, project_id: p.project_id })),
    tasks: all.tasks.filter((t) => bound.has(String(t._id))).map((t) => ({ _id: t._id, project_id: t.project_id, plan_id: t.plan_id })),
    complete: past.all && rows.changes_read_since <= now - IDLE_ROLE_DAYS * 86_400_000,
  };
}
