// Every change to who may use a secret ends here (docs/architecture/vault.md,
// Access): a secret's own access edit, a group's membership change, a group
// deleted, a member leaving the team. The caller writes its change and passes
// who could use the secret before; this works out who lost use and who gained
// it, marks the value exposed when someone who lost use is recorded as holding
// it, ends the approvals of the people who lost use, records the change on the
// secret, tells the managers about a widening they did not make, and moves the
// redaction version so every daemon refetches.

import type { Doc, Id } from "../_generated/dataModel";
import { emitNotification } from "../notificationRouter";
import { withdrawCore } from "../sessionDecisions";
import { bumpRedaction, joinNames, recordSecretEvent, refreshApprovalDecision } from "./secretApprovals";
import { peopleWith, teamOfWorkspace } from "./secretAccess";
import { displayName } from "./displayNames";

type Ctx = { db: any };
type SecretRow = Doc<"secrets">;

/** The people who can use a row now, by id. */
export const usersWithUse = async (ctx: Ctx, row: Pick<SecretRow, "workspace" | "access">) => new Set((await peopleWith(ctx, row, "use")).map(String));

/** The people who can manage a row now, by id. */
export const usersWithManage = async (ctx: Ctx, row: Pick<SecretRow, "workspace" | "access">) => new Set((await peopleWith(ctx, row, "manage")).map(String));

/** Event kinds that put a value in a person's hands: their agents, their browser, their daemon or their screen. */
const HOLD_KINDS = ["read", "signed_in", "redaction_sync", "revealed"] as const;

/** Whether `userId` is recorded holding a value: an event of theirs at or after `from`, and before `before` when given. */
async function held(ctx: Ctx, secretId: Id<"secrets">, userId: string, from: number, before?: number): Promise<boolean> {
  for (const kind of HOLD_KINDS) {
    const hit = await ctx.db
      .query("secret_events")
      .withIndex("by_secret_actor_kind_at", (q: any) => {
        const at = q.eq("secret_id", secretId).eq("actor_user_id", userId as Id<"users">).eq("kind", kind).gte("at", from);
        return before === undefined ? at : at.lt("at", before);
      })
      .first();
    if (hit) return true;
  }
  return false;
}

/**
 * Mark exposure after people lost use: the current value when any of them is
 * recorded holding it since it was written, and each live kept version they
 * are recorded holding from before it was rotated away. Nobody recorded, no
 * mark. Returns how many of them hold the current value.
 */
async function markExposure(ctx: Ctx, row: SecretRow, losers: string[], now: number): Promise<number> {
  if (!losers.length || row.status !== "ready") return 0;
  const since = row.value_updated_at ?? row.updated_at;
  let holders = 0;
  for (const u of losers) if (await held(ctx, row._id, u, since)) holders++;
  if (holders && !row.exposed_at) await ctx.db.patch(row._id, { exposed_at: now });
  // by_secret orders by rotated_at: each kept value was current from the rotation before it (or the secret's creation) until its own.
  const versions: Doc<"secret_versions">[] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", row._id)).collect();
  for (const [i, ver] of versions.entries()) {
    if (ver.expires_at <= now || ver.exposed_at) continue;
    const from = i > 0 ? versions[i - 1].rotated_at : row.created_at;
    for (const u of losers) {
      if (await held(ctx, row._id, u, from, ver.rotated_at)) {
        await ctx.db.patch(ver._id, { exposed_at: now });
        break;
      }
    }
  }
  return holders;
}

/** End the approvals of people who lost use: their sessions read nothing more on them, and an open card covering only this secret is withdrawn. */
async function endApprovalsOf(ctx: Ctx, row: SecretRow, losers: Set<string>, now: number) {
  const approvals: Doc<"secret_approvals">[] = await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id)).collect();
  for (const a of approvals) {
    const conversation: Doc<"conversations"> | null = await ctx.db.get(a.conversation_id);
    if (!conversation || !losers.has(String(conversation.user_id))) continue;
    // A give was made for someone without use: losing use they never had changes nothing about it.
    if (a.via === "give") continue;
    await ctx.db.delete(a._id);
    if (a.status !== "pending") continue;
    if (await refreshApprovalDecision(ctx, a.decision_id)) continue;
    const decision = await ctx.db.get(a.decision_id);
    if (decision?.status === "pending") await withdrawCore(ctx as any, decision, now, undefined, `${row.name}'s access changed: you can no longer use it`);
  }
}

/**
 * After a change to who may use `row`: everything that follows from it.
 * `before` is the people with use before the write; `managersBefore` the
 * people with manage, to tell whether the actor widened something they did
 * not manage (an admin's override). `quiet` skips the event and notices
 * (a team being deleted).
 */
export async function afterAccessChange(
  ctx: Ctx,
  rowId: Id<"secrets">,
  before: Set<string>,
  managersBefore: Set<string>,
  actor: Id<"users">,
  detail: string,
  opts: { quiet?: boolean } = {},
): Promise<{ lost: string[]; gained: string[]; holders: number } | null> {
  const row: SecretRow | null = await ctx.db.get(rowId);
  if (!row) return null;
  const now = Date.now();
  const after = await usersWithUse(ctx, row);
  const lost = [...before].filter((u) => !after.has(u));
  const gained = [...after].filter((u) => !before.has(u));
  const holders = await markExposure(ctx, row, lost, now);
  if (lost.length) await endApprovalsOf(ctx, row, new Set(lost), now);
  await bumpRedaction(ctx, row.workspace);
  if (opts.quiet) return { lost, gained, holders };
  await recordSecretEvent(ctx, row, "access_changed", { actor, detail });
  // A widening by someone who did not manage it (an admin's override) is told to the people who do.
  if (gained.length && !managersBefore.has(String(actor))) {
    const recipients = [...managersBefore].filter((u) => u !== String(actor)) as Id<"users">[];
    if (recipients.length) await noticeManagers(ctx, row, actor, recipients, `gave ${await namesFor(ctx, gained)} access to ${row.name}`);
  }
  return { lost, gained, holders };
}

const namesFor = async (ctx: Ctx, ids: string[]) =>
  joinNames(await Promise.all(ids.slice(0, 4).map(async (id) => displayName(await ctx.db.get(id as Id<"users">))))) + (ids.length > 4 ? ` and ${ids.length - 4} more` : "");

/** A notice to a secret's managers or admins, linking to the secret on the Vault page. */
export async function noticeManagers(ctx: Ctx, row: Pick<SecretRow, "workspace" | "short_id">, actor: Id<"users"> | undefined, recipients: Id<"users">[], message: string) {
  const teamId = teamOfWorkspace(row.workspace);
  if (!teamId || !recipients.length) return;
  await emitNotification(ctx as any, {
    event_type: "permission_request",
    ...(actor ? { actor_user_id: actor } : {}),
    entity_type: "team",
    entity_id: teamId,
    message,
    link: `/vault?s=${row.short_id}`,
    recipient_ids: recipients,
  } as any);
}

/** One line of what an access change did, by subject: "Payments: can use → removed · Bob: → can use". */
export function describeChange(before: Map<string, string>, after: Map<string, string>): string {
  const parts: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(key);
    const now = after.get(key);
    if (was === now) continue;
    parts.push(`${key}: ${was ?? "none"} → ${now ?? "removed"}`);
  }
  return parts.join(" · ") || "unchanged";
}
