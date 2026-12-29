// `cast doc limit <doc> [--off]`: a document only its owner can open.
//
// Access is the one equality on `docs.workspace`, so limiting writes the
// owner's key there and keeps the key and readers it had in `owner_limit`
// (lib/docLimit.ts) for opening to write back. Whatever would move the
// document meanwhile, its session shared or made private, moves the kept key.
import { v } from "convex/values";
import { internalMutation, mutation, type MutationCtx } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { canAccessDoc, requireAccessibleDoc } from "./lib/access";
import { resolveWorkspaceKey, workspaceKey } from "./lib/accessKeys";
import { userMayRead } from "./lib/decisionAccess";
import { isLimitedToOwner } from "./lib/docLimit";
import { forbidden } from "./lib/auth";
import { LIMITED_BRIEF_STATE, type RoleDocKind } from "./lib/roleDocs";
import { claimShareToken } from "./lib/shareToken";
import { replacePinnedText } from "./lib/threadStateWrite";
import { ensureLiveSearch } from "./liveSearch";
import { rolesOwningDoc, standingConversationOf, briefStateText } from "./orgRoles";
import { getAuthenticatedUserId } from "./pendingMessages";
import { isArtifactDocType } from "@codecast/shared/artifacts";
import { normalizeThreadState } from "@codecast/shared/contracts";

/** A role whose standing session runs under an account that can read the
 *  document now and could not once it is limited. */
export type LosingRole = { role_id: Id<"org_roles">; handle: string; name: string; losing: RoleDocKind; session: string | null };

export type LimitResult = {
  limited: boolean;
  changed: boolean;
  title: string;
  /** Set when nothing was written because `roles` would lose the document: repeat with `confirm`. */
  needs_confirmation?: true;
  roles: LosingRole[];
  /** The share link that went off with this limit: the doc's own, or its plan's. */
  link_off?: boolean;
  plan_link_off?: string;
  /** Limited while it was its owner's alone already: it now also stays so when its session is shared. */
  was_personal?: boolean;
  /** The decisions it is attached to that the caller may read. Whoever wrote one may have copied from the document into its
   *  question, context, options or answer in other words, which no comparison finds, so each is named. Nothing in them changes. */
  decisions?: string[];
  /** On opening: whom it opened for, as the kind of workspace. */
  opened_for?: "team" | "personal";
};

const KINDS: ReadonlyArray<readonly [RoleDocKind, "brief_doc_id" | "charter_doc_id"]> = [["brief", "brief_doc_id"], ["charter", "charter_doc_id"]];

/** The live roles this document is the brief or charter of, each with its standing session. */
async function rolesRunFrom(ctx: MutationCtx, doc: Doc<"docs">) {
  const out: Array<{ role: Doc<"org_roles">; kind: RoleDocKind; session: Doc<"conversations"> | null }> = [];
  for (const [kind, field] of KINDS) {
    for (const role of await rolesOwningDoc(ctx, doc, field)) out.push({ role, kind, session: await standingConversationOf(ctx, role) });
  }
  return out;
}

/** Access goes by account (no grant for a session), so this is the one place
 *  that says which roles a limit cuts off. */
async function rolesLosing(ctx: MutationCtx, doc: Doc<"docs">, held: Awaited<ReturnType<typeof rolesRunFrom>>): Promise<LosingRole[]> {
  const out: LosingRole[] = [];
  for (const { role, kind, session } of held) {
    if (role.status === "retired" || !session || String(session.user_id) === String(doc.user_id)) continue;
    if (await canAccessDoc(ctx, session.user_id, doc)) out.push({ role_id: role._id, handle: role.handle, name: role.name, losing: kind, session: session.short_id ?? null });
  }
  return out;
}

/** The plan whose public page shows this document once it is limited: one of its owner's own, shared by link. */
async function sharedPlanShowing(ctx: MutationCtx, doc: Doc<"docs">, ownKey: string): Promise<Doc<"plans">[]> {
  const plans = await ctx.db.query("plans").withIndex("by_doc_id", (q) => q.eq("doc_id", doc._id)).collect();
  return plans.filter((p) => p.share_token && p.workspace === ownKey);
}

async function decisionsHolding(ctx: MutationCtx, userId: Id<"users">, doc: Doc<"docs">): Promise<string[]> {
  const rows = await ctx.db.query("session_decisions").withIndex("by_doc", (q) => q.eq("doc_id", doc._id)).collect();
  const out: string[] = [];
  for (const row of rows) if (await userMayRead(ctx, userId, row)) out.push(row.short_id ?? String(row._id));
  return out;
}

const HISTORY_PAGE = 500;

export async function performLimitDoc(ctx: MutationCtx, userId: Id<"users">, args: { id: Id<"docs">; off?: boolean; confirm?: boolean }): Promise<LimitResult> {
  const doc: Doc<"docs"> = await requireAccessibleDoc(ctx, userId, args.id);
  if (String(doc.user_id) !== String(userId)) forbidden("Only the owner of a doc can limit it or open it again");
  const base = { title: doc.title, roles: [] as LosingRole[] };
  const limited = isLimitedToOwner(doc);
  if (args.off ? !limited : limited) return { ...base, limited, changed: false };
  const held = await rolesRunFrom(ctx, doc);

  if (args.off) {
    const { workspace, readers } = doc.owner_limit!;
    await ctx.db.patch(doc._id, { workspace, ...(readers ? { readers } : {}), owner_limit: undefined });
    for (const { kind, session } of held) {
      // The session may have pinned words of its own since: those stay.
      if (kind === "brief" && session?.thread_state === LIMITED_BRIEF_STATE) {
        await replacePinnedText(ctx, session, normalizeThreadState(briefStateText(doc.content)) || LIMITED_BRIEF_STATE);
      }
    }
    if (isArtifactDocType(doc.doc_type)) await ensureLiveSearch(ctx, doc._id);
    return { ...base, limited: false, changed: true, opened_for: workspace.startsWith("team:") ? "team" : "personal" };
  }

  const roles = await rolesLosing(ctx, doc, held);
  const attached = await decisionsHolding(ctx, userId, doc);
  const decisions = attached.length ? { decisions: attached } : {};
  if (roles.length && !args.confirm) return { ...base, ...decisions, roles, limited: false, changed: false, needs_confirmation: true };

  const key = await resolveWorkspaceKey(ctx, doc);
  const own = workspaceKey({ type: "personal", userId: doc.user_id });
  // The links go first, while the rows still say which team they were in.
  await claimShareToken(ctx, "docs", doc, null, userId);
  const plans = await sharedPlanShowing(ctx, doc, own);
  for (const plan of plans) await claimShareToken(ctx, "plans", plan, null, userId);
  await ctx.db.patch(doc._id, { workspace: own, readers: undefined, owner_limit: { workspace: key, ...(doc.readers?.length ? { readers: doc.readers } : {}) } });
  for (const { role, kind, session } of held) {
    if (kind !== "brief") continue;
    // What was copied out of the brief: when each goal in it was first seen
    // (orgGoals), the session's state line, and the trail of its earlier ones.
    if (role.goal_first_seen) await ctx.db.patch(role._id, { goal_first_seen: undefined });
    if (!session) continue;
    await replacePinnedText(ctx, session, LIMITED_BRIEF_STATE);
    await clearHistory(ctx, session._id, doc.user_id);
  }
  if (isArtifactDocType(doc.doc_type)) await ensureLiveSearch(ctx, doc._id);
  return {
    ...base, ...decisions, roles, limited: true, changed: true,
    ...(doc.share_token ? { link_off: true } : {}),
    ...(plans[0] ? { plan_link_off: plans[0].short_id } : {}),
    ...(key === own ? { was_personal: true } : {}),
  };
}

/** The trail keeps each earlier state line under the account the session ran
 *  as. The owner's own rows stay; another account's lose the words. */
async function clearHistory(ctx: MutationCtx, conversationId: Id<"conversations">, owner: Id<"users">, before = Number.MAX_SAFE_INTEGER): Promise<void> {
  const rows = await ctx.db.query("thread_state_events")
    .withIndex("by_conversation_at", (q) => q.eq("conversation_id", conversationId).lt("at", before)).order("desc").take(HISTORY_PAGE);
  for (const row of rows) if (String(row.user_id) !== String(owner) && row.text !== LIMITED_BRIEF_STATE) await ctx.db.patch(row._id, { text: LIMITED_BRIEF_STATE });
  if (rows.length === HISTORY_PAGE) await ctx.scheduler.runAfter(0, internal.docLimits.clearHistoryPage, { conversation_id: conversationId, owner, before: rows[rows.length - 1].at });
}

export const clearHistoryPage = internalMutation({
  args: { conversation_id: v.id("conversations"), owner: v.id("users"), before: v.number() },
  handler: async (ctx, args): Promise<void> => clearHistory(ctx, args.conversation_id, args.owner, args.before),
});

export const limit = mutation({
  args: { api_token: v.optional(v.string()), id: v.id("docs"), off: v.optional(v.boolean()), confirm: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, ...args }): Promise<LimitResult> => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Unauthorized");
    return performLimitDoc(ctx, userId, args);
  },
});
