import { v } from "convex/values";
import { PAGE_SHOT_LIMITS, PAGE_SHOT_REFUSALS, type PageShotRefusal } from "@codecast/shared/contracts/pageShot";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./functions";
import { teamGateAdmitsHolder } from "./artifacts";
import { bumpWindow } from "./ipRateLimit";
import { recordRowAccess } from "./lib/accessLog";
import { eTokenFor, gateFailure, isExpired, mTokenFor, sha256Hex } from "./lib/artifactGates";
import { getAuthenticatedUserId } from "./permissions";

// Pictures of published pages (contracts/pageShot.ts): who may have one, and
// how much browser time a day they take. The drawing is infra/replay-player.

const DAY = 24 * 60 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;
const PASSES_PER_10_MIN = 120;

type Keys = { k?: string; e?: string; m?: string };

/**
 * The keys this person opens the page with, or why they may not. The rule is
 * the page's own (gateFailure): an open page is anyone's, a team page takes a
 * current member. A password is asked of everyone, the owner too, so `k` is
 * only ever what the caller brought.
 */
async function openPage(ctx: MutationCtx, page: Doc<"artifacts"> | null, userId: Id<"users">, k: string | undefined): Promise<{ keys: Keys } | { refused: PageShotRefusal }> {
  if (!page) return { refused: "not_found" };
  const m = (await mTokenFor(page, String(userId))) ?? undefined;
  const e = page.email_gate && page.owner_key && page.user_id === userId ? await eTokenFor(page.owner_key, page.slug) : undefined;
  const admits = (holder: string) => teamGateAdmitsHolder(ctx, page, holder);
  if (page.team_gate && (await gateFailure({ ...page, password_hash: null, email_gate: false, expires_at: null }, { m }, admits))) return { refused: "not_found" };
  if (isExpired(page)) return { refused: "expired" };
  if (page.password_hash && (await gateFailure({ ...page, email_gate: false }, { k, m }, admits))) return { refused: "password" };
  if (await gateFailure(page, { k, e, m }, admits)) return { refused: "email" };
  return { keys: { ...(page.password_hash ? { k } : {}), ...(e ? { e } : {}), ...(m ? { m } : {}) } };
}

const refuse = (reason: PageShotRefusal, more: { retry_at?: number } = {}) => ({ ok: false as const, reason, message: PAGE_SHOT_REFUSALS[reason], ...more });

/**
 * Accept the hash of a pass the caller made: it stands for one page, its
 * version now, and this person, once, for a minute. `password` in the answer
 * says the page wants its password too, which the pass does not replace.
 */
export const pass = mutation({
  args: { api_token: v.optional(v.string()), slug: v.string(), pass_hash: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    if (!SHA256.test(args.pass_hash)) throw new Error("pass_hash is a sha256 in hex");
    if (!(await bumpWindow(ctx.db, `page-shot-pass:${userId}`, PASSES_PER_10_MIN, 10 * 60_000)).ok) return refuse("busy");
    const page = await ctx.db.query("artifacts").withIndex("by_slug", (q) => q.eq("slug", args.slug)).first();
    const open = await openPage(ctx, page, userId, undefined);
    if ("refused" in open && open.refused !== "password") return refuse(open.refused);
    if (await ctx.db.query("page_shots").withIndex("by_pass", (q) => q.eq("pass_hash", args.pass_hash)).first()) return refuse("pass");
    const now = Date.now();
    for (const old of await ctx.db.query("page_shots").withIndex("by_creation_time", (q) => q.lt("_creationTime", now - 2 * DAY)).take(20)) await ctx.db.delete(old._id);
    await ctx.db.insert("page_shots", { pass_hash: args.pass_hash, artifact_id: page!._id, version: page!.version, user_id: userId, expires_at: now + PAGE_SHOT_LIMITS.pass_ttl_ms });
    return { ok: true as const, version: page!.version, password: "refused" in open };
  },
});

/**
 * The worker presents a pass before it starts a browser. Any presentation
 * uses the pass up. Access is read again here, so a person removed from the
 * team since the pass was made gets nothing. `receipt_hash` is the worker's
 * own: only it can report what the drawing used (settle).
 */
export const admit = internalMutation({
  args: { pass: v.string(), k: v.optional(v.string()), receipt_hash: v.string() },
  handler: async (ctx, args) => {
    const hash = await sha256Hex(args.pass);
    const shot = await ctx.db.query("page_shots").withIndex("by_pass", (q) => q.eq("pass_hash", hash)).first();
    const now = Date.now();
    if (!shot || shot.started_at !== undefined || shot.expires_at <= now || !SHA256.test(args.receipt_hash)) return refuse("pass");
    const stop = async (reason: PageShotRefusal, more?: { retry_at?: number }) => { await ctx.db.delete(shot._id); return refuse(reason, more); };

    const page = await ctx.db.get(shot.artifact_id);
    const open = await openPage(ctx, page, shot.user_id, args.k);
    if ("refused" in open) return await stop(open.refused);
    if (page!.version !== shot.version) return await stop("changed");

    const { reserved_s, day_s, person_day_s, at_once } = PAGE_SHOT_LIMITS;
    const day = await ctx.db.query("page_shots").withIndex("by_started", (q) => q.gt("started_at", now - DAY)).collect();
    if (day.filter((s) => !s.settled && s.started_at! > now - reserved_s * 1000).length >= at_once) return await stop("busy");
    for (const [rows, cap] of [[day, day_s], [day.filter((s) => s.user_id === shot.user_id), person_day_s]] as const) {
      const retry_at = roomAt(rows, cap - reserved_s);
      if (retry_at !== null) return await stop("budget", { retry_at });
    }
    await ctx.db.patch(shot._id, { started_at: now, seconds: reserved_s, receipt_hash: args.receipt_hash });
    await recordRowAccess(ctx, "artifacts", page, { actor: { userId: shot.user_id }, action: "open", client: "cli" });
    return { ok: true as const, slug: page!.slug, version: page!.version, keys: open.keys };
  },
});

/** Null when these drawings leave room under `cap` seconds; else when enough of them are a day old. */
function roomAt(rows: Doc<"page_shots">[], cap: number): number | null {
  let over = rows.reduce((sum, s) => sum + (s.seconds ?? 0), 0) - cap;
  if (over <= 0) return null;
  for (const s of rows) if ((over -= s.seconds ?? 0) <= 0) return s.started_at! + DAY;
  return Date.now() + DAY;
}

/** A browser that started and closed at once still took this long. */
const LEAST_S = 3;

/** What a drawing used, in place of what was held for it. Once, and never more than was held. */
export const settle = internalMutation({
  args: { pass: v.string(), receipt: v.string(), seconds: v.number() },
  handler: async (ctx, args) => {
    const hash = await sha256Hex(args.pass);
    const shot = await ctx.db.query("page_shots").withIndex("by_pass", (q) => q.eq("pass_hash", hash)).first();
    if (!shot?.receipt_hash || shot.settled || shot.receipt_hash !== (await sha256Hex(args.receipt))) return { ok: false };
    const seconds = Math.min(PAGE_SHOT_LIMITS.reserved_s, Math.max(LEAST_S, Math.ceil(args.seconds) || PAGE_SHOT_LIMITS.reserved_s));
    await ctx.db.patch(shot._id, { settled: true, seconds });
    return { ok: true };
  },
});
