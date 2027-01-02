// Reading the priority pass's reply (lib/priorityPass.ts): what of it names
// records the input shows, and what is left out and why. Pure.

import type { PriorityPassOutput, PriorityProposal } from "@codecast/shared/contracts/priorities";
import { PRIORITY_NEW_TASKS_MAX } from "@codecast/shared/contracts/priorities";
import { parseJsonBlock } from "./anthropic";
import type { PriorityPassInput } from "./priorityPass";
import { passHeld } from "./priorityPassHeld";

/** Every task and plan the input shows, by short id: a reply may link only these. */
function knownWork(input: PriorityPassInput): { tasks: Set<string>; plans: Set<string> } {
  const tasks = new Set<string>();
  const plans = new Set<string>();
  for (const p of input.priorities) {
    for (const t of p.tasks) tasks.add(t.short_id);
    for (const pl of p.plans) {
      plans.add(pl.short_id);
      for (const t of pl.critical ?? []) tasks.add(t.short_id);
    }
  }
  for (const s of input.sessions) {
    for (const t of s.tasks) tasks.add(t.short_id);
    for (const pl of s.plans ?? []) plans.add(pl.short_id);
  }
  for (const c of input.calls) for (const t of c.tasks ?? []) tasks.add(t.short_id);
  return { tasks, plans };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
/** The longest title a new task may have. */
const NEW_TASK_TITLE_CHARS = 200;
/** The most `why` excerpts kept per priority, and the most characters of each. */
const WHY_MAX = 5;
const WHY_CHARS = 500;
/** A reply's `why` (asked only behind the priority cards experiment): its excerpts, as a field to spread, or nothing. */
const whyOf = (v: unknown): { why?: string[] } => {
  const why = (Array.isArray(v) ? v : []).map(str).filter((s): s is string => !!s && s.length <= WHY_CHARS).slice(0, WHY_MAX);
  return why.length ? { why } : {};
};

/**
 * The reply as a pass output, keeping only what names records the input
 * shows. Null when the reply is not a pass output at all (the caller keeps
 * its cursor). `dropped` says what was left out and why.
 *
 * A proposal naming an unknown short id becomes a new priority (a dropped
 * proposal would lose its sessions for good: the next pass reads only newer
 * work). An existing short id is claimed once, by the first proposal that
 * keeps it or merges it away; a later claim becomes a new priority for the
 * same reason. A session, a task and a plan each go under one priority only,
 * and a session a priority lists is never also unassigned. At most
 * PRIORITY_NEW_TASKS_MAX new tasks are kept per priority.
 */
export function parsePriorityPassOutput(raw: unknown, input: PriorityPassInput): { output: PriorityPassOutput | null; dropped: string[] } {
  const obj = typeof raw === "string" ? parseJsonBlock(raw) : raw;
  const dropped: string[] = [];
  if (!obj || typeof obj !== "object" || !Array.isArray((obj as any).priorities)) return { output: null, dropped: ["reply: not a pass output"] };
  const existing = new Set(input.priorities.map((p) => p.short_id));
  const setAside = new Set(input.priorities.filter((p) => p.status === "set_aside").map((p) => p.short_id));
  const personDone = new Set(input.priorities.filter((p) => p.status_set_by === "person" || passHeld(p)).map((p) => p.short_id));
  const initiatives = new Set(input.initiatives.map((i) => i.short_id));
  const sessions = new Set([...input.sessions.map((s) => s.id), ...input.priorities.flatMap((p) => p.sessions.map((s) => s.id)), ...(input.unfiled ?? []).map((s) => s.id)]);
  const work = knownWork(input);

  const proposals: PriorityProposal[] = [];
  const claimed = new Set<string>(); // existing short ids proposed or merged away
  const mapped = new Set<string>();
  const linkedTasks = new Set<string>();
  const linkedPlans = new Set<string>();
  for (const [i, p] of ((obj as any).priorities as unknown[]).entries()) {
    const at = `priority ${i + 1}`;
    if (!p || typeof p !== "object") { dropped.push(`${at}: not an object`); continue; }
    const r = p as Record<string, unknown>;
    const title = str(r.title);
    const status = r.status;
    if (!title || (status !== "active" && status !== "done" && status !== "quiet")) { dropped.push(`${at}: no title or a status the pass may not set (${String(status)})`); continue; }
    let short_id = str(r.short_id) ?? undefined;
    if (short_id && !existing.has(short_id)) { dropped.push(`${at}: unknown short id ${short_id}, kept as a new priority`); short_id = undefined; }
    if (short_id && claimed.has(short_id)) { dropped.push(`${at}: ${short_id} already proposed or merged, kept as a new priority`); short_id = undefined; }
    if (short_id) claimed.add(short_id);

    const merges: string[] = [];
    for (const m of Array.isArray(r.merges) ? r.merges : []) {
      const id = str(m);
      if (!id || !existing.has(id) || id === short_id || claimed.has(id)) { dropped.push(`${at}: merge of ${String(m)} (unknown, itself or already claimed)`); continue; }
      if (setAside.has(id)) { dropped.push(`${at}: merge of ${id}, which the person set aside`); continue; }
      if (personDone.has(id)) { dropped.push(`${at}: merge of ${id}, whose status the person set (done, closed, hidden or reopened) or its own session runs`); continue; }
      claimed.add(id);
      merges.push(id);
    }
    let serves = str(r.serves);
    if (serves && !initiatives.has(serves)) { dropped.push(`${at}: serves unknown goal ${serves}`); serves = null; }

    const mappedHere: string[] = [];
    for (const raw of Array.isArray(r.sessions) ? r.sessions : []) {
      const id = str(raw);
      if (!id || !sessions.has(id)) { dropped.push(`${at}: unknown session ${String(raw)}`); continue; }
      if (mapped.has(id)) { dropped.push(`${at}: session ${id} already mapped`); continue; }
      mapped.add(id);
      mappedHere.push(id);
    }

    const tasks: PriorityProposal["tasks"] = [];
    for (const raw of Array.isArray(r.tasks) ? r.tasks : []) {
      const id = str((raw as any)?.id);
      if (!id || !work.tasks.has(id)) { dropped.push(`${at}: unknown task ${String(id)}`); continue; }
      if (linkedTasks.has(id)) { dropped.push(`${at}: task ${id} already under another priority`); continue; }
      linkedTasks.add(id);
      tasks.push({ id, critical: (raw as any).critical === true });
    }
    const plans: string[] = [];
    for (const raw of Array.isArray(r.plans) ? r.plans : []) {
      const id = str(raw);
      if (!id || !work.plans.has(id)) { dropped.push(`${at}: unknown plan ${String(raw)}`); continue; }
      if (linkedPlans.has(id)) { dropped.push(`${at}: plan ${id} already under another priority`); continue; }
      linkedPlans.add(id);
      plans.push(id);
    }
    const new_tasks: PriorityProposal["new_tasks"] = [];
    for (const raw of Array.isArray(r.new_tasks) ? r.new_tasks : []) {
      const title = str((raw as any)?.title);
      if (!title || title.length > NEW_TASK_TITLE_CHARS) { dropped.push(`${at}: a new task with no title or one too long`); continue; }
      if (new_tasks.length >= PRIORITY_NEW_TASKS_MAX) { dropped.push(`${at}: new task "${title}" past ${PRIORITY_NEW_TASKS_MAX}`); continue; }
      new_tasks.push({ title, critical: (raw as any).critical === true });
    }

    // Call action item ids: kept as written, resolved against the calls the prompt showed when the plan is made (mergePriorities).
    const calls = [...new Set((Array.isArray(r.calls) ? r.calls : []).map(str).filter((s): s is string => !!s))];

    const rank = Number.isInteger(r.rank) && (r.rank as number) >= 1 ? (r.rank as number) : proposals.length + 1;
    proposals.push({
      ...(short_id ? { short_id } : {}),
      title,
      summary: str(r.summary) ?? "",
      status,
      ...(merges.length ? { merges } : {}),
      serves,
      rank,
      sessions: mappedHere,
      tasks,
      plans,
      new_tasks,
      ...whyOf(r.why),
      ...(calls.length ? { calls } : {}),
    });
  }

  const unassigned: PriorityPassOutput["unassigned"] = [];
  for (const u of Array.isArray((obj as any).unassigned) ? (obj as any).unassigned : []) {
    const id = str(u?.session);
    if (!id || !sessions.has(id) || (u.kind !== "standing" && u.kind !== "one_off")) { dropped.push(`unassigned: unknown session or kind ${String(id)}`); continue; }
    if (mapped.has(id)) { dropped.push(`unassigned: ${id} is mapped to a priority`); continue; }
    unassigned.push({ session: id, kind: u.kind });
  }
  return { output: { priorities: proposals, unassigned }, dropped };
}
