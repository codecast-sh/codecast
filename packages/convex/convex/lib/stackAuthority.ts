// What a stack and a role that was handed a card may do with it. A stack answers for its owner: its delegate role through
// the grants on `stack:<id>`, its deadline through the card's default. Anyone who may read a card's words can end up with
// it in a stack (an ask, an edit and a gate name one, a person groups their queue), so joining decides nothing. On a card
// that can Ship, a stack acts only when its owner's own Ship would count.
import type { Doc, Id } from "../_generated/dataModel";
import { isTeamAdmin } from "../privacy";
import { answerOwners, canShip, passGivesAnswer, roleOnlyHears } from "./decisionAccess";

type Ctx = { db: any };
type DecisionRow = Doc<"session_decisions">;
type Stacked = Pick<DecisionRow, "user_id" | "asked_user_ids" | "passed_to" | "options" | "workflow_run_id" | "card" | "team_id" | "stack_id"> & { scope_keys?: string[] };

const STACK_SCOPE = "stack:";

/** Whether this stack's delegate and deadline may answer the card: always on one that ships nothing, else only for a
 *  person whose Ship it takes or an admin of its team. Only a stack's owner and team admins set its policy. */
export async function stackActsOn(ctx: Ctx, stack: Pick<Doc<"decision_stacks">, "owner_user_id">, row: Stacked): Promise<boolean> {
  if (!canShip(row)) return true;
  if (answerOwners(row).some((id) => String(id) === String(stack.owner_user_id))) return true;
  return !!row.team_id && (await isTeamAdmin(ctx as any, stack.owner_user_id, row.team_id));
}

/** The role the card's stack put in charge of it, when that stack may answer it. */
export async function actingDelegate(ctx: Ctx, row: Stacked): Promise<Id<"org_roles"> | undefined> {
  const stack: Doc<"decision_stacks"> | null = row.stack_id ? await ctx.db.get(row.stack_id) : null;
  return stack?.policy?.delegate_role_id && (await stackActsOn(ctx, stack, row)) ? stack.policy.delegate_role_id : undefined;
}

/** The scopes a grant may answer the card through: its own, without those of a stack that may not act on it. */
export async function grantScopes(ctx: Ctx, row: Stacked): Promise<string[]> {
  const out: string[] = [];
  for (const key of row.scope_keys ?? []) {
    const stack = key.startsWith(STACK_SCOPE) ? await ctx.db.get(key.slice(STACK_SCOPE.length) as Id<"decision_stacks">) : null;
    if (!stack || (await stackActsOn(ctx, stack, row))) out.push(key);
  }
  return out;
}

function grantIsLive(g: Doc<"decision_grants">, now: number): boolean {
  return !g.revoked_at && g.expires_at > now;
}

// The first live grant among these roles for (category, one of the scopes).
export async function activeGrantFor(ctx: Ctx, roleIds: Id<"org_roles">[], category: string, scopeKeys: string[], now: number): Promise<Doc<"decision_grants"> | null> {
  for (const roleId of roleIds) {
    const rows: Doc<"decision_grants">[] = await ctx.db
      .query("decision_grants")
      .withIndex("by_role", (q: any) => q.eq("role_id", roleId).eq("category", category))
      .collect();
    const hit = rows.find((g) => grantIsLive(g, now) && scopeKeys.includes(g.scope_key));
    if (hit) return hit;
  }
  return null;
}

/** Whether a role on the card may only recommend: a reader brought it there, and no holder's stack put it in charge since. */
export async function onlyHears(ctx: Ctx, row: DecisionRow, roleId: Id<"org_roles">): Promise<boolean> {
  return roleOnlyHears(row, roleId) && String(await actingDelegate(ctx, row)) !== String(roleId);
}

/** Whether the card is with a role that may answer it, so no person needs it in their queue. A reader's pass makes a role
 *  the holder by name alone (refreshHolder), and a stack's delegate answers only while its grant for the category lives. */
export async function heldToAnswer(ctx: Ctx, row: DecisionRow): Promise<boolean> {
  if (row.holder?.kind !== "role") return false;
  const roleId = row.holder.id as Id<"org_roles">;
  if (!row.passed_to || passGivesAnswer(row, roleId)) return true;
  return String(await actingDelegate(ctx, row)) === String(roleId) && !!(await activeGrantFor(ctx, [roleId], row.category ?? "unknown", await grantScopes(ctx, row), Date.now()));
}
