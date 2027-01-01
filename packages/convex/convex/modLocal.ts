import { personNamer } from "./lib/personNaming";
import { v } from "convex/values";
import { mutation, query } from "./functions";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { isTeamMember } from "./privacy";
import type { Id } from "./_generated/dataModel";

/**
 * The local tier of codecast mods (plan pl-839): the half of a mod that the
 * daemon runs on a machine the author owns. This module is the bridge between
 * that half and the app. A daemon fetches the local code of its user's
 * enabled mods (and runs each unless it is turned off for that machine),
 * reports what each is doing there, publishes
 * values the sandboxed half reads ($.publish / $.local.get), and claims and
 * answers the calls the sandboxed half makes ($.local.call).
 */

const MAX_VALUE = 200_000;
const MAX_KEYS = 100;
/** A call nobody claimed in this long has been given up on by its caller; it never runs late. */
const CALL_EXPIRY_MS = 120_000;
/**
 * How far back the queue looks for a waiting call. A caller gives up at
 * CALL_EXPIRY_MS, and every call ever claimed leaves its old "pending" index
 * entry behind for days: read from the start, finding nothing took 1.1 s
 * (2027-01-01). Past the expiry, so a call that just ran out still gets its
 * answer.
 */
const CALL_LOOKBACK_MS = 10 * 60_000;
const pendingCalls = (ctx: any, userId: Id<"users">) =>
  ctx.db.query("mod_calls").withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "pending").gt("_creationTime", Date.now() - CALL_LOOKBACK_MS));

export async function tokenUser(ctx: any, api_token: string): Promise<Id<"users"> | null> {
  const result = await verifyApiToken(ctx, api_token);
  return result ? (result.userId as Id<"users">) : null;
}

export async function ownMod(ctx: any, userId: Id<"users">, name: string) {
  return await ctx.db.query("mods").withIndex("by_user_name", (q: any) => q.eq("user_id", userId).eq("name", name)).first();
}

/**
 * The team a mod is shared with, while its author is on that team. The author alone writes the mod's code, its secrets
 * and its local half, so once they leave the team stops running it; it is theirs, and a member who wants it publishes
 * their own copy. Every reader of a shared mod asks here.
 */
export async function sharedTeamOf(ctx: any, mod: any): Promise<Id<"teams"> | null> {
  return mod?.shared && mod.team_id && (await isTeamMember(ctx, mod.user_id, mod.team_id)) ? mod.team_id : null;
}

/** The mods shared with a team, by authors who are on it. */
export async function modsSharedWith(ctx: any, teamId: Id<"teams">): Promise<any[]> {
  const rows: any[] = (await ctx.db.query("mods").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect()).filter((r: any) => r.shared);
  const stands = await Promise.all(rows.map((r) => sharedTeamOf(ctx, r)));
  return rows.filter((_, i) => stands[i]);
}

/** A team's shared mods other members wrote, when the viewer belongs to it: what a member runs beside their own. */
export async function teamSharedMods(ctx: any, userId: Id<"users">, teamId: Id<"teams"> | undefined) {
  if (!teamId || !(await isTeamMember(ctx, userId, teamId))) return [];
  return (await modsSharedWith(ctx, teamId)).filter((r) => String(r.user_id) !== String(userId));
}

/** The author, or a member of the team the mod is shared with: who may read its local half's values and call into it. */
export async function reachesMod(ctx: any, userId: Id<"users">, mod: any): Promise<boolean> {
  if (!mod) return false;
  if (String(mod.user_id) === String(userId)) return true;
  const team = await sharedTeamOf(ctx, mod);
  return !!team && (await isTeamMember(ctx, userId, team));
}

/** The daemon's view: every enabled mod of this user with a local half. */
export const cliLocalMods = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const rows = await ctx.db.query("mods").withIndex("by_user_name", (q: any) => q.eq("user_id", userId)).collect();
    return {
      mods: rows
        .filter((r: any) => r.local_code)
        .map((r: any) => ({ id: r._id, name: r.name, title: r.title, rev: r.rev, enabled: r.enabled, local_hash: r.local_hash, local_code: r.local_code, manifest: r.manifest, local_off: r.local_off ?? [], local_devices: r.local_devices ?? [] })),
    };
  },
});

/** A daemon says what a local half is doing on its machine. Written only on a change: every viewer syncs the mod row. */
export const cliReportLocal = mutation({
  args: { api_token: v.string(), name: v.string(), device_name: v.string(), state: v.union(v.literal("running"), v.literal("off"), v.literal("failed")), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const mod = await ownMod(ctx, userId, args.name);
    if (!mod) return { error: `no mod named "${args.name}"` };
    const error = args.state === "failed" ? args.error?.slice(0, 500) : undefined;
    const list: any[] = mod.local_devices ?? [];
    const prev = list.find((d) => d.device === args.device_name);
    if (prev && prev.state === args.state && prev.error === error) return { ok: true, unchanged: true };
    const next = [...list.filter((d) => d.device !== args.device_name), { device: args.device_name, state: args.state, ...(error ? { error } : {}), at: Date.now() }];
    await ctx.db.patch(mod._id, { local_devices: next });
    return { ok: true };
  },
});

/** Turn a local half on or off for one machine. The same field the Mods page writes. */
export const cliSetLocalDevice = mutation({
  args: { api_token: v.string(), name: v.string(), device_name: v.string(), on: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const mod = await ownMod(ctx, userId, args.name);
    if (!mod?.local_code) return { error: `${args.name} has no local half (its manifest names one under "local")` };
    await ctx.db.patch(mod._id, { local_off: withDevice(mod.local_off, args.device_name, !args.on) });
    return { ok: true };
  },
});

/** The off-list with `device` added or removed. */
export function withDevice(list: string[] | undefined, device: string, off: boolean): string[] {
  const rest = (list ?? []).filter((d) => d !== device);
  return off ? [...rest, device] : rest;
}

/** One value from a local half, latest write wins. */
export const cliPublish = mutation({
  args: { api_token: v.string(), name: v.string(), key: v.string(), value: v.any(), device_name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const mod = await ownMod(ctx, userId, args.name);
    if (!mod) return { error: `no mod named "${args.name}"` };
    return await writeModState(ctx, mod, userId, args.key, args.value, args.device_name);
  },
});

/** One published value from a local half, latest wins. An unchanged value is not a write: every tab re-receives the state set on each one. */
async function writeModState(ctx: any, mod: any, userId: Id<"users">, key: string, value: unknown, deviceName?: string) {
  const text = JSON.stringify(value ?? null);
  if (text.length > MAX_VALUE) return { error: `a published value holds at most ${MAX_VALUE / 1000} KB` };
  const existing = await ctx.db.query("mod_state").withIndex("by_mod_key", (q: any) => q.eq("mod_id", mod._id).eq("key", key)).first();
  if (existing && JSON.stringify(existing.value ?? null) === text && existing.device_name === deviceName) return { ok: true, unchanged: true };
  const row = { value: value ?? null, device_name: deviceName, updated_at: Date.now() };
  if (existing) await ctx.db.patch(existing._id, row);
  else {
    const count = (await ctx.db.query("mod_state").withIndex("by_mod_key", (q: any) => q.eq("mod_id", mod._id)).take(MAX_KEYS + 1)).length;
    if (count >= MAX_KEYS) return { error: `a mod publishes at most ${MAX_KEYS} keys` };
    await ctx.db.insert("mod_state", { mod_id: mod._id, user_id: userId, key, ...row });
  }
  return { ok: true };
}

/** Hand the pending UI calls for these mods to the daemon that runs them. */
/**
 * The daemon's wake for its call queue: the id of a call still waiting, or
 * null. It changes only when a call arrives or is claimed, so the daemon's
 * subscription fires once per call and the claim follows within a round trip.
 */
export const cliPendingCall = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return null;
    const call = await pendingCalls(ctx, userId).first();
    return call ? String(call._id) : null;
  },
});

/**
 * Who made a call, for the local half: a shared mod takes calls from every
 * member of its team, and the half runs on the author's machine, so it is told
 * who is asking and whether that is the author.
 */
async function callerOf(ctx: any, call: any): Promise<{ id: string; name?: string; email?: string; is_author: boolean }> {
  const id = call.caller_id ?? call.user_id;
  const user = await ctx.db.get(id);
  const email = await personNamer(ctx, call.user_id).address(user); // told to the author's machine: only what the author may read
  return { id: String(id), ...(user?.name ? { name: user.name } : {}), ...(email ? { email } : {}), is_author: String(id) === String(call.user_id) };
}

export const cliClaimCalls = mutation({
  args: { api_token: v.string(), names: v.array(v.string()), device_name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const pending = await pendingCalls(ctx, userId).take(50);
    if (!pending.length) return { calls: [] };
    const names = new Map<string, string>();
    for (const name of args.names) {
      const mod = await ownMod(ctx, userId, name);
      if (mod) names.set(String(mod._id), name);
    }
    const calls = [];
    const now = Date.now();
    for (const c of pending) {
      if (now - c.created_at > CALL_EXPIRY_MS) {
        await ctx.db.patch(c._id, { status: "failed", error: "expired: no machine claimed it within 2 minutes", updated_at: now });
        continue;
      }
      const name = names.get(String(c.mod_id));
      if (!name) continue;
      await ctx.db.patch(c._id, { status: "running", device_name: args.device_name, updated_at: Date.now() });
      calls.push({ id: c._id, name, method: c.method, args: c.args, caller: await callerOf(ctx, c) });
    }
    return { calls };
  },
});

export const cliFinishCall = mutation({
  args: { api_token: v.string(), id: v.id("mod_calls"), result: v.optional(v.any()), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const call = await ctx.db.get(args.id);
    if (!call || String(call.user_id) !== String(userId)) return { error: "no such call" };
    const tooBig = args.result !== undefined && JSON.stringify(args.result).length > MAX_VALUE;
    await ctx.db.patch(args.id, {
      status: args.error || tooBig ? "failed" : "done",
      result: tooBig ? undefined : args.result,
      error: tooBig ? `the result is over ${MAX_VALUE / 1000} KB` : args.error?.slice(0, 4000),
      updated_at: Date.now(),
    });
    return { ok: true };
  },
});

/**
 * Everything the local halves this viewer runs published: their own, and those
 * of the team's shared mods, which the author's machines serve to every
 * member. Feeds the store's modState collection.
 */
export const webState = query({
  args: { team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const mine = await ctx.db.query("mod_state").withIndex("by_user", (q: any) => q.eq("user_id", userId)).collect();
    const shared = (await teamSharedMods(ctx, userId, args.team_id)).filter((m: any) => m.local_code);
    const theirs = await Promise.all(shared.map((m: any) => ctx.db.query("mod_state").withIndex("by_mod_key", (q: any) => q.eq("mod_id", m._id)).collect()));
    return [...mine, ...theirs.flat()];
  },
});
