// A run of stale sibling sessions folds into one row (ct-105492).
//
// Four or more ADJACENT rows of one status section, all from one project and
// all quiet for a day, draw as a single "Outreach · 55" row, and Ctrl+J/K
// steps past the whole run in one press. A row that still asks for the person
// (pinned, marked unread, an open prompt, permission or decision, or the open
// session) is never folded: it breaks the run and keeps its own row.
//
// The panel (GlobalSessionPanel renderSection) and keyboard nav
// (visualOrderSessions) call the same function over the same section order,
// so the walk and the render agree. A run is folded by default; opening it
// writes `true` under its key in the inbox folds (toggleCollapsedSection), the
// same persisted state every collapsible group uses, so the choice survives a
// reload. The key names the section and project, not the members, so it holds
// while the run's membership changes.

export const STALE_RUN_MIN = 4;
export const STALE_RUN_AGE_MS = 24 * 60 * 60 * 1000;

type RunRow = { _id: string; updated_at: number; git_root?: string; project_path?: string };

export type StaleRun = { key: string; project: string; name: string; ids: string[]; open: boolean };

export function staleRunKey(sectionKey: string, project: string): string {
  return `stalerun_${sectionKey}_${project}`;
}

const projectOfRow = (s: RunRow) => s.git_root || s.project_path || "";

export function projectName(project: string): string {
  return project.split("/").filter(Boolean).pop() ?? project;
}

// Every foldable run in a section's rows, in order. `holds` says whether a row
// still asks for the person and so stays on its own row.
export function staleRunsOf<T extends RunRow>(
  rows: readonly T[],
  opts: { sectionKey: string; now: number; folds: Record<string, boolean>; holds: (s: T) => boolean },
): StaleRun[] {
  const runs: StaleRun[] = [];
  let start = 0;
  const foldable = (s: T) => !!projectOfRow(s) && opts.now - (s.updated_at ?? 0) > STALE_RUN_AGE_MS && !opts.holds(s);
  for (let i = 0; i <= rows.length; i++) {
    const s = rows[i];
    const continues = s && foldable(s) && i > start && projectOfRow(s) === projectOfRow(rows[start]) && foldable(rows[start]);
    if (continues) continue;
    if (i - start >= STALE_RUN_MIN && foldable(rows[start])) {
      const project = projectOfRow(rows[start]);
      const key = staleRunKey(opts.sectionKey, project);
      runs.push({ key, project, name: projectName(project), ids: rows.slice(start, i).map((r) => r._id), open: !!opts.folds[key] });
    }
    start = i;
  }
  return runs;
}

// The rows keyboard nav walks: each folded run's members dropped, so one press
// crosses it. Opened runs keep their members.
export function withoutFoldedRuns<T extends RunRow>(rows: readonly T[], runs: readonly StaleRun[]): T[] {
  const hidden = new Set(runs.filter((r) => !r.open).flatMap((r) => r.ids));
  return hidden.size ? rows.filter((s) => !hidden.has(s._id)) : [...rows];
}

// The person's open asks, as one predicate: rows the fold never takes.
export function staleRunHolds(state: {
  focusedId: string | null;
  pendingPermissions?: Record<string, { conversation_id?: string; status?: string } | undefined>;
  sessionDecisions?: Record<string, { conversation_id?: string; status?: string } | undefined>;
  sessionReads?: Record<string, { conversation_id?: string; manual_unread?: boolean } | undefined>;
}): (s: RunRow & { is_pinned?: boolean; awaiting_input?: boolean }) => boolean {
  const asked = new Set<string>();
  for (const p of Object.values(state.pendingPermissions ?? {})) if (p?.status === "pending" && p.conversation_id) asked.add(p.conversation_id);
  for (const d of Object.values(state.sessionDecisions ?? {})) if (d?.status === "pending" && d.conversation_id) asked.add(d.conversation_id);
  for (const r of Object.values(state.sessionReads ?? {})) if (r?.manual_unread && r.conversation_id) asked.add(r.conversation_id);
  return (s) => s._id === state.focusedId || !!s.is_pinned || !!s.awaiting_input || asked.has(s._id);
}
