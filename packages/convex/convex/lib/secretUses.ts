// How often a secret was read, last when and from which session, in a
// secret_uses row of its own. Every read judges access on the `secrets` row,
// so counting there made each count a write conflict for the reads running
// beside it: a key many agents share failed its reads after Convex's retries.
import type { Doc, Id } from "../_generated/dataModel";

type SecretUses = Pick<Doc<"secret_uses">, "last_used_at" | "last_used_by_conversation" | "use_count">;

export const USE_KINDS = new Set(["read", "signed_in"]);

const usesRow = async (ctx: any, secretId: Id<"secrets">): Promise<Doc<"secret_uses"> | null> =>
  await ctx.db.query("secret_uses").withIndex("by_secret", (q: any) => q.eq("secret_id", secretId)).unique();

/** The secret's counters. One not read since they moved here still has them on its own row (LEGACY). */
export async function usesOf(ctx: any, secret: Doc<"secrets">): Promise<Partial<SecretUses>> {
  const { last_used_at, last_used_by_conversation, use_count } = (await usesRow(ctx, secret._id)) ?? secret;
  return { last_used_at, last_used_by_conversation, use_count };
}

/** Fold the read events since the last count, up to `through`, into the counters. Returns how many it counted. */
export async function countUses(ctx: any, secret: Doc<"secrets">, through: number): Promise<number> {
  const held = await usesRow(ctx, secret._id);
  const before: Partial<SecretUses> = held ?? secret;
  const from = before.last_used_at ?? 0;
  if (through <= from) return 0;
  const events: Doc<"secret_events">[] = await ctx.db.query("secret_events").withIndex("by_secret_at", (q: any) => q.eq("secret_id", secret._id).gt("at", from).lte("at", through)).collect();
  const uses = events.filter((e) => USE_KINDS.has(e.kind));
  const last = uses.at(-1);
  if (!last) return 0;
  const next = { last_used_at: last.at, last_used_by_conversation: last.conversation_id, use_count: (before.use_count ?? 0) + uses.length };
  if (held) await ctx.db.patch(held._id, next);
  else await ctx.db.insert("secret_uses", { secret_id: secret._id, ...next });
  return uses.length;
}

/** The secret is being deleted. */
export async function dropUses(ctx: any, secretId: Id<"secrets">): Promise<void> {
  const held = await usesRow(ctx, secretId);
  if (held) await ctx.db.delete(held._id);
}
