/** A cause the role leads that grounding held on a fact (readiness needs_context): the lead's to answer, never a
 *  person's For you. `note` is grounding's own words, the question inside them. */
export type LineAsk = { task_id: string; short_id: string | null; title: string; note: string | null; findings: number };

/** A note that parks a cause until more findings come asks nobody anything (web lineInbox waitsForFindings). */
const WAITS_FOR_FINDINGS = /\bwaits? (?:for|on) more (?:signals|findings)\b/i;

/** The asks among a role's held tasks that its line owns, oldest first. */
export async function asksAmong(tasks: any[], owns: (task: any) => Promise<boolean>): Promise<LineAsk[]> {
  const seen = new Set<string>();
  const out: Array<LineAsk & { at: number }> = [];
  for (const task of tasks) {
    if (seen.has(String(task._id))) continue;
    seen.add(String(task._id));
    if (task.source !== "signal" || task.status !== "open" || task.workflow_run_id || task.readiness !== "needs_context") continue;
    if (WAITS_FOR_FINDINGS.test(task.readiness_note ?? "")) continue;
    if (!(await owns(task))) continue;
    out.push({ task_id: String(task._id), short_id: task.short_id ?? null, title: task.title, note: task.readiness_note?.trim() || null, findings: task.cause?.signal_count ?? 0, at: task.created_at ?? task._creationTime ?? 0 });
  }
  return out.sort((a, b) => a.at - b.at).map(({ at: _at, ...a }) => a);
}
