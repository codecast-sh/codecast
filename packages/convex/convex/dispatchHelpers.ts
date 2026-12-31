// Helpers the dispatch rail's side effects share: id checks for local stub ids,
// wire shapes, refusal handling and linking a conversation to a work item.

import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { codeThreadRootKey, parseCodeThreadRootKey } from "@codecast/shared/comments";
import type { ThreadKind } from "./threadReads";
import { MILESTONES_GONE } from "@codecast/shared/contracts/priorities";
import { claimTaskOwnership } from "./lib/taskOwner";
import { linkFromPlan, linkFromStart } from "./lib/priorityLinks";
import { readerFor } from "./lib/priorityAccess";
import { isTeamMember } from "./privacy";
import { addConversationToWorkItem } from "./conversationLinks";
import { canAccessPlan, canAccessTask, makePermanent, workspaceForConversation, workspaceForResource, workspacesMatch } from "./lib/access";

export type HandlerCtx = { db: any; storage?: any; runMutation?: any; runQuery?: any };

// The passkey grant string an Ask first Approve carries beside its answer
// (the store's answerDecision input), handed to the decision patch's gate. It
// rides the action's arguments, never a row field, so it is stored nowhere.
export function answerPresence(action: string, args: any): string | undefined {
  const presence = action === "answerDecision" ? args?.[1]?.presence : undefined;
  return typeof presence === "string" ? presence : undefined;
}

/** Whether the app says the person chose every field of the form this answers (lib/decisionVerdict). It rides the arguments as the passkey grant does. */
export const answerChosen = (action: string, args: any): boolean => action === "answerDecision" && args?.[1]?.chosen === true;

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

// The thread kinds the client's read marks and Done reach the server for.
const DISPATCHED_THREAD_KINDS: string[] = ["chat", "comment", "task", "page", "decision", "code"];

// Whether a thread key names a real thread, so an optimistic stub never reaches
// the mutation. A comment key's conversation half is an id, and a decision key
// is `decision:<id>`. A code key (codeThreadRootKey:
// `${repository}@${ref}#${anchor}`) holds no id at all, so it must parse back
// into itself.
export function threadKeyForwardable(kind: ThreadKind, rootKey: string): boolean {
  if (!DISPATCHED_THREAD_KINDS.includes(kind)) return false;
  if (kind === "code") {
    const k = parseCodeThreadRootKey(rootKey);
    return k.repository.includes("/")
      && codeThreadRootKey(k.repository, k.ref, { file_path: k.filePath, line_number: k.lineNumber }) === rootKey;
  }
  if (kind === "decision") return rootKey.startsWith("decision:") && isServerId(rootKey.slice("decision:".length));
  return isServerId(kind === "comment" ? rootKey.split(":")[0] : rootKey);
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
      // The array is no indexed pointer past its first entry: the session is permanent from the moment it is listed.
      await makePermanent(ctx, conversationId, "doc");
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
    // A plan a priority links files a session mapped nowhere yet under it, as binding the plan does (plans.bindSession).
    await linkFromPlan(ctx as any, conv, plan);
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

/** One chat thread, for the caller alone (dispatch.ts spreads these). */
export const CHAT_THREAD_SIDE_EFFECTS: Record<string, (ctx: HandlerCtx, userId: Id<"users">, args: any) => Promise<any>> = {
  setChatThreadMuted: async (
    ctx,
    _userId,
    [, rootId, muted]: [string, string, boolean],
  ) => {
    if (!isServerId(rootId)) return;
    return await ctx.runMutation!(api.chat.setThreadMuted, {
      root_id: rootId as Id<"chat_messages">,
      muted: !!muted,
    });
  },
  // The open thread's newest reply was on screen.
  markChatThreadViewed: async (ctx, _userId, [rootId, messageId]: [string, string]) => {
    if (!isServerId(rootId) || !isServerId(messageId)) return;
    return await ctx.runMutation!(api.chat.markThreadViewed, {
      root_id: rootId as Id<"chat_messages">,
      last_read_message_id: messageId as Id<"chat_messages">,
    });
  },
};
