// Helpers the dispatch rail's side effects share: id checks for local stub ids,
// wire shapes, refusal handling and linking a conversation to a work item.

import type { Id } from "./_generated/dataModel";
import { api } from "./_generated/api";
import { MILESTONES_GONE } from "@codecast/shared/contracts/priorities";
import { claimTaskOwnership } from "./lib/taskOwner";
import { linkFromStart } from "./lib/priorityLinks";
import { readerFor } from "./lib/priorityAccess";
import { isTeamMember } from "./privacy";
import { addConversationToWorkItem } from "./conversationLinks";
import { canAccessPlan, canAccessTask, workspaceForConversation, workspaceForResource, workspacesMatch } from "./lib/access";

export type HandlerCtx = { db: any; storage?: any; runMutation?: any; runQuery?: any };

// The Touch ID grant string an Ask first Approve carries beside its answer
// (the store's answerDecision input), handed to the decision patch's gate. It
// rides the action's arguments, never a row field, so it is stored nowhere.
export function answerPresence(action: string, args: any): string | undefined {
  const presence = action === "answerDecision" ? args?.[1]?.presence : undefined;
  return typeof presence === "string" ? presence : undefined;
}

// A Convex document id is 32 base32 characters. The store's optimistic rows are
// keyed by shorter local stub ids until their server row supersedes them, and a
// stub reaching a mutation's `v.id()` validator is an argument error the outbox
// would then re-drive forever. Handlers that can receive one check first.
const SERVER_ID_RE = /^[a-z0-9]{32}$/;
export function charterWire(fields: Record<string, any>): Record<string, any> {
  const { owner_role_id, ...rest } = fields;
  return owner_role_id === undefined ? rest : { ...rest, owner: owner_role_id };
}

export function isServerId(value: unknown): value is string {
  return typeof value === "string" && SERVER_ID_RE.test(value);
}

/** The id when it names a row of `table`; null for a stub key or another table's id. */
export function opsRowId(ctx: HandlerCtx, table: string, id: unknown): string | null {
  return typeof id === "string" && ctx.db.normalizeId(table, id) ? id : null;
}

export function deepMergeField(existing: any, incoming: any): any {
  if (
    incoming && typeof incoming === "object" && !Array.isArray(incoming) &&
    existing && typeof existing === "object" && !Array.isArray(existing)
  ) {
    const result: Record<string, any> = {};
    for (const [k, v] of Object.entries(existing)) {
      if (v !== null && v !== undefined) result[k] = v;
    }
    for (const [k, v] of Object.entries(incoming)) {
      if (v === null || v === undefined) delete result[k];
      else result[k] = v;
    }
    return result;
  }
  return incoming;
}

export async function linkConversationToObject(
  ctx: HandlerCtx,
  userId: Id<"users">,
  objectType: string,
  objectId: string,
  conversationId: Id<"conversations">,
): Promise<void> {
  const conv = await ctx.db.get(conversationId);
  if (!conv || conv.user_id.toString() !== userId.toString()) {
    throw new Error("Unauthorized");
  }

  if (objectType === "doc") {
    const doc = await ctx.db.get(objectId as Id<"docs">);
    if (!doc || doc.user_id.toString() !== userId.toString()) return;
    const existing = doc.related_conversation_ids || (doc.conversation_id ? [doc.conversation_id] : []);
    if (!existing.some((id: any) => id.toString() === conversationId.toString())) {
      await ctx.db.patch(objectId as Id<"docs">, {
        related_conversation_ids: [...existing, conversationId],
      });
    }
    return;
  }

  if (objectType === "task") {
    const task = await ctx.db.get(objectId as Id<"tasks">);
    // Access is the task's workspace, never its team: a task private to its
    // owner inside a team is not a teammate's to link and take.
    if (!task || !(await canAccessTask(ctx as any, userId, task))) return;
    // The list append and the association rail (best-effort; legacy fields
    // stay authoritative) are one helper — see conversationLinks.ts.
    await addConversationToWorkItem(ctx, userId, "task", task, conversationId);
    // A person linked this session to the task: it becomes the one owner.
    await claimTaskOwnership(ctx, conv, task, { take: true });
    return;
  }

  if (objectType === "plan") {
    const plan = await ctx.db.get(objectId as Id<"plans">);
    if (!plan || plan.user_id.toString() !== userId.toString()) return;
    await addConversationToWorkItem(ctx, userId, "plan", plan, conversationId);
    return;
  }
}

/**
 * The team a session started from a priority (`priority`) is routed to when
 * nothing the person set names one (dispatch createSession): the priority's,
 * so the link to it can hold (lib/priorityLinks linkSession refuses a session
 * in another workspace). A team priority the starter can read and whose team
 * they are in gives that team; their own personal priority gives no team.
 * Undefined for anything else.
 */
export async function startWorkspace(ctx: HandlerCtx, userId: Id<"users">, priority: string | undefined): Promise<{ team: Id<"teams"> | null } | undefined> {
  if (!priority) return undefined;
  const p = await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", priority.trim().toLowerCase())).first();
  if (!p || p.status === "merged") return undefined;
  if (String(p.user_id) !== String(userId) && !(await (await readerFor(ctx as any, userId)).canRead(p))) return undefined;
  if (p.workspace === `user:${userId}`) return { team: null };
  if (!p.workspace.startsWith("team:")) return undefined;
  const team = p.workspace.slice("team:".length) as Id<"teams">;
  return (await isTeamMember(ctx as any, userId, team)) ? { team } : undefined;
}

/** A session created from a priority (createSession `priority`): mapped to it. Run once, when the session is created, after any task link so the priority the person chose wins. */
export async function linkStartedSession(ctx: HandlerCtx, userId: Id<"users">, conversationId: Id<"conversations">, opts: { priority?: string }): Promise<boolean> {
  return !!opts.priority && linkFromStart(ctx, userId, conversationId, opts.priority);
}

/** A milestone verb from a tab opened before milestones went: refused, so the rail reads it as refused and says why. */
const refuseMilestone = async (): Promise<never> => {
  throw new Error(MILESTONES_GONE);
};
/**
 * Deploy aliases (pl-1199): an open tab from before milestones went may still
 * queue these. Each is refused with the reason; delete them once no web build
 * sends them.
 */
export const MILESTONE_VERBS = {
  setPriorityStepTier: refuseMilestone,
  setPriorityStepDone: refuseMilestone,
  renamePriorityStep: refuseMilestone,
  dropPriorityStep: refuseMilestone,
  undoPriorityStepDone: refuseMilestone,
};

/**
 * A person's controls over their priorities (priorities.ts; web store/prioritiesSlice), as dispatch side effects.
 * The API's own mutations, so the owner, feature and step checks are theirs.
 */
export const PRIORITY_CONTROL_VERBS = {
  movePriority: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, to]: [string, number | "up" | "down"]) =>
    to === "up" ? ctx.runMutation!((api as any).priorities.moveUp, { short_id: shortId })
      : to === "down" ? ctx.runMutation!((api as any).priorities.moveDown, { short_id: shortId })
        : ctx.runMutation!((api as any).priorities.moveTo, { short_id: shortId, to }),
  ...MILESTONE_VERBS,
  setPriorityAside: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.setAside, { short_id: shortId }),
  restorePriority: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.restore, { short_id: shortId }),
  closePriority: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.close, { short_id: shortId }),
  snoozePriority: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, until]: [string, number | null]) => ctx.runMutation!((api as any).priorities.snooze, { short_id: shortId, until }),
  archivePriority: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, archived]: [string, boolean]) => ctx.runMutation!((api as any).priorities.archive, { short_id: shortId, archived }),
  setPriorityPrivate: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, on]: [string, boolean]) => ctx.runMutation!((api as any).priorities.setPrivate, { short_id: shortId, private: on }),
  renamePriorityTitle: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, title]: [string, string]) =>
    ctx.runMutation!((api as any).priorities.renameTitle, { short_id: shortId, title }),
  markPriorityDone: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId]: [string]) => ctx.runMutation!((api as any).priorities.markDone, { short_id: shortId }),
  // The undo of the person's own done (web lib/priorityWrites records it, on web and the phone): the state the press replaced comes back.
  undoPriorityDone: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, prior]: [string, Record<string, unknown>]) =>
    ctx.runMutation!((api as any).priorities.undoDone, { short_id: shortId, prior }),
  mergePriority: async (ctx: HandlerCtx, _userId: Id<"users">, [shortId, into]: [string, string]) => ctx.runMutation!((api as any).priorities.merge, { short_id: shortId, into }),
};

/** A side effect whose function answers a refusal as { error }: throw it, so the rail reads it as refused. */
export function refuseOnError<T>(res: T): T {
  const error = (res as { error?: unknown } | null)?.error;
  if (typeof error === "string") throw new Error(error);
  return res;
}

/**
 * A Vault write from the web, run only while its row exists. A stub that never
 * reached the server has nothing to change there. A row deleted since the
 * write was queued (another window, the CLI, a decline) already holds what a
 * delete wanted and leaves an edit nothing to land on, and the list snapshot
 * drops it from the client too: the write settles quietly, where a refusal
 * would toast about an action that did no harm.
 */
export async function liveSecretWrite(ctx: HandlerCtx, id: string, write: () => Promise<unknown>) {
  const rowId = opsRowId(ctx, "secrets", id);
  if (!rowId || !(await ctx.db.get(rowId))) return;
  return refuseOnError(await write());
}
