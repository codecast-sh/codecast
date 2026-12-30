// Whose a flow is to change. A published flow is filed under its team's workspace and carries its author's user id; the
// author edits it while they hold that workspace. Once they leave the team the row is the team's alone, as it stood, and
// a push of the same slug from the person who left makes a flow of their own.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { workspaceGrantsAccess } from "./accessKeys";

/** Whether `userId` holds the workspace a flow is filed under (a row from before keys is its owner's). */
export async function holdsFlow(ctx: { db: any }, userId: Id<"users">, row: Pick<Doc<"workflows">, "user_id" | "workspace">): Promise<boolean> {
  return row.workspace ? await workspaceGrantsAccess(ctx, userId, row.workspace) : String(row.user_id) === String(userId);
}

/** A person's own flows by slug, never one of a team they have left. Rejoining can make both the old team flow and a
 *  newer personal copy visible. */
export async function flowsBySlug(ctx: { db: any }, userId: Id<"users">, slug: string): Promise<Doc<"workflows">[]> {
  const rows: Doc<"workflows">[] = await ctx.db.query("workflows").withIndex("by_user_slug", (q: any) => q.eq("user_id", userId).eq("slug", slug)).collect();
  const held: Doc<"workflows">[] = [];
  for (const row of rows) if (await holdsFlow(ctx, userId, row)) held.push(row);
  return held;
}

/** The one flow a slug names for a person; refuses when it names two. */
export async function flowBySlug(ctx: { db: any }, userId: Id<"users">, slug: string): Promise<Doc<"workflows"> | null> {
  const rows = await flowsBySlug(ctx, userId, slug);
  if (rows.length > 1) throw new ConvexError(`More than one flow named ${slug} is accessible. Use a distinct slug.`);
  return rows[0] ?? null;
}
