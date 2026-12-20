import { v } from "convex/values";
import { mutation, query } from "./functions";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Id } from "./_generated/dataModel";
import { ownMod, reachesMod, tokenUser } from "./modLocal";

/**
 * Calls from a mod's UI into its local half ($.local.call), as a queue: the
 * web enqueues one and watches it; the daemon running that half claims it and
 * writes the answer (modLocal.cliClaimCalls / cliFinishCall). Its own module:
 * a call is not a row of any collection the store syncs.
 */

/**
 * How long a finished call is kept. A caller waits at most two minutes for its
 * answer (modLocal's CALL_EXPIRY_MS, the web's own timer), so a call this old
 * is read by no one.
 */
const CALL_TTL_MS = 10 * 60_000;
const PRUNE_PER_CALL = 20;

/**
 * Queue a call into a mod's local half. It runs on the author's machines, so
 * it lands in the author's queue (`user_id`) whoever made it; `caller_id` is
 * who reads the answer. A shared mod takes calls from every member of its team.
 */
export async function enqueueCall(ctx: any, userId: Id<"users">, mod: any, method: string, callArgs: unknown) {
  if (!(await reachesMod(ctx, userId, mod))) throw new Error("a local call reaches only your own mods and your team's shared ones");
  if (!mod.local_code) throw new Error(`${mod.name} has no local half`);
  const now = Date.now();
  const id = await ctx.db.insert("mod_calls", { mod_id: mod._id, user_id: mod.user_id, caller_id: userId, method: method.slice(0, 80), args: callArgs ?? null, status: "pending", created_at: now, updated_at: now });
  // Prune only rows past their TTL. Reading the newest rows to keep a count
  // put the fresh end of the index in every enqueue's read set, so a second
  // call to the same mod and the daemon's claim and finish patches on recent
  // calls each conflicted with it, and a burst of calls failed outright.
  const old = await ctx.db.query("mod_calls").withIndex("by_mod_created", (q: any) => q.eq("mod_id", mod._id).lt("created_at", now - CALL_TTL_MS)).take(PRUNE_PER_CALL);
  for (const c of old) await ctx.db.delete(c._id);
  return id;
}

export async function readCall(ctx: any, userId: Id<"users">, id: Id<"mod_calls">) {
  const call = await ctx.db.get(id);
  if (!call || String(call.caller_id ?? call.user_id) !== String(userId)) return null;
  return { status: call.status, result: call.result, error: call.error, device_name: call.device_name };
}

export const webCall = mutation({
  args: { mod_id: v.id("mods"), method: v.string(), args: v.optional(v.any()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not signed in");
    return await enqueueCall(ctx, userId, await ctx.db.get(args.mod_id), args.method, args.args);
  },
});

export const webGetCall = query({
  args: { id: v.id("mod_calls") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    return userId ? await readCall(ctx, userId, args.id) : null;
  },
});

/** `cast mod call`: the same call from a terminal, to try a local half without its UI. */
export const cliCall = mutation({
  args: { api_token: v.string(), name: v.string(), method: v.string(), args: v.optional(v.any()) },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const mod = await ownMod(ctx, userId, args.name);
    if (!mod) return { error: `no mod named "${args.name}"` };
    try {
      return { id: await enqueueCall(ctx, userId, mod, args.method, args.args) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
});

export const cliGetCall = query({
  args: { api_token: v.string(), id: v.id("mod_calls") },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    return (await readCall(ctx, userId, args.id)) ?? { error: "no such call" };
  },
});
