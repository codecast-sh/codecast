// The sessions a retired role held go back page by page (org-staffing.md S26).
// Releasing one session is several reads and writes, and a long lived role has
// held hundreds, finished ones included: Union's Release Captain (2026-12-28)
// could not be retired at all, because doing them together passed Convex's
// 4,096 reads. The retire (orgRoles.performRetireRole) takes the seat down with
// the first page and stamps `releasing` on the role; the rest follow here, each
// page its own transaction and its own row of the retire's org log entry.
//
// `releasing` is what is left to do, so a page that failed is picked up again by
// the handoff sweep (orgHandoff.sweep). A role an undo brought back is no longer
// retired, and its remaining sessions stay with it.

import { v } from "convex/values";
import { ACTIVE_AGENT_STATUSES } from "@codecast/shared/contracts";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { labelsOf, noteOrgChange, openBatchId, resumeOrgBatch, roleSubject, whereOfRole, withOrgChange } from "./lib/orgChangeLog";
import { rolesInBoundary } from "./lib/orgAccess";
import { sessionsOwnedBy } from "./lib/orgOwnership";
import { sharedOwnersReads, withOwnersAudit } from "./lib/ownersAudit";
import { enqueuePendingMessage, formatSessionMessage } from "./pendingMessages";
import { reroutePendingDecisionsForConversation } from "./sessionDecisions";
import { performRehomeSessions, personName } from "./sessionOwnership";

type Ctx = { db: any; scheduler?: any };

/** Sessions one transaction releases. One that an heir takes costs about 80 reads,
 *  its undo about 120, so a page stays near a third of the limit. */
export const RELEASE_PAGE = 10;
/** A release that has not moved for this long lost its next page. */
export const RELEASE_STALLED_MS = 10 * 60_000;

const RETIRE_FALLBACK_NOTE = "The role that looked after this area was retired. This role looks after it now.";

/** The line an interrupted hand reads, written once for all of them. */
export async function interruptText(ctx: Ctx, userId: Id<"users">, text: string): Promise<string> {
  return formatSessionMessage("unknown", text, { name: personName(await ctx.db.get(userId)) });
}

/** Tell one of a role's sessions something now, if its agent is running. */
export async function interruptHand(ctx: Ctx, role: any, hand: any, userId: Id<"users">, tag: string, content: string): Promise<boolean> {
  const managed = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", hand._id)).first();
  if (!managed || !ACTIVE_AGENT_STATUSES.has(managed.agent_status ?? "")) return false;
  await enqueuePendingMessage(ctx as any, hand, userId, { content, client_id: `${tag}:${role._id}:${hand._id}` });
  return true;
}

export type ReleasedPage = {
  /** What the org log keeps of each session, so an undo files it again. */
  sessions: Array<{ conversation_id: string; short_id: string; before: { owner_user_ids: string[]; org_role_id: string } }>;
  /** Those that were its hands, not another role's seat riding its card. */
  hands: number;
  interrupted: number;
  more: boolean;
};

/** Release the next page of the sessions filed under a retired role: a running
 *  one is told, its open decisions go to the people who now answer for it, and
 *  the area falls back (S26): a session whose work another live role now owns
 *  goes to that role, the rest to their owners. */
export async function releasePage(ctx: Ctx, userId: Id<"users">, role: any, opts: { fall_back?: boolean } = {}): Promise<ReleasedPage> {
  const now = Date.now();
  const rows: any[] = await ctx.db.query("conversations").withIndex("by_org_role", (q: any) => q.eq("org_role_id", role._id)).take(RELEASE_PAGE + 1);
  const page = rows.slice(0, RELEASE_PAGE);
  const out: ReleasedPage = { sessions: [], hands: 0, interrupted: 0, more: rows.length > RELEASE_PAGE };
  if (!page.length) return out;
  const told = await interruptText(ctx, userId, `Your role ${role.name} (@${role.handle}) was retired. Stop at a safe point, pin your state with cast state, and end your turn. This session now reports to the role that looks after its area, or to its owner.`);
  // The role coming off is an owners change of each (lib/ownersAudit).
  const shared = sharedOwnersReads(ctx);
  for (const conv of page) {
    if (!conv.standing_role_id) {
      out.hands++;
      if (conv.status === "active" && !conv.inbox_killed_at && await interruptHand(ctx, role, conv, userId, "role-retired", told)) out.interrupted++;
    }
    await withOwnersAudit(ctx, conv, { user_id: userId }, "role_retired", () => ctx.db.patch(conv._id, { org_role_id: undefined, org_role_hold: undefined }), {
      rowsUnchanged: true, read: shared.read, ownersModel: await shared.ownersModel(conv),
    });
    await reroutePendingDecisionsForConversation(ctx as any, conv._id, now);
    out.sessions.push({ conversation_id: String(conv._id), short_id: conv.short_id ?? String(conv._id).slice(0, 7), before: { owner_user_ids: [String(conv.owner_user_id ?? conv.user_id)], org_role_id: String(role._id) } });
  }
  const heirs = opts.fall_back === false ? [] : await rolesInBoundary(ctx, role);
  let pool: Array<{ raw: any }> = heirs.length ? (await Promise.all(page.map((c) => ctx.db.get(c._id)))).filter(Boolean).map((raw) => ({ raw })) : [];
  for (const heir of heirs) {
    if (!pool.length) break;
    const owned = await sessionsOwnedBy(ctx, heir, heirs, pool);
    if (!owned.length) continue;
    await performRehomeSessions(ctx, userId, heir, owned, { note: RETIRE_FALLBACK_NOTE, by_rule: true });
    pool = pool.filter((e) => !owned.includes(e));
  }
  return out;
}

/** Leave the rest of a role's sessions to the pages that follow. */
export async function releaseLater(ctx: Ctx, roleId: Id<"org_roles">, rest: { by: Id<"users">; fall_back?: boolean; batch?: Id<"org_change_batches"> }): Promise<void> {
  await ctx.db.patch(roleId, { releasing: { by: rest.by, ...(rest.fall_back === undefined ? {} : { fall_back: rest.fall_back }), ...(rest.batch ? { batch: rest.batch } : {}), at: Date.now() } });
  await ctx.scheduler?.runAfter(0, internal.orgRelease.next, { role_id: roleId });
}

/** One page after the first. Its log row is `paged`: the entry's undo takes
 *  each back in its own transaction too (orgChanges.undoPages). */
export async function releaseNext(ctx: Ctx, roleId: Id<"org_roles">): Promise<{ released: number; more: boolean }> {
  const role = await ctx.db.get(roleId);
  const rest = role?.releasing;
  if (!rest) return { released: 0, more: false };
  const batch = rest.batch ? await ctx.db.get(rest.batch) : null;
  if (role.status !== "retired" || batch?.undone_by) {
    await ctx.db.patch(roleId, { releasing: undefined });
    return { released: 0, more: false };
  }
  if (batch) resumeOrgBatch(ctx, batch._id);
  const page = await withOrgChange(ctx, rest.by, { kind: "scope", subject: roleSubject(role) }, async () => {
    const released = await releasePage(ctx, rest.by, role, { fall_back: rest.fall_back });
    if (released.sessions.length) {
      await noteOrgChange(ctx, rest.by, whereOfRole(role), {
        kind: "scope", subject: roleSubject(role), labels: await labelsOf(ctx, [String(role._id)]),
        effects: { sessions_released: released.sessions, paged: true } as any,
      });
    }
    return released;
  });
  if (page.more) await releaseLater(ctx, roleId, { by: rest.by, fall_back: rest.fall_back, batch: rest.batch ?? openBatchId(ctx) });
  else await ctx.db.patch(roleId, { releasing: undefined });
  return { released: page.sessions.length, more: page.more };
}

export const next = internalMutation({
  args: { role_id: v.id("org_roles") },
  handler: async (ctx, { role_id }): Promise<{ released: number; more: boolean }> => releaseNext(ctx, role_id),
});
