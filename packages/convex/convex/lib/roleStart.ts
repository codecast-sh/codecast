// The one gate for a session a role starts: whose start it is, whether the role may make it now, and its count.
import type { Id } from "../_generated/dataModel";
import { atCap } from "@codecast/shared/contracts/orgCapacity";
import { actsForRole } from "@codecast/shared/contracts/sessionOwners";
import { ownersModelOn } from "../sessionOwners";
import { roleOfConversation } from "./actor";
import { addRoleHand, capsFor, roleHandsToday, roleStartsOnItsOwn, roleTokensToday } from "./orgCaps";

// ── Hands under a role (org-roles-standing.md T4) ────────────────────────────
//
// The spawner's row says who is starting the session. A standing session or a
// hand acts for its role: the role must be active, starting work on its own
// (org-staffing.md S23.1), and under its daily hand limit. The new session is filed under the role (it
// reports to it and shows under it on the org page) and the cap counter
// advances. A person spawning from a plain terminal is unaffected.
// One decision for every start made for a session: its own spawn, and the
// readers the card sweep starts for it (cardRescue.ts).
export type RoleStart = { role: any; roleStarted: boolean };

/** The role a start by `spawner` counts for, and whether the role itself starts it. Null: no role's limits apply. */
export async function roleOfStart(ctx: { db: any }, spawner: any | null): Promise<RoleStart | null> {
  if (!spawner) return null;
  const roleStarted = actsForRole(spawner);
  if (!roleStarted && await ownersModelOn(ctx, spawner)) return null;
  const role = await roleOfConversation(ctx, spawner);
  return role ? { role, roleStarted } : null;
}

/** roleOfStart, refusing (by throwing) `count` starts the role may not make now. */
export async function gateStart(ctx: { db: any }, spawner: any | null, count = 1): Promise<RoleStart | null> {
  const start = await roleOfStart(ctx, spawner);
  if (start) await gateRoleCaps(ctx, start.role, { count });
  return start;
}

/** Counts a gated start and files the new session under its role; nobody watches it. */
export async function recordStart(ctx: { db: any }, start: RoleStart, conversationId: Id<"conversations">): Promise<void> {
  await recordHandStart(ctx, start.role, conversationId, start.roleStarted);
  await ctx.db.patch(conversationId, { unattended: true });
}

/** Why a role may not start `count` more sessions now, or null. `limit`: its day is used up, so the start is free again
 *  after midnight UTC; otherwise a person has to change something, a daily limit that `count` never fits included.
 *  `planned` are sessions the caller already starts for it, and `reads` keeps today's use, for a caller that asks about
 *  many starts at once. */
export async function startRefusal(
  ctx: { db: any },
  role: any,
  opts: { review?: boolean; count?: number; planned?: number; reads?: Map<string, Promise<number>> } = {},
): Promise<{ limit: boolean; message: string } | null> {
  const no = (message: string, limit = false) => ({ limit, message: `${role.name} (@${role.handle}) ${message}` });
  if (role.status === "paused") return no("is paused: no new hands until a person resumes it");
  if (role.status === "retired") return no("is retired");
  // Off, the role recommends and a person starts the work; it never asks a
  // person to change its own settings (S23.1), so the message names no verb.
  // A review hand is not the role's start, so the switch does not gate it.
  if (!opts.review && !roleStartsOnItsOwn(role)) return no("does not start work on its own; say in one line that this needs starting and recommend it");
  const now = Date.now();
  const caps = capsFor(role);
  const count = opts.count ?? 1;
  // A used-up day is worth waiting for only when a fresh one has room: no limit, whichever is judged first, rules the start out for good.
  const resets = count <= (caps.hands_per_day ?? Infinity) && (caps.tokens_per_day ?? Infinity) > 0;
  const used = (what: "hands" | "tokens", read: () => Promise<number>) => {
    const key = `${what}:${role._id}`;
    const known = opts.reads?.get(key) ?? read();
    opts.reads?.set(key, known);
    return known;
  };
  if (caps.hands_per_day != null && atCap(await used("hands", () => roleHandsToday(ctx, role, now)) + (opts.planned ?? 0) + count - 1, caps.hands_per_day)) {
    return no(`reached today's limit of ${caps.hands_per_day} hands; write one line in the brief, pin that you are waiting for tomorrow, and wait`, resets);
  }
  // Tokens are read only for a role with a token limit: their rows change with
  // every transcript sync, and a spawn that reads them races every station.
  if (caps.tokens_per_day != null && atCap(await used("tokens", () => roleTokensToday(ctx, role._id, now)), caps.tokens_per_day)) {
    return no("reached today's limit; write one line in the brief, pin that you are waiting for tomorrow, and wait", resets);
  }
  return null;
}

export async function gateRoleCaps(ctx: { db: any }, role: any, opts: { review?: boolean; count?: number } = {}): Promise<void> {
  const refusal = await startRefusal(ctx, role, opts);
  if (refusal) throw new Error(refusal.message);
}

// One row per hand, never a write to the role: concurrent spawns under one
// role all read the role row (lib/orgCaps addRoleHand).
export async function countHand(ctx: { db: any }, role: any, conversationId: Id<"conversations">): Promise<void> {
  await addRoleHand(ctx, role._id, conversationId, Date.now());
}

// `roleStarted`: the role itself started it (a hand whose spawner acts for
// the role, or a line run), not a person's session filed under it.
export async function recordHandStart(ctx: { db: any }, role: any, conversationId: Id<"conversations">, roleStarted: boolean): Promise<void> {
  await countHand(ctx, role, conversationId);
  await ctx.db.patch(conversationId, { org_role_id: role._id, org_role_hold: "filed", ...(roleStarted ? { role_started: true } : {}) });
}
