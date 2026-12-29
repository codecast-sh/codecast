// Whose a flow is to change. A published flow is filed under its team's workspace and carries its author's user id; the
// author edits it while they hold that workspace. Once they leave the team the row is the team's alone, as it stood, and
// a push of the same slug from the person who left makes a flow of their own.
import type { Doc, Id } from "../_generated/dataModel";
import { workspaceGrantsAccess } from "./accessKeys";

/** Whether `userId` holds the workspace a flow is filed under (a row from before keys is its owner's). */
export async function holdsFlow(ctx: { db: any }, userId: Id<"users">, row: Pick<Doc<"workflows">, "user_id" | "workspace">): Promise<boolean> {
  return row.workspace ? await workspaceGrantsAccess(ctx, userId, row.workspace) : String(row.user_id) === String(userId);
}

/** A person's own flow by slug, never one of a team they have left. */
export async function flowBySlug(ctx: { db: any }, userId: Id<"users">, slug: string): Promise<Doc<"workflows"> | null> {
  const rows: Doc<"workflows">[] = await ctx.db.query("workflows").withIndex("by_user_slug", (q: any) => q.eq("user_id", userId).eq("slug", slug)).collect();
  for (const row of rows) if (await holdsFlow(ctx, userId, row)) return row;
  return null;
}
