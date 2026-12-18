// The values a user's daemon redacts (docs/architecture/vault.md, Access ›
// the redaction feed): which rows and versions reached a user, and the value
// refs the feed loads.

import type { Doc, Id } from "../_generated/dataModel";
import type { SecretKind } from "@codecast/shared/contracts/secrets";
import { atLeast, isRestricted } from "@codecast/shared/contracts/secretAccess";
import { approvalHolds } from "./secretAskFirst";
import { isManaged } from "./managedSecret";
import type { VaultJudge } from "./secretAccess";

type SecretRow = Doc<"secrets">;

/** Where a value's ciphertext is: its secret_values row, or inline on a row written before the split (LEGACY, moveValuesOut). */
export type ValueRef = { value_id?: Id<"secret_values">; value_enc?: string };

export const hasValue = (h: ValueRef) => !!(h.value_id || h.value_enc);

/** What an action carries to load a value later: the id, or the legacy inline ciphertext when there is none. */
export const valueRefOf = (h: ValueRef): ValueRef => (h.value_id ? { value_id: h.value_id } : { value_enc: h.value_enc });

/** The version a secret's current value carries: when it was written (value_updated_at), or its last update on an older row. */
export const valueVersion = (row: SecretRow) => row.value_updated_at ?? row.updated_at;

/** A secret's previous values still restorable, newest first. */
export async function liveVersions(ctx: any, secretId: Id<"secrets">, now: number): Promise<Doc<"secret_versions">[]> {
  const rows: Doc<"secret_versions">[] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", secretId)).order("desc").collect();
  return rows.filter((r) => r.expires_at > now);
}

/** Whether one of the user's own sessions holds a live approval (approvalHolds) to read this Ask first secret; with `live` false, whether any ever got one for its current value (a new value or a switch drops them). */
export async function approvedForUser(ctx: any, row: SecretRow, userId: Id<"users">, now: number, live = true): Promise<boolean> {
  const approvals = await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id)).collect();
  for (const a of approvals) {
    if (a.status !== "approved") continue;
    const conversation: any = await ctx.db.get(a.conversation_id);
    if (conversation && String(conversation.user_id) === String(userId) && (!live || approvalHolds(a, conversation, now))) return true;
  }
  return false;
}

/**
 * Event kinds that mean a value reached a user's terminal or agents, which
 * puts an Ask first value in their daemon's feed: an agent of theirs read it
 * or signed in with it, or their daemon loaded it to redact. A reveal reached
 * the person's screen only and stays in the trail alone: the feed's token is
 * the gated agent's too, so counting it would hand a Touch ID reveal to the agent.
 */
export const FEED_KINDS = ["read", "signed_in", "redaction_sync"] as const;

/** Whether a value of the row reached `userId` by one of `kinds`: by default its current value (since it was written); with `between`, a kept value, current over [from, before). */
export async function reachedUser(
  ctx: any,
  row: SecretRow,
  userId: Id<"users">,
  { kinds = FEED_KINDS, between }: { kinds?: readonly (typeof FEED_KINDS)[number][]; between?: { from: number; before: number } } = {},
): Promise<boolean> {
  for (const kind of kinds) {
    const hit = await ctx.db
      .query("secret_events")
      .withIndex("by_secret_actor_kind_at", (q: any) => {
        const at = q.eq("secret_id", row._id).eq("actor_user_id", userId).eq("kind", kind);
        return between ? at.gte("at", between.from).lt("at", between.before) : at.gte("at", valueVersion(row));
      })
      .first();
    if (hit) return true;
  }
  return false;
}

/**
 * The rows whose values go to the user's daemon, each with its current value
 * and the previous ones still restorable: a value rotated away after a leak
 * still sits in logs and files an agent may print. An Ask first secret goes
 * once its current value has reached the user's agents (an approval for one
 * of their sessions, a read, a copy already in their daemon; not their own
 * reveal on screen, FEED_KINDS) and stays until
 * a new value: an approval that lapsed, a session that ended or a switch to
 * Ask first after a leak leaves the value in agents' hands and terminals, so
 * it must stay redacted. A value it held before (kept) stays too, so a rotate
 * after a leak keeps the leaked value redacted. A user a value never reached
 * is not sent it, since the feed's token is the gated agent's too. `unsent`
 * marks a row whose current value this user's daemon has not loaded yet
 * (recordRedactionSync); a kept value was recorded when it was current. Value
 * refs only; the action loads the ciphertexts a batch at a time.
 */
// `byRole`: held only because the user has use, so recordRedactionSync judges it again; if that drops it, only the
// values at `ifDropped` (kept versions that reached the user) still go out.
export type FeedRow = { id: Id<"secrets">; name: string; kind: SecretKind; workspace: string; values: ValueRef[]; unsent: boolean; byRole: boolean; ifDropped: number[] };

/**
 * One row's place in a user's feed, or null: its current value when they
 * hold it, and the kept values that reached them. Who uses it holds it as
 * today (Ask first gating that); whoever's agents read the current value keeps
 * it redacted until the next value, whatever their role now. A person who
 * lost use and held only a daemon copy stops.
 */
export async function feedRow(ctx: any, r: SecretRow, userId: Id<"users">, judge: VaultJudge, now: number): Promise<FeedRow | null> {
  if (r.status !== "ready" || !hasValue(r) || isManaged(r)) return null;
  const uses = atLeast(judge.roleOf(r), "use");
  const restricted = isRestricted(r.access as any);
  const readIt = restricted && (await reachedUser(ctx, r, userId, { kinds: ["read", "signed_in"] }));
  const held = (uses && (!r.ask_first || (await approvedForUser(ctx, r, userId, now, false)) || (await reachedUser(ctx, r, userId)))) || readIt;
  const byRole = held && restricted && !readIt;
  const kept: ValueRef[] = [];
  const reached: number[] = [];
  // by_secret orders by rotated_at: each kept value was current from the rotation before it (or the secret's creation) until its own.
  const versions: Doc<"secret_versions">[] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", r._id)).collect();
  for (const [i, ver] of [...versions.entries()].reverse()) {
    if (ver.expires_at <= now || ver.workspace !== r.workspace) continue;
    const between = { from: i > 0 ? versions[i - 1].rotated_at : r.created_at, before: ver.rotated_at };
    const reachedIt = (!held || byRole) && (await reachedUser(ctx, r, userId, { between }));
    if (held || reachedIt) kept.push(valueRefOf(ver));
    if (reachedIt) reached.push(kept.length);
  }
  if (!held && !kept.length) return null;
  const unsent = held && !(await reachedUser(ctx, r, userId, { kinds: ["redaction_sync"] }));
  return { id: r._id, name: r.name, kind: r.kind, workspace: r.workspace, values: held ? [valueRefOf(r), ...kept] : kept, unsent, byRole, ifDropped: byRole ? reached : [] };
}
