// A Ship press before its run, and the changes a session could press (docs/architecture/changes.md CH10). Reads only.
import type { Doc, Id } from "../_generated/dataModel";
import { canReadChange, changeOpen, type CodeChange } from "./codeChangeRead";
import { normalizeRepository } from "./gitRefs";
import { verdictAt, verdictPerson } from "./taskVerdicts";

type Ctx = { db: any };

/** How long a Ship press waits for the run it asks for: the session starts it within a turn. */
export const PRESS_CLAIM_MS = 60 * 60 * 1000;
/** How many of a session's newest presses, and of its changes, are read. */
const PRESSES = 10, CHANGES = 50;

/** The open changes a session ships or wrote part of in a repository, newest first, as far as this person reads them. */
export async function changesOfSession(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">, repo: string): Promise<CodeChange[]> {
  const repository = normalizeRepository(repo);
  const ships: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_writer", (q: any) => q.eq("writer_conversation_id", conversationId)).order("desc").take(CHANGES);
  const wrote: Doc<"code_change_writers">[] = await ctx.db.query("code_change_writers").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).order("desc").take(CHANGES);
  const rows = new Map(ships.map((c) => [String(c._id), c]));
  for (const w of wrote) if (!rows.has(String(w.change_id))) { const c: CodeChange | null = await ctx.db.get(w.change_id); if (c) rows.set(String(c._id), c); }
  const out: CodeChange[] = [];
  for (const c of rows.values()) if (changeOpen(c) && c.repository === repository && (await canReadChange(ctx, userId, c))) out.push(c);
  return out.sort((a, b) => b._creationTime - a._creationTime);
}

const untaken = (p: Doc<"change_approvals">) => p.source === "ship_press" && !p.workflow_run_id && !p.revoked_at;

/** The presses for a change no run has taken yet, newest first. */
export async function pressesFor(ctx: Ctx, change: Id<"code_changes">, now: number): Promise<Doc<"change_approvals">[]> {
  const rows: Doc<"change_approvals">[] = await ctx.db.query("change_approvals").withIndex("by_change_key", (q: any) => q.eq("change_id", change)).collect();
  return rows.filter((p) => untaken(p) && p.created_at >= now - PRESS_CLAIM_MS && p.created_at <= now).sort((a, b) => b.created_at - a.created_at);
}

/** The presses of a session no run has taken yet, newest first. */
export async function openPressesOf(ctx: Ctx, conversationId: Id<"conversations">, now: number): Promise<Doc<"change_approvals">[]> {
  const rows: Doc<"change_approvals">[] = await ctx.db.query("change_approvals").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId).gte("created_at", now - PRESS_CLAIM_MS).lte("created_at", now)).order("desc").take(PRESSES);
  return rows.filter(untaken);
}

/** Whether whoever gave this answer has pressed Ship on the change since: the press is their newer word (rule 12). Another person's press overrules nobody. */
export async function pressedSince(ctx: Ctx, run: Pick<Doc<"workflow_runs">, "change_id">, answer: Doc<"session_decisions">): Promise<boolean> {
  if (!run.change_id) return false;
  const rows: Doc<"change_approvals">[] = await ctx.db.query("change_approvals").withIndex("by_change_key", (q: any) => q.eq("change_id", run.change_id)).collect();
  return rows.some((p) => p.source === "ship_press" && !p.revoked_at && p.created_at > verdictAt(answer) && String(p.user_id) === verdictPerson(answer));
}
