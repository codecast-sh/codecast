// "Only my top priorities" (shared/contracts/priorityFocus): reading and
// changing a person's focus, and why one session rings or is held. The gates
// that apply it are in lib/priorityFocus.ts.
//
// Every write is partial and merges here: the web, the phone and `cast notify
// focus` each change one thing, so a device holding a stale copy never wipes
// what another one set.

import { mutation, query } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { resolveConversationRef } from "./conversations";
import { canAccessConversation } from "./lib/access";
import { heldKeysFor } from "./lib/accessKeys";
import { activeGroup, positionsOf } from "./lib/priorityGroup";
import { focusExplain, type FocusReason, type OwnPriority } from "./lib/priorityFocus";
import {
  DEFAULT_PRIORITY_FOCUS,
  clampFocusTop,
  pinPriority,
  priorityRings,
  setPriorityRings,
  type PriorityFocus,
} from "@codecast/shared/contracts/priorityFocus";

type Ctx = { db: any };

/** The person's focus, absent reading as the default (off, top 3). */
export function focusOf(user: Pick<Doc<"users">, "priority_focus"> | null | undefined): PriorityFocus {
  const f = user?.priority_focus as PriorityFocus | undefined;
  return { ...DEFAULT_PRIORITY_FOCUS, ...(f ?? {}) };
}

/** One of the person's priorities by `_id` or short id ("pri-12"); null when it is not theirs. */
async function ownPriorityByRef(ctx: Ctx, userId: Id<"users">, ref: string): Promise<Doc<"priorities"> | null> {
  const id = ctx.db.normalizeId("priorities", ref);
  const p: Doc<"priorities"> | null = id
    ? await ctx.db.get(id)
    : await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.trim().toLowerCase())).first();
  return p && String(p.user_id) === String(userId) ? p : null;
}

async function rankOf(ctx: Ctx, userId: Id<"users">, p: Doc<"priorities">): Promise<number | null> {
  if (p.status !== "active") return null;
  return positionsOf(await activeGroup(ctx, userId, p.workspace)).get(String(p._id)) ?? null;
}

export type FocusRow = { _id: string; short_id: string; title: string; workspace: string; workspace_name: string; rank: number; rings: boolean; override: "always" | "never" | null };

/** The person's focus and each of their active priorities, in each workspace they hold, with whether it rings. */
export const get = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ focus: PriorityFocus; priorities: FocusRow[] } | null> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return null;
    const focus = focusOf(await ctx.db.get(userId));
    const priorities: FocusRow[] = [];
    for (const workspace of await heldKeysFor(ctx, userId)) {
      const group = await activeGroup(ctx, userId, workspace);
      if (group.length === 0) continue;
      const teamId = workspace.startsWith("team:") ? ctx.db.normalizeId("teams", workspace.slice(5)) : null;
      const workspace_name = teamId ? ((await ctx.db.get(teamId))?.name ?? "Team") : "Personal";
      const ranks = positionsOf(group);
      for (const p of group) {
        const rank = ranks.get(String(p._id));
        if (rank == null) continue;
        const id = String(p._id);
        const override = focus.always?.includes(id) ? "always" : focus.never?.includes(id) ? "never" : null;
        priorities.push({ _id: id, short_id: p.short_id, title: p.title, workspace, workspace_name, rank, rings: priorityRings(focus, [id], rank), override });
      }
    }
    priorities.sort((a, b) => a.workspace.localeCompare(b.workspace) || a.rank - b.rank);
    return { focus, priorities };
  },
});

/**
 * Change one part of the focus: on, top, whether unfiled sessions ring, or
 * one priority's switch (`priority` + `rings`, the settings screen's), which
 * keeps only what differs from its rank, or its pin (`priority` + `pin`, the
 * CLI's), which holds whatever its rank becomes. Returns the focus as it now
 * stands.
 */
export const set = mutation({
  args: {
    api_token: v.optional(v.string()),
    on: v.optional(v.boolean()),
    top: v.optional(v.number()),
    unfiled: v.optional(v.boolean()),
    priority: v.optional(v.string()),
    rings: v.optional(v.boolean()),
    pin: v.optional(v.union(v.literal("ring"), v.literal("hold"), v.literal("auto"))),
  },
  handler: async (ctx, args): Promise<PriorityFocus> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    let focus = focusOf(await ctx.db.get(userId));
    if (args.on !== undefined) focus.on = args.on;
    if (args.top !== undefined) focus.top = clampFocusTop(args.top);
    if (args.unfiled !== undefined) focus.unfiled = args.unfiled;
    if (args.priority !== undefined) {
      if (args.rings === undefined && args.pin === undefined) throw new Error("Say whether it rings");
      const p = await ownPriorityByRef(ctx, userId, args.priority);
      if (!p) throw new Error(`No priority ${args.priority} of yours`);
      focus = args.pin
        ? pinPriority(focus, String(p._id), args.pin === "auto" ? null : args.pin === "ring")
        : setPriorityRings(focus, String(p._id), await rankOf(ctx, userId, p), args.rings!);
    }
    await ctx.db.patch(userId, { priority_focus: focus as any });
    return focus;
  },
});

/** Why one session's alerts to the caller ring or are held under their focus. */
export const why = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.string() },
  handler: async (ctx, args): Promise<{ held: boolean; reason: FocusReason; priority: OwnPriority | null; title: string } | null> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    const conv = await resolveConversationRef(ctx as any, args.conversation_id, userId);
    if (!user || !conv || !(await canAccessConversation(ctx as any, userId, conv))) return null;
    const verdict = await focusExplain(ctx, user, conv);
    return { ...verdict, title: conv.title ?? "Session" };
  },
});
