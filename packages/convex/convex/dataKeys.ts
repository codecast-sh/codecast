// Each workspace's data keys, wrapped (docs/architecture/vault.md
// "Encryption and where values travel"). Only the key service opens one, so this table alone opens
// nothing. Every sealed value also carries its own wrapped key: a row here
// is the key the next write uses, and holds the recovery copy.
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./functions";

const purpose = v.union(v.literal("value"), v.literal("digest"));

/** The key new values of a workspace are written under, made under this master key; the oldest, so every writer agrees. */
export const current = internalQuery({
  args: { scope: v.string(), purpose, master: v.string() },
  handler: async (ctx, args): Promise<{ master: string; wrapped: string } | null> => {
    const row = await ctx.db.query("data_keys").withIndex("by_scope", (q) => q.eq("scope", args.scope).eq("purpose", args.purpose).eq("master", args.master)).first();
    return row ? { master: row.master, wrapped: row.wrapped } : null;
  },
});

/** Keep a new key, unless another write kept one first: the answer is the one to use. */
export const keep = internalMutation({
  args: { scope: v.string(), purpose, master: v.string(), wrapped: v.string(), recovery: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ master: string; wrapped: string }> => {
    const first = await ctx.db.query("data_keys").withIndex("by_scope", (q) => q.eq("scope", args.scope).eq("purpose", args.purpose).eq("master", args.master)).first();
    if (first) return { master: first.master, wrapped: first.wrapped };
    await ctx.db.insert("data_keys", { ...args, created_at: Date.now() });
    return { master: args.master, wrapped: args.wrapped };
  },
});
