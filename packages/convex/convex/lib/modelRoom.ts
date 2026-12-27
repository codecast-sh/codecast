// Proven room on one model's week: the pure reading behind model-room pins
// (lib/modelLimitPins.ts) and the resume rule that keeps them
// (ccAccountsShared.resumePinFor), and when a pin no longer holds because its
// machine has no login for it. A leaf: shared contracts only.

import { isUsageExhausted, isWindowRolled, livePercent, labeledUsageWindows, type CcUsage } from "@codecast/shared/contracts";

/** Whether any model could make the existing usage check refuse this account.
 * If even counting EVERY model window leaves room, the fleet's models cannot
 * change the answer. Avoid reading hot transcript rows just to approve such
 * a target: a Dec 21 switch failed during unrelated transcript writes.
 * Potentially spent targets still need the usual majority-model check. */
export function usageMayBlockAnyModel(usage: CcUsage | undefined | null, now: number): boolean {
  const models = usage ? labeledUsageWindows(usage).map((w) => w.name) : [];
  return isUsageExhausted(usage, now, models);
}

/** What a model-room pin records on the conversation (`cc_account_model_pin`). */
export type ModelPin = { family: string; profile: string; at: number; tried?: Array<{ profile: string; at: number }> };

/** The worst live percent across an account's session, all-model week and
 *  `family`'s own week, or null when that is not proven: no meter for the
 *  family at all (most accounts never report a Fable week), or a window that
 *  rolled after the snapshot was taken (unmeasured, maybe already spent). */
export function modelRoomPercent(usage: CcUsage | undefined | null, family: string, now: number): number | null {
  if (!usage) return null;
  const scoped = [usage.weekly_scoped, ...(usage.scoped ?? [])].filter(
    (w): w is NonNullable<typeof w> => !!w?.label && w.label.toLowerCase().includes(family),
  );
  if (scoped.length === 0) return null;
  const windows = [usage.session, usage.weekly, ...scoped].filter((w): w is NonNullable<typeof w> => !!w);
  if (windows.some((w) => isWindowRolled(w, now) && usage.fetched_at <= (w.resets_at ?? 0))) return null;
  return Math.max(...windows.map((w) => livePercent(w, now)));
}

/** Proven room for a session on `family`: every window it runs under is
 *  measured and below its cap, and nothing else blocks the account. */
export function hasModelRoom(usage: CcUsage | undefined | null, family: string, now: number): boolean {
  const percent = modelRoomPercent(usage, family, now);
  return percent !== null && percent < 100 && !isUsageExhausted(usage, now, [family]);
}

/** Whether a pin names an account its machine has no login for and is not running on (`runsOn`: fleetAccount's profile):
 *  a pooled copy, which runs only on the machine's fleet store, or a name missing from the reported `profiles` (a copy
 *  that was taken back, or one on the machine the session came from). The resume lands on whatever the store carries, or
 *  on the machine's own login when it carries nothing, so the resume is judged as an unpinned session's and the row names
 *  no account the session is not on. */
export function pinHasNoLogin(
  pin: string | null | undefined,
  profiles: ReadonlyArray<{ name: string; pool_share_id?: string }> | null | undefined,
  runsOn: string | undefined,
): boolean {
  if (!pin || pin === runsOn || !profiles) return false;
  const profile = profiles.find((p) => p.name === pin);
  return !profile || !!profile.pool_share_id;
}
