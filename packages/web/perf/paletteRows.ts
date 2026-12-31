// The command palette over a cache the size a busy account holds (measured on
// one on 2026-11-25): 2,700 sessions, 29,000 rows in the session index, 52,000
// tasks, 20,000 docs, 640 plans and 4,500 routines. PALETTE_SAMPLE names a JSON
// file of real rows per kind ({ sessions: [...], tasks: [...], ... }) to clone
// up to those counts instead of the synthetic rows; such a file holds private
// data and stays out of git.
export const PALETTE_SCALE = { sessions: 2700, sessionIndex: 29000, tasks: 52000, docs: 20000, plans: 640, agentTasks: 4500 };
export type PaletteKind = keyof typeof PALETTE_SCALE;
const WORDS = ["sync", "inbox", "palette", "deploy", "review", "typing", "search", "convex", "store", "release", "mobile", "audit", "fix", "ship", "plan", "docs", "call", "chat"];
const words = (i: number, n: number) => Array.from({ length: n }, (_, k) => WORDS[(i * 7 + k * 13) % WORDS.length]).join(" ");
/** The harness's own viewer, clock and session row, so the palette's rows belong to the same world. */
export type PaletteWorld = { me: string; now: number; session: Record<string, any>; convId: (i: number) => string };
function syntheticRow({ me, now, session, convId }: PaletteWorld, kind: PaletteKind, i: number): any {
  const at = now - i * 37_000;
  const base = { _id: `${kind.slice(0, 2)}7${String(i).padStart(29, "0")}`, _creationTime: at, updated_at: at, created_at: at, user_id: i % 5 ? me : "user_teammate", team_id: "team_perf", workspace: i % 3 ? "team:team_perf" : `user:${me}` };
  switch (kind) {
    case "sessions": return { ...session, ...base, _id: convId(i), title: `Session ${i}: ${words(i, 5)}`, project_path: `/src/p${i % 40}` };
    case "sessionIndex": return { _id: convId(PALETTE_SCALE.sessions + i), agent_type: "claude_code", first_prompt: `${words(i, 30)}`, idle_summary: words(i + 1, 12), message_count: 40 + (i % 300), project_path: `/src/p${i % 40}`, title: `Indexed ${i}: ${words(i, 4)}`, updated_at: at - 40 * 86_400_000 };
    case "tasks": return { ...base, short_id: `ct-${i}`, title: `Task ${i}: ${words(i, 6)}`, description: words(i, 120), status: ["open", "in_progress", "done", "dropped"][i % 4], priority: "medium", task_type: "task", triage_status: "active", project_path: `/src/p${i % 40}` };
    case "docs": return { ...base, title: `Doc ${i}: ${words(i, 5)}`, doc_type: i % 9 ? "note" : "plan", author_name: "Perf" };
    case "plans": return { ...base, short_id: `pl-${i}`, title: `Plan ${i}: ${words(i, 5)}`, status: i % 4 ? "active" : "done" };
    case "agentTasks": return { ...base, short_id: `tr-${i}`, title: `Routine ${i}: ${words(i, 4)}`, prompt: words(i, 40), status: i % 3 ? "completed" : "scheduled" };
  }
}
export function paletteRows(world: PaletteWorld, kind: PaletteKind, sample: any[] | undefined): any[] {
  const n = PALETTE_SCALE[kind];
  if (!sample?.length) return Array.from({ length: n }, (_, i) => syntheticRow(world, kind, i));
  return Array.from({ length: n }, (_, i) => {
    const row = sample[i % sample.length];
    const id = `${String(row._id).slice(0, 20)}${String(i).padStart(12, "0")}`;
    return { ...row, _id: id, title: `${row.title ?? ""} ${i}`, updated_at: (row.updated_at ?? world.now) - i * 1000 };
  });
}
