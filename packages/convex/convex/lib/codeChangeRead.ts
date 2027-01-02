// Reading a code change's record: who may, which one a reference names, and whether it is open
// (docs/architecture/changes.md CH6, CH14).
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { changeRefOf, type CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { workspaceGrantsAccess } from "./accessKeys";
import { runLive } from "./runLive";

export type CodeChange = Doc<"code_changes">;
type Ctx = { db: any };

/** A refusal in words the caller reads, with the code the CLI route answers a status for. */
export const changeRefusal = (code: "INVALID" | "CONFLICT" | "NOT_FOUND" | "FORBIDDEN", message: string) => new ConvexError({ code, message });

/** Whoever holds the change's workspace key, its owner like anyone else. */
export const canReadChange = (ctx: Ctx, userId: Id<"users">, change: Pick<CodeChange, "workspace">): Promise<boolean> => workspaceGrantsAccess(ctx, userId, change.workspace);

/** The change `chg-N` or a row id names, whoever may read it. */
export async function changeByRef(ctx: Ctx, ref: string): Promise<CodeChange | null> {
  const short = changeRefOf(ref);
  if (short) return await ctx.db.query("code_changes").withIndex("by_short_id", (q: any) => q.eq("short_id", short)).first();
  const id = ctx.db.normalizeId("code_changes", ref.trim());
  return id ? await ctx.db.get(id) : null;
}

/** The change a pull request of a repository (`owner/name`, normalized) belongs to, whoever may read it. It is one change's, whatever workspace that one is in (CH6). */
export const changeOfPull = async (ctx: Ctx, repository: string, number: number): Promise<CodeChange | null> =>
  await ctx.db.query("code_changes").withIndex("by_repository_pr", (q: any) => q.eq("repository", repository).eq("pr_number", number)).order("desc").first();

/** The change a caller may read, or the one refusal: not there and not theirs read the same. */
export async function requireChange(ctx: Ctx, userId: Id<"users">, ref: string): Promise<CodeChange> {
  const change = await changeByRef(ctx, ref);
  if (!change || !(await canReadChange(ctx, userId, change))) throw changeRefusal("NOT_FOUND", `${ref} not found`);
  return change;
}

/** Open: it has not landed, and nobody dropped it. A closed pull request does not end it. */
export const changeOpen = (c: Pick<CodeChange, "landed_at" | "closed_at">): boolean => !c.landed_at && !c.closed_at;

/** Dropped by a person. A landing outranks it, since main is the fact. */
export const isDropped = (c: Pick<CodeChange, "landed_at" | "closed_at">): boolean => !!c.closed_at && !c.landed_at;

/** Whether a change may say what a stored pull request does: it is in that pull request's team, or its owner may read it. */
export async function changeMayFollow(ctx: Ctx, change: Pick<CodeChange, "user_id" | "workspace">, pull: Pick<Doc<"pull_requests">, "team_id">): Promise<boolean> {
  const team = `team:${pull.team_id}`;
  return change.workspace === team || (await workspaceGrantsAccess(ctx, change.user_id, team));
}

/** Taken for a start that has not happened yet (CH7): it is in no list and counts as open nowhere. One a person made is not. */
export const changeReserved = (c: Pick<CodeChange, "started_at" | "source">): boolean => !c.started_at && c.source !== "named";

/** A task's changes, newest first. */
export async function changesOfTask(ctx: Ctx, taskId: Id<"tasks">): Promise<CodeChange[]> {
  return await ctx.db.query("code_changes").withIndex("by_task", (q: any) => q.eq("task_id", taskId)).order("desc").collect();
}

/** The run shipping a change now, if any. */
export async function liveRunOfChange(ctx: Ctx, change: Pick<CodeChange, "current_run">): Promise<Doc<"workflow_runs"> | null> {
  const run: Doc<"workflow_runs"> | null = change.current_run ? await ctx.db.get(change.current_run) : null;
  return run && runLive(run) ? run : null;
}

/** What a list draws. The sessions behind a change, its run and its link's token are left for the page, which judges each. */
export function changeRow(change: CodeChange): CodeChangeRow {
  const { _creationTime, writer_conversation_id, asked_by_conversation_id, current_run, share_token, shared_words, ...row } = change;
  return row;
}
