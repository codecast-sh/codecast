// `cast doc limit <doc> [--off]`: a document only its owner can open.
//
// Access is the one equality on `docs.workspace`, so limiting writes the
// owner's key there and keeps the key and readers it had in `owner_limit`
// (lib/docLimit.ts) for opening to write back. Whatever would move the
// document meanwhile, its session shared or made private, moves the kept key.
import { v } from "convex/values";
import { mutation, type MutationCtx } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { canAccessDoc, canAccessPlan, requireAccessibleDoc } from "./lib/access";
import { cardsFiling, mayNamePage } from "./lib/cardPages";
import { resolveWorkspaceKey, workspaceKey } from "./lib/accessKeys";
import { userMayRead } from "./lib/decisionAccess";
import { isLimitedToOwner } from "./lib/docLimit";
import { forbidden } from "./lib/auth";
import { sheetOfQuery } from "./lib/limitedDoc";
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
  /** The plans it is the document of, that the caller may read: a plan takes its document's heading as its title and the
   *  first paragraph as its goal. Those words stay; none are copied while it is limited. */
  plans?: string[];
  /** Those of `plans` whose public page is on and stays on. */
  public_plans?: string[];
  /** The published pages that show cells of this sheet: `pages` stop, `decision_pages` go on. */
  pages?: string[];
  decision_pages?: string[];
  /** Set when there were more such pages than one call reads, so some may be missing above; they stop showing it too. */
  pages_unread?: true;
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

async function plansHolding(ctx: MutationCtx, userId: Id<"users">, doc: Doc<"docs">): Promise<Doc<"plans">[]> {
  const rows = await ctx.db.query("plans").withIndex("by_doc_id", (q) => q.eq("doc_id", doc._id)).collect();
  const back = doc.plan_id ? await ctx.db.get(doc.plan_id) : null;
  if (back && !rows.some((p) => p._id === back._id)) rows.push(back);
  const out: Doc<"plans">[] = [];
  for (const plan of rows) if (await canAccessPlan(ctx, userId, plan)) out.push(plan);
  return out;
}

/** Bytes of stored answers one call reads while it looks for pages (a page_queries row holds up to 256 KB). */
const PAGES_BYTES = 6 * 1024 * 1024;

/** The published pages that show this sheet, by whether a decision filed them. */
async function pagesShowing(ctx: MutationCtx, doc: Doc<"docs">, key: string): Promise<{ plain: Doc<"artifacts">[]; ofDecisions: Doc<"artifacts">[]; unread: boolean }> {
  const out = { plain: [] as Doc<"artifacts">[], ofDecisions: [] as Doc<"artifacts">[], unread: false };
  if (doc.doc_type !== "sheet") return out;
  const seen = new Set<string>();
  let bytes = 0;
  for await (const row of ctx.db.query("page_queries").withIndex("by_workspace_reader", (q) => q.eq("workspace", key).eq("reader", "sheet"))) {
    bytes += (row.result_json?.length ?? 0) + 1024;
    if (bytes > PAGES_BYTES) { out.unread = true; break; }
    if (sheetOfQuery(ctx, row.reader, row.args_json) !== doc._id || seen.has(row.artifact_id)) continue;
    seen.add(row.artifact_id);
    const page = await ctx.db.get(row.artifact_id);
    if (!page) continue;
    const filed = !!page.card_gate?.length || (await cardsFiling(ctx, page)).cards.length > 0;
    (filed ? out.ofDecisions : out.plain).push(page);
  }
  return out;
}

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
    await putBack(ctx, doc, held.flatMap(({ kind, session }) => (kind === "brief" && session ? [session] : [])));
    if (isArtifactDocType(doc.doc_type)) await ensureLiveSearch(ctx, doc._id);
    return { ...base, limited: false, changed: true, opened_for: workspace.startsWith("team:") ? "team" : "personal" };
  }

  const roles = await rolesLosing(ctx, doc, held);
  const key = await resolveWorkspaceKey(ctx, doc);
  const showing = await pagesShowing(ctx, doc, key);
  const named = async (pages: Doc<"artifacts">[]) => {
    const out: string[] = [];
    for (const page of pages) if (await mayNamePage(ctx, page, userId)) out.push(page.slug);
    return out;
  };
  const own = workspaceKey({ type: "personal", userId: doc.user_id });
  const holding = await plansHolding(ctx, userId, doc);
  const plans = await sharedPlanShowing(ctx, doc, own);
  const stillPublic = holding.filter((p) => p.share_token && !plans.some((q) => q._id === p._id));
  const found = { decisions: await decisionsHolding(ctx, userId, doc), plans: holding.map((p) => p.short_id), public_plans: stillPublic.map((p) => p.short_id), pages: await named(showing.plain), decision_pages: await named(showing.ofDecisions) };
  const stays = { ...Object.fromEntries(Object.entries(found).filter(([, ids]) => ids.length)), ...(showing.unread ? { pages_unread: true as const } : {}) };
  if (roles.length && !args.confirm) return { ...base, ...stays, roles, limited: false, changed: false, needs_confirmation: true };

  // The links go first, while the rows still say which team they were in.
  await claimShareToken(ctx, "docs", doc, null, userId);
  for (const plan of plans) await claimShareToken(ctx, "plans", plan, null, userId);
  await ctx.db.patch(doc._id, { workspace: own, readers: undefined, owner_limit: { workspace: key, ...(doc.readers?.length ? { readers: doc.readers } : {}), ...(showing.ofDecisions.length ? { pages: showing.ofDecisions.map((p) => p._id) } : {}) } });
  for (const { role, kind, session } of held) if (kind === "brief") await takeOut(ctx, doc, role, session);
  if (isArtifactDocType(doc.doc_type)) await ensureLiveSearch(ctx, doc._id);
  return {
    ...base, ...stays, roles, limited: true, changed: true,
    ...(doc.share_token ? { link_off: true } : {}),
    ...(plans[0] ? { plan_link_off: plans[0].short_id } : {}),
    ...(key === own ? { was_personal: true } : {}),
  };
}

const briefLine = (doc: Doc<"docs">): string => normalizeThreadState(briefStateText(doc.content)) || LIMITED_BRIEF_STATE;

/** Takes what was copied out of a brief, or may have been, off the rows others read: when each goal in it was first seen
 *  (orgGoals), the session's state line and what a model wrote from it. All of it is kept for putBack. The trail of earlier
 *  state lines closes with the session's row (lib/roleDocs.ts pinsAsRead). */
async function takeOut(ctx: MutationCtx, doc: Doc<"docs">, role: Doc<"org_roles">, session: Doc<"conversations"> | null): Promise<void> {
  const kept = { doc_id: doc._id, owner: doc.user_id, at: Date.now() };
  if (role.goal_first_seen) {
    await ctx.db.insert("limited_briefs", { ...kept, role_id: role._id, goal_first_seen: role.goal_first_seen });
    await ctx.db.patch(role._id, { goal_first_seen: undefined });
  }
  if (!session) return;
  const { thread_state, idle_summary, settle_ask } = session;
  await ctx.db.insert("limited_briefs", {
    ...kept, conversation_id: session._id, message_count: session.message_count ?? 0, idle_summary, settle_ask,
    // Its own words come back as they were; the brief's line is written anew, from the brief as it is then.
    ...(thread_state && thread_state !== briefLine(doc) ? { thread_state } : {}),
  });
  await replacePinnedText(ctx, session, LIMITED_BRIEF_STATE);
  // No new ones come while the brief is limited (idleSummary.ts).
  if (idle_summary || settle_ask) await ctx.db.patch(session._id, { idle_summary: undefined, settle_ask: undefined });
}

/** Undoes takeOut, on the sessions it took from and on `sessions`, those that run from the brief now. What a session or
 *  a role says since stands. */
async function putBack(ctx: MutationCtx, doc: Doc<"docs">, sessions: Doc<"conversations">[]): Promise<void> {
  const own = new Map<string, Doc<"limited_briefs">>();
  const runs = new Map(sessions.map((s) => [String(s._id), s]));
  for (const kept of await ctx.db.query("limited_briefs").withIndex("by_doc", (q) => q.eq("doc_id", doc._id)).collect()) {
    await ctx.db.delete(kept._id);
    const role = kept.role_id && (await ctx.db.get(kept.role_id));
    if (role) await ctx.db.patch(role._id, { goal_first_seen: { ...role.goal_first_seen, ...kept.goal_first_seen } });
    const session = kept.conversation_id && (await ctx.db.get(kept.conversation_id));
    if (session) { own.set(String(session._id), kept); runs.set(String(session._id), session); }
  }
  for (const [id, session] of runs) {
    const kept = own.get(id);
    if (session.thread_state === LIMITED_BRIEF_STATE) await replacePinnedText(ctx, session, kept?.thread_state ?? briefLine(doc));
    // A model's words on where the session stood hold only while nothing was said since.
    if (kept && (session.message_count ?? 0) === kept.message_count && !session.idle_summary && !session.settle_ask) {
      await ctx.db.patch(session._id, { idle_summary: kept.idle_summary, settle_ask: kept.settle_ask });
    }
  }
}

export const limit = mutation({
  args: { api_token: v.optional(v.string()), id: v.id("docs"), off: v.optional(v.boolean()), confirm: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, ...args }): Promise<LimitResult> => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Unauthorized");
    return performLimitDoc(ctx, userId, args);
  },
});
