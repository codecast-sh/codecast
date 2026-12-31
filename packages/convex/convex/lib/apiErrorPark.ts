// What a fresh API error parks: the throttled continue and the auto switch
// check, scheduled. A leaf, so the message and conversation writers do not
// load accountSwitch.ts.
import type { Id } from "../_generated/dataModel";
import { PACED_CONTINUE_KINDS, listOnlineDevices, THROTTLE_CONTINUE_DELAY_MS } from "../ccAccountsShared";
import { CONTEXT_RECOVERY_DELAY_MS } from "@codecast/shared/contracts";
import { internal } from "../_generated/api";

// Same debounce idea as the auto-switch check: a fleet parks over ~a minute,
// and one notification covering the burst beats one per session.
export const BLOCKED_NOTIFY_DEBOUNCE_MS = 60 * 1000;

/** The single hook the message paths call when a conversation freshly parks on
 * a blocked-kind banner (auth/limit/throttle/connection/fatal — never
 * self-retrying "error"). Fans out to every reaction: the auto-switch check
 * (limit and auth parks — the check itself gates auth on the opt-in flag),
 * the paced plain continue (throttle and connection parks — the account is
 * not spent, the turn just needs retrying), and the debounced incident
 * notification (all blocked kinds). All are idempotent and self-gating, so
 * over-scheduling is harmless. "fatal" (a terminal 4xx) gets no automatic
 * retry: the same request would fail the same way, and each retry would
 * re-park the session into a fresh banner forever. */
export async function onFreshApiErrorPark(
  ctx: { db?: any; scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
  kind: string,
  conversationId?: Id<"conversations">,
): Promise<void> {
  if (kind === "limit" || kind === "auth") await scheduleAutoSwitchCheck(ctx, userId);
  if (kind === "limit" && conversationId) await graceFreshStop(ctx, userId, conversationId, Date.now());
  if (PACED_CONTINUE_KINDS.has(kind)) await scheduleThrottleContinue(ctx, userId);
  // A full context heals by restarting the session fresh (handoff.ts); the
  // recovery re-checks the park when it fires, so a /compact typed first wins.
  if (kind === "context" && conversationId) {
    await ctx.scheduler.runAfter(CONTEXT_RECOVERY_DELAY_MS, internal.handoff.recoverContext, { conversation_id: conversationId });
  }
  await ctx.scheduler.runAfter(BLOCKED_NOTIFY_DEBOUNCE_MS, internal.accountSwitch.blockedNotifyCheck, {
    user_id: userId,
  });
}

// Debounce between a limit banner landing and the check: lets a fleet-wide
// park burst coalesce into one decision instead of one per session.
export const AUTO_SWITCH_DEBOUNCE_MS = 45 * 1000;

/** Schedule an auto-switch check for this user. Called from the message paths
 * that stamp a limit-kind banner — the event that makes a check worth running.
 * The check is idempotent and self-gating (no-ops without the device flag), so
 * over-scheduling is harmless. */
export async function scheduleAutoSwitchCheck(
  ctx: { scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
): Promise<void> {
  await ctx.scheduler.runAfter(AUTO_SWITCH_DEBOUNCE_MS, internal.accountSwitch.autoSwitchCheck, {
    user_id: userId,
    due_at: Date.now() + AUTO_SWITCH_DEBOUNCE_MS,
  });
}

// Burst-throttle recovery. A throttle park (kind "throttle": the provider's
// per-minute cap rejected a request, usually because many sessions resumed at
// once) is healed by a plain continue after a short wait, never by an account
// switch — every account trips the same cap under the same burst. The check
// runs THROTTLE_CONTINUE_DELAY_MS after the newest park, continues a few of
// the due sessions, and books itself again while more are due or waiting, so
// the retry itself is paced instead of being the burst all over again. One
// booking per user at a time (throttle_check_at on the primary's switch state);
// with no primary online the booking is unconditional — nothing to stamp, and
// a duplicate tick costs one extra query.
export async function scheduleThrottleContinue(
  ctx: { db?: any; scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
): Promise<void> {
  const now = Date.now();
  const primary = ctx.db ? (await listOnlineDevices(ctx as { db: any }, userId, now)).primary : undefined;
  const state = primary?.cc_auto_switch_state ?? {};
  if (primary && state.throttle_check_at && state.throttle_check_at > now) return;
  const at = now + THROTTLE_CONTINUE_DELAY_MS;
  await ctx.scheduler.runAfter(THROTTLE_CONTINUE_DELAY_MS, internal.accountSwitch.throttleContinueCheck, {
    user_id: userId,
  });
  if (primary) await ctx.db.patch(primary._id, { cc_auto_switch_state: { ...state, throttle_check_at: at } });
}

/** A stop that just landed, until the first pass has looked at it. */
export const FRESH_STOP_GRACE_MS = 3 * 60 * 1000;

/** A limit stop that just landed, for a person who has recovery on: the first
 *  pass runs within the minute, and until then nothing is asked of them. */
export async function graceFreshStop(ctx: { db?: any }, userId: Id<"users">, conversationId: Id<"conversations">, now: number): Promise<void> {
  const mode = (await ctx.db?.get(userId))?.cc_recovery_mode;
  if (mode && mode !== "off") await ctx.db.patch(conversationId, { recovery_until: now + FRESH_STOP_GRACE_MS });
}
