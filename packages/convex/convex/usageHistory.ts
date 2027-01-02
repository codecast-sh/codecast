// How full each account has been, and when the pool runs out at that pace.
//
// A device row holds only the latest reading of each account, so the history is
// sampled from those rows on a cron: a heartbeat stays as cheap as it was, and
// nothing that reads `devices` live re-runs. A point is stored only when a
// meter moved (account_meter_days). The arithmetic is shared with the web and
// the CLI (@codecast/shared/contracts/accountRunway).
import { v } from "convex/values";
import { canCarrySessions, mergeReadings } from "@codecast/shared/contracts";
import {
  meterMoved, meterPoint, poolLine, poolPace, withKnownWindows,
  type MeterPoint, type PoolAccount, type ProviderPool,
} from "@codecast/shared/contracts/accountRunway";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import { PoolReads, poolUsageOverlay, SEALER_STALE_MS } from "./accountPool";
import type { CcUsage } from "./ccAccountsShared";
import { internalMutation, internalQuery, query } from "./functions";
import { getAuthenticatedUserId } from "./pendingMessages";
import { poolMasks } from "./lib/poolLogins";
import { normalizeEmail } from "./lib/sessionAccount";
import { spendCapsOf } from "./lib/spendCaps";
import { dayStartUtc } from "./lib/userSend";

const DAY_MS = 24 * 3600_000;
export const METER_KEEP_DAYS = 14;
/** The graph's span. */
export const LINE_DAYS = 7;
const PAGE = 40;
const WRITE_BATCH = 50;

type Provider = "claude" | "codex";
type Reading = { user_id: Id<"users">; provider: Provider; email: string; point: MeterPoint };
type Profile = NonNullable<Doc<"devices">["cc_accounts"]>["profiles"][number] & {
  // Laid on a pool copy whose sharer's login is refused (poolUsageOverlay).
  access_refused_at?: number | null;
};
type Machine = Pick<Doc<"devices">, "user_id" | "cc_accounts" | "codex_accounts" | "codex_usage">;

const readingKey = (r: Pick<Reading, "user_id" | "provider" | "email">) => `${r.user_id}|${r.provider}|${r.email}`;
const validPoint = v.object({
  at: v.number(), week: v.optional(v.number()), week_reset: v.optional(v.number()),
  session: v.optional(v.number()), session_reset: v.optional(v.number()),
});
const validReading = v.object({
  user_id: v.id("users"), provider: v.union(v.literal("claude"), v.literal("codex")), email: v.string(), point: validPoint,
});

/** A machine's Codex accounts. A cloud host may know its account only from what Codex said as turns ran (codex_usage). */
function codexProfiles(d: Machine) {
  const own = d.codex_accounts;
  return (own?.profiles ?? []).map((p) => (p.email && p.email === own!.active_email ? { ...p, usage: mergeReadings(p.usage as CcUsage, d.codex_usage as CcUsage, Date.now()) } : p));
}

/** One page of machines' readings taken since `since`, each under the person who owns the login: a pool copy's is its sharer's. */
export const readPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), since: v.number() },
  handler: async (ctx, args): Promise<{ readings: Reading[]; cursor: string | null }> => {
    const page = await ctx.db.query("devices").paginate({ cursor: args.cursor, numItems: PAGE });
    const reads = new PoolReads(ctx);
    const readings: Reading[] = [];
    const add = (user_id: Id<"users"> | undefined, provider: Provider, email: string | undefined, usage: unknown) => {
      const u = usage as CcUsage | undefined;
      if (user_id && email && u && u.fetched_at >= args.since && (u.session || u.weekly)) readings.push({ user_id, provider, email: normalizeEmail(email), point: meterPoint(u) });
    };
    for (const d of page.page) {
      if (d.last_seen < args.since) continue;
      for (const p of d.cc_accounts?.profiles ?? []) {
        const share = p.pool_share_id && p.usage ? await reads.share(p.pool_share_id) : undefined;
        add(p.pool_share_id ? share?.user_id : d.user_id, "claude", share?.email ?? p.email, p.usage);
      }
      for (const p of codexProfiles(d)) add(d.user_id, "codex", p.email, p.usage);
    }
    return { readings, cursor: page.isDone ? null : page.continueCursor };
  },
});

/** Append each reading that moved its account's meter since the last one stored. */
export const store = internalMutation({
  args: { readings: v.array(validReading) },
  handler: async (ctx, { readings }): Promise<number> => {
    let stored = 0;
    for (const { point, ...account } of readings) {
      const day_start = dayStartUtc(point.at);
      const last = await ctx.db.query("account_meter_days").withIndex("by_account_day", (q) =>
        q.eq("user_id", account.user_id).eq("provider", account.provider).eq("email", account.email)).order("desc").first();
      const before = last?.points.at(-1);
      // Each day opens with a point, so a quiet account keeps a reading inside the days that are kept.
      if (before && (point.at <= before.at || (last!.day_start === day_start && !meterMoved(before, point)))) continue;
      if (last?.day_start === day_start) await ctx.db.patch(last._id, { points: [...last.points, point] });
      else await ctx.db.insert("account_meter_days", { ...account, day_start, points: [point] });
      stored++;
    }
    return stored;
  },
});

/** Every machine's readings, the newest of each account, a page at a time. */
export const sample = internalAction({
  args: {},
  handler: async (ctx): Promise<{ accounts: number; stored: number }> => {
    const since = Date.now() - DAY_MS;
    const newest = new Map<string, Reading>();
    let cursor: string | null = null;
    do {
      const page: { readings: Reading[]; cursor: string | null } = await ctx.runQuery(internal.usageHistory.readPage, { cursor, since });
      for (const r of page.readings) {
        const seen = newest.get(readingKey(r));
        if (!seen || seen.point.at < r.point.at) newest.set(readingKey(r), r);
      }
      cursor = page.cursor;
    } while (cursor);
    const all = [...newest.values()];
    let stored = 0;
    for (let i = 0; i < all.length; i += WRITE_BATCH) {
      stored += await ctx.runMutation(internal.usageHistory.store, { readings: all.slice(i, i + WRITE_BATCH) });
    }
    return { accounts: all.length, stored };
  },
});

export const prune = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const old = await ctx.db.query("account_meter_days").withIndex("by_day", (q) => q.lt("day_start", dayStartUtc(Date.now()) - METER_KEEP_DAYS * DAY_MS)).take(200);
    for (const row of old) await ctx.db.delete(row._id);
    if (old.length === 200) await ctx.scheduler.runAfter(1000, internal.usageHistory.prune, {});
    return old.length;
  },
});

type Seen = PoolAccount & { owner: Id<"users">; email: string; provider: Provider };

/**
 * The accounts the viewer's machines can run on, Claude and Codex apart: each
 * one's windows and whether it counts as room, the pool's pace over the last
 * day, and its use over LINE_DAYS. The reader works out the runway from these
 * as of its own clock (poolRunway). An account kept for one job on any machine
 * is not room; one that can sign in on any machine is not signed out.
 */
export const pool = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<ProviderPool[] | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const now = Date.now();
    const reads = new PoolReads(ctx);
    const devices = await reads.devices(userId);
    const [caps, masks] = await Promise.all([spendCapsOf(ctx, userId, now), poolMasks(ctx, userId, devices)]);

    const seen = new Map<string, Seen>();
    const note = (next: Seen) => {
      const id = readingKey({ user_id: next.owner, provider: next.provider, email: next.email });
      const was = seen.get(id);
      if (!was) { seen.set(id, next); return; }
      const states = [was, next];
      const lead = states.find((s) => s.state === "reserved") ?? states.find((s) => s.state === "usable") ?? was;
      seen.set(id, { ...lead, plan: was.plan ?? next.plan, usage: mergeReadings(was.usage, next.usage, now) });
    };
    for (const d of devices) {
      if (now - d.last_seen > SEALER_STALE_MS) continue;
      const add = (provider: Provider, p: Profile, share: { user_id: Id<"users">; email: string } | null, label: string | undefined) => {
        const login = share?.email ?? p.email;
        if (!login) return;
        note({
          key: "", provider, owner: share?.user_id ?? userId, email: normalizeEmail(login), label: label ?? login,
          state: p.reserved_for ? "reserved" : canCarrySessions(p, now) ? "usable" : p.access_refused_at ? "refused" : "signed_out",
          ...(p.reserved_for ? { reserved_for: p.reserved_for } : {}),
          ...(p.subscription ? { plan: p.subscription } : {}),
          usage: (p.usage as CcUsage | undefined) ?? null,
        });
      };
      for (const p of await poolUsageOverlay(ctx, userId, d.cc_accounts?.profiles ?? [], caps, reads)) {
        const share = p.pool_share_id ? await reads.share(p.pool_share_id) : null;
        add("claude", p, share, share ? masks.shareLabel(share._id) : undefined);
      }
      for (const p of codexProfiles(d)) add("codex", p, null, undefined);
    }

    // One day more than the graph draws: the reading that stood when it opens.
    const from = dayStartUtc(now) - (LINE_DAYS + 1) * DAY_MS;
    const owners = [...new Set([...seen.values()].map((a) => a.owner))];
    const rows = (await Promise.all(owners.map((owner) =>
      ctx.db.query("account_meter_days").withIndex("by_user_day", (q) => q.eq("user_id", owner).gte("day_start", from)).collect()))).flat();
    const points = new Map<string, MeterPoint[]>();
    for (const r of rows) points.set(readingKey(r), [...(points.get(readingKey(r)) ?? []), ...r.points]);

    return (["claude", "codex"] as const).flatMap((provider): ProviderPool[] => {
      const all = [...seen].filter(([, a]) => a.provider === provider);
      if (!all.length) return [];
      const readings = all.map(([id, a]) => {
        const own = (points.get(id) ?? []).sort((x, y) => x.at - y.at);
        // The reading the meters show now, which the next sample would store.
        const live = own.length && a.usage && a.usage.fetched_at > own.at(-1)!.at ? [meterPoint(a.usage)] : [];
        return { state: a.state, points: [...own, ...live] };
      });
      const of = (keep: (state: PoolAccount["state"]) => boolean) => readings.flatMap((r) => (keep(r.state) ? [r.points] : []));
      return [{
        provider,
        accounts: all.map(([, { owner: _owner, email: _email, provider: _provider, ...a }], i) => ({
          ...a, key: `${provider}-${i}`, ...(a.usage ? { usage: withKnownWindows(a.usage, readings[i]!.points) } : {}),
        })),
        // Work done on an account that has since signed out moves to the others; a kept account's is not the pool's.
        pace: poolPace(of((state) => state !== "reserved"), now),
        line: poolLine(of((state) => state === "usable"), now, LINE_DAYS * DAY_MS),
      }];
    });
  },
});
