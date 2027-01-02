// A role's caps and today's counters (docs/architecture/org-staffing.md S2),
// and its switch (S23.1). Leaf module: read from every write path and from
// org.health, so it imports nothing that imports them back.

import { DEFAULT_LINE_CARDS_CAP, type RoleDailyCaps } from "@codecast/shared/contracts/orgCapacity";
import { autonomyOn, defaultTrustFor } from "@codecast/shared/contracts/roleAutonomy";
import { utcDayKey } from "@codecast/shared/contracts/flowMap";

/** The UTC day (yyyy-mm-dd) today's counters count: the shared utcDayKey. */
export const utcDay: (now: number) => string = utcDayKey;

// `merges` (the-line.md L12) and `deploys` (deploys.md DP4) are counted only
// once a line merges or deploys, so a row written before has none and reads as zero.
export type RoleCounters = { day: string; hands: number; wakes: number; tokens: number; merges?: number; deploys?: number };

// Today's counters, reset when the stored day is not today. Every reader and
// writer of `counters` goes through this so a stale row never leaks yesterday.
export function countersFor(role: { counters?: RoleCounters | null }, now: number): RoleCounters {
  const day = utcDay(now);
  const c = role.counters;
  if (c && c.day === day) return { ...c };
  return { day, hands: 0, wakes: 0, tokens: 0 };
}

// Today's tokens live beside the role, one org_role_tokens row per session
// that works for it: every station's transcript sync adds to its own row, so
// none of them writes the role, and a spawn or a sweep reading the role never
// loses a write race to them. `counters.tokens` on the role is not written.
type Db = { db: any };

/** Adds `tokens` to what `conversationId` spent for its role today. */
export async function addRoleTokens(ctx: Db, roleId: any, conversationId: any, tokens: number, now: number): Promise<void> {
  if (!tokens) return;
  const day = utcDay(now);
  const row = await ctx.db.query("org_role_tokens").withIndex("by_conversation_day", (q: any) => q.eq("conversation_id", conversationId).eq("day", day)).first();
  if (row) await ctx.db.patch(row._id, { tokens: row.tokens + tokens });
  else await ctx.db.insert("org_role_tokens", { role_id: roleId, conversation_id: conversationId, day, tokens });
}

/** The tokens every session of the role spent today. */
export async function roleTokensToday(ctx: Db, roleId: any, now: number): Promise<number> {
  const rows: any[] = await ctx.db.query("org_role_tokens").withIndex("by_role_day", (q: any) => q.eq("role_id", roleId).eq("day", utcDay(now))).collect();
  return rows.reduce((n, r) => n + (r.tokens ?? 0), 0);
}

// Today's hands live beside the role too, one org_role_hands row per hand
// (lib/roleStart.recordHandStart). A burst of spawns under one role used to rewrite
// `counters.hands` on the role row each time, and every spawn reads that row,
// so they lost write races to each other (2026-11-30: 67 of 2,321 spawns in
// 6h). `counters.hands` is no longer written; what it held for today still
// counts, so the day a deploy lands keeps its earlier hands.

/** Records one hand the role started today. */
export async function addRoleHand(ctx: Db, roleId: any, conversationId: any, now: number): Promise<void> {
  await ctx.db.insert("org_role_hands", { role_id: roleId, conversation_id: conversationId, day: utcDay(now) });
}

/** The hands the role started today. Reads a range every concurrent spawn
 *  inserts into, so a write path calls it only for a role with a hand cap. */
export async function roleHandsToday(ctx: Db, role: { _id: any; counters?: RoleCounters | null }, now: number): Promise<number> {
  const rows: any[] = await ctx.db.query("org_role_hands").withIndex("by_role_day", (q: any) => q.eq("role_id", role._id).eq("day", utcDay(now))).collect();
  return countersFor(role, now).hands + rows.length;
}

/** The role with today's hands on `counters`, for the synchronous cap checks
 *  (orgLine.roleMayStartHands). A role with no hand cap is returned as it is:
 *  its checks never compare hands, and the read would race every spawn. */
export async function withHandsToday<R extends { _id: any; caps?: RoleCaps | null; counters?: RoleCounters | null }>(ctx: Db, role: R, now: number): Promise<R> {
  if (capsFor(role).hands_per_day == null) return role;
  return { ...role, counters: { ...countersFor(role, now), hands: await roleHandsToday(ctx, role, now) } };
}

/** Today's counters with tokens and hands read from their own rows: for a surface that shows them. */
export async function countersNow(ctx: Db, role: { _id: any; counters?: RoleCounters | null }, now: number): Promise<RoleCounters> {
  return { ...countersFor(role, now), hands: await roleHandsToday(ctx, role, now), tokens: await roleTokensToday(ctx, role._id, now) };
}

// The role's stored caps. A role starts with none and an absent daily limit
// is no limit (orgCapacity.atCap); only what a person set holds.
export type RoleCaps = RoleDailyCaps & { cards?: number; line_on?: boolean };
export function capsFor(role: { caps?: RoleCaps | null }): RoleCaps {
  return { ...(role.caps ?? {}) };
}

/** caps.cards (LE6), the default when the role has none. */
export function cardsCapOf(role: { caps?: { cards?: number } | null }): number {
  return role.caps?.cards ?? DEFAULT_LINE_CARDS_CAP;
}

export function trustOf(role: { trust?: string | null; handle?: string }): "understand" | "decide" | "direct" {
  return (role.trust as any) ?? defaultTrustFor(role);
}

// The switch (org-staffing.md S23.1): does the role start work on its own? The
// stored stage maps through the shared helper, so this file, the gates and
// every surface read one answer.
export function roleStartsOnItsOwn(role: { trust?: string | null }): boolean {
  return autonomyOn(trustOf(role));
}