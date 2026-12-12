// "Only my top priorities" (shared/contracts/priorityFocus): reading and
// changing each workspace's line, and why one session rings or is held. The
// gates that apply it are in lib/priorityFocus.ts.
//
// A write changes one workspace's line and merges here, so a device holding a
// stale copy never wipes what another one set.

import { mutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthenticatedUserId } from "./pendingMessages";
import { resolveConversationRef } from "./conversations";
import { canAccessConversation } from "./lib/access";
import { heldKeysFor } from "./lib/accessKeys";
import { focusExplain, type FocusVerdict } from "./lib/priorityFocus";
import { focusTopFor, setFocusTop, type PriorityFocus } from "@codecast/shared/contracts/priorityFocus";

export type FocusLine = { workspace: string; name: string; top: number | null };

/** Each workspace the person works in (Personal and each team), with its line: a top N, or null for All. */
export const get = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<FocusLine[] | null> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return null;
    const focus = (await ctx.db.get(userId))?.priority_focus;
    const lines: FocusLine[] = [];
    for (const workspace of await heldKeysFor(ctx, userId)) {
      const teamId = workspace.startsWith("team:") ? ctx.db.normalizeId("teams", workspace.slice(5)) : null;
      const name = teamId ? ((await ctx.db.get(teamId))?.name ?? "Team") : "Personal";
      lines.push({ workspace, name, top: focusTopFor(focus, workspace) });
    }
    return lines.sort((a, b) => (a.name === "Personal" ? 1 : b.name === "Personal" ? -1 : a.name.localeCompare(b.name)));
  },
});

/**
 * Set one workspace's line: `top` a number for that many of the person's
 * priorities there, null for All. `workspace` is a key ("team:…", "user:…")
 * or a team's name. Returns every line as it now stands.
 */
export const set = mutation({
  args: { api_token: v.optional(v.string()), workspace: v.string(), top: v.union(v.number(), v.null()) },
  handler: async (ctx, args): Promise<PriorityFocus> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    const held = await heldKeysFor(ctx, userId);
    let workspace = args.workspace.trim();
    if (!held.has(workspace)) {
      const wanted = workspace.toLowerCase();
      if (wanted === "personal") workspace = `user:${userId}`;
      else {
        for (const key of held) {
          const teamId = key.startsWith("team:") ? ctx.db.normalizeId("teams", key.slice(5)) : null;
          if (teamId && (await ctx.db.get(teamId))?.name?.toLowerCase() === wanted) workspace = key;
        }
      }
    }
    if (!held.has(workspace)) throw new Error(`You are not in a workspace called ${args.workspace}`);
    const focus = setFocusTop((await ctx.db.get(userId))?.priority_focus, workspace, args.top);
    await ctx.db.patch(userId, { priority_focus: focus.length ? focus : undefined });
    return focus;
  },
});

/** Why one session's alerts to the caller ring or are held under their lines. */
export const why = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.string() },
  handler: async (ctx, args): Promise<(FocusVerdict & { title: string }) | null> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    const conv = await resolveConversationRef(ctx as any, args.conversation_id, userId);
    if (!user || !conv || !(await canAccessConversation(ctx as any, userId, conv))) return null;
    return { ...(await focusExplain(ctx, user, conv)), title: conv.title ?? "Session" };
  },
});
