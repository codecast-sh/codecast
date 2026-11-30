// A session whose work belongs in another workspace's folder (ct-103570).
// The daemon reports the drift (reportFolderDrift), the agent moves the
// session with `cast migrate move --dir` (moveToFolder). The cores live in
// lib/folderMove.ts.

import { v } from "convex/values";
import { internalMutation, mutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { formatFolderDriftNotice } from "@codecast/shared/contracts";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { enqueuePendingMessage } from "./pendingMessages";
import {
  currentWorkspaceTeam,
  folderMoveRefusal,
  hideChildrenPage,
  CHILD_DEPTH_MAX,
  moveDirection,
  moveToFolderCore,
  targetWorkspaceTeam,
  workspaceLabel,
  type MoveResult,
} from "./lib/folderMove";

type Conv = Doc<"conversations">;

const folderArgs = {
  // The folder, absolute, and the checkout it is in, as the reporting machine resolved them.
  dir: v.string(),
  git_root: v.optional(v.string()),
  git_remote_url: v.optional(v.string()),
};

/**
 * The daemon saw a session's tool calls concentrate in another repo
 * (cli folderDrift.ts). When that repo's folder maps to a different
 * workspace than the session is in, the session's agent gets one notice
 * naming the command that moves it; a session is told at most once, ever.
 * Never for a team session, a subagent, a worker, or the hosted assistant.
 */
export const reportFolderDrift = mutation({
  args: { api_token: v.string(), session_id: v.string(), ...folderArgs },
  handler: async (ctx, args): Promise<{ nudged: boolean; reason?: "not_found" | "already_nudged" | "excluded" | "same_workspace" }> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const conv: Conv | null = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), auth.userId))
      .first();
    if (!conv) return { nudged: false, reason: "not_found" };
    if (conv.folder_nudge) return { nudged: false, reason: "already_nudged" };
    if (conv.spawned_by_conversation_id || (await folderMoveRefusal(ctx, conv))) return { nudged: false, reason: "excluded" };
    const from = currentWorkspaceTeam(conv);
    const to = await targetWorkspaceTeam(ctx, conv.user_id, args);
    if (moveDirection(from, to) === "same") return { nudged: false, reason: "same_workspace" };
    const now = Date.now();
    await enqueuePendingMessage(ctx, conv, conv.user_id, {
      content: formatFolderDriftNotice({ dir: args.dir, from: await workspaceLabel(ctx, from), to: await workspaceLabel(ctx, to) }),
      client_id: `folder-drift:${conv._id}`,
    });
    await ctx.db.patch(conv._id, { folder_nudge: { dir: args.dir, at: now } });
    return { nudged: true };
  },
});

/**
 * `cast migrate move [session] --dir <path>`: move a session to a folder,
 * and so to the workspace that folder maps to. Owner only. Into personal or
 * within one workspace it moves now; into a team it waits on the owner's
 * card. See lib/folderMove.ts moveToFolderCore.
 */
export const moveToFolder = mutation({
  args: {
    api_token: v.string(),
    // Any conversation ref: convex id, short id or session id.
    session: v.string(),
    ...folderArgs,
  },
  handler: async (ctx, args): Promise<MoveResult> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const conv = (await findConversationByAnyRefWhere(ctx, args.session, (c: any) => String(c.user_id) === String(auth.userId))) as Conv | null;
    if (!conv) throw new Error(`${args.session}: no session of yours by that id`);
    const refusal = await folderMoveRefusal(ctx, conv);
    if (refusal) throw new Error(refusal);
    return moveToFolderCore(ctx, conv, { dir: args.dir, git_root: args.git_root, git_remote_url: args.git_remote_url }, Date.now());
  },
});

/** A session moved into personal: its workers, then its subagents, go
 *  personal one page at a time (hundreds of children time out a single
 *  mutation), and each child with children of its own gets the same walk. */
export const hideChildren = internalMutation({
  args: { parent_id: v.id("conversations"), via: v.union(v.literal("spawned"), v.literal("parent")), cursor: v.union(v.string(), v.null()), depth: v.number() },
  handler: async (ctx, args): Promise<{ hidden: number }> => {
    const { hidden, next, parents } = await hideChildrenPage(ctx, args.parent_id as Id<"conversations">, args.via, args.cursor);
    if (args.depth < CHILD_DEPTH_MAX) {
      for (const child of parents) await ctx.scheduler.runAfter(0, internal.folderMove.hideChildren, { parent_id: child, via: "spawned", cursor: null, depth: args.depth + 1 });
    }
    if (next) await ctx.scheduler.runAfter(0, internal.folderMove.hideChildren, { ...args, cursor: next });
    else if (args.via === "spawned") await ctx.scheduler.runAfter(0, internal.folderMove.hideChildren, { ...args, via: "parent", cursor: null });
    return { hidden };
  },
});
