import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { withSafetyBlock } from "@codecast/shared/contracts";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import {
  actedBlockedConversations, skippedBlockedWorkers, autoRecoveryEnabled,
  blockedAt, BLOCKED_FLAG_CLEAR, BLOCKED_WINDOW_MS, isBlockedConversation, isCurrentBlock,
  pickLimitProbe, THROTTLE_CONTINUE_SPACING_MS, wakeRank,
} from "../ccAccountsShared";
import { withoutKeptNote } from "./blockedWorkers";
import { isLiveStation, onClaudeAccount, parentsOf } from "./liveStations";
import { keepsToBrief, keptLabels, keptStopped, recordsMachines, type RecoveryAsk } from "./recordsHold";
import type { RecoveryDelivery } from "./recoveryPass";
import { insertSwitchCommands } from "./switchCommands";

/** The ids of the conversations among `convs` whose trigger resumed the run on the banner it took: the trigger is running
 *  now, it is this conversation's, and the block stood when the trigger claimed. Such a run is the trigger's until it is
 *  alive, and a second driver would work the same session twice. A block that came later is the resumed run's own second
 *  limit, which recovery handles as any other. A trigger that is parked, waiting or stopped holds nothing: recovery acts
 *  as it would on main, and the trigger looks at the run again when it is due (lib/roleRouteUp.ts parkedRunLook). */
export async function heldByTrigger(ctx: { db: any }, convs: Doc<"conversations">[]): Promise<Set<string>> {
  const held = new Set<string>();
  for (const conv of convs) {
    if (!conv.agent_task_id) continue;
    const task: Doc<"agent_tasks"> | null = await ctx.db.get(conv.agent_task_id);
    if (task?.status !== "running") continue;
    // Before the first turn the parked id is still there. After the first beat only parked_run_at says that this firing resumed it: it goes with the firing.
    const mine = task.parked_run_session_uuid === conv.session_id || (task.parked_run_at !== undefined && String(task.last_run_conversation_id) === String(conv._id));
    if (mine && blockedAt(conv) <= (task.firing_claimed_at ?? Infinity)) held.add(String(conv._id));
  }
  return held;
}

// A revive targets the CURRENT incident, not history: pending_api_error flags
// linger on sessions that died mid-banner weeks ago (first live run selected 51
// conversations, 50 of them stale). The window is BLOCKED_WINDOW_MS, judged on
// when the block landed (isCurrentBlock). Automatic passes stay at MAX_REVIVE
// so a loop cannot stampede resumes. A person's own continue (the banner, the
// CLI) passes no cap: they asked for the whole incident, and the daemon paces
// the resumes so the provider's per-minute cap still holds.
export const MAX_REVIVE = 30;

// A Codex profile session runs on its own profile's login, not the machine's, and
// its limits are not metered per profile yet. Its park says nothing about the
// machine's login, so no reset credit is spent and no continue is tried on its account.
export const onCodexLogin = (c: Doc<"conversations">): boolean => !c.codex_profile;
/** A stop of the machine's Codex account: its limit, or a login that changed under a running session. The daemon
 *  reopens Codex on the login now on disk, so both are over once the account answers again. */
export const isCodexStop = (c: Doc<"conversations">): boolean => c.agent_type === "codex" && onCodexLogin(c) &&
  (c.pending_api_error_kind === "limit" || c.pending_api_error_kind === "auth");
export const isSignedOut = (c: Doc<"conversations">): boolean => c.pending_api_error_kind === "auth";
/** How long the first reading of a login may take after a session was signed out. */
const CODEX_LOGIN_READ_MS = 30 * 60 * 1000;
/** Whether a signed-out Codex session waits for codecast: its machine's account has been read since, or may still be. */
export function codexLoginServes(c: Doc<"conversations">, device: Pick<Doc<"devices">, "codex_accounts">, now: number): boolean {
  if (!isSignedOut(c)) return true;
  const login = device.codex_accounts;
  const read = login?.profiles.find((p) => p.email && p.email === login.active_email)?.usage?.fetched_at ?? 0;
  return now - blockedAt(c) < CODEX_LOGIN_READ_MS || read > blockedAt(c);
}
export const raisesAccountNotice = (c: Doc<"conversations">): boolean =>
  onClaudeAccount(c) || (c.pending_api_error_kind !== "limit" && c.pending_api_error_kind !== "auth");

// Blocked conversations split by standing: subagents (workers spawned by/for
// another session) are excluded from the default revive — their parent has
// usually moved on, so resuming them spends the fresh account on work nobody
// is waiting for. `includeSubagents` opts them back in; the cap applies to the
// combined acted set, top-level first. `skipped` is the workers the opt-out
// leaves behind — the revive dismisses them (see dismissSkippedWorkers), so
// declining to continue a worker is the same decision as dismissing it.
export async function listBlockedConversations(
  ctx: { db: any },
  userId: Id<"users">,
  includeSubagents: boolean,
  includeSafety = false,
  // null: the person named this revive (requestAccountSwitch, continueAllBlocked).
  // The default bounds every automatic caller.
  cap: number | null = MAX_REVIVE,
  ask: RecoveryAsk = {},
  // A trigger's run is held to its pinned account (cc_pin_fixed) and no fleet-wide decision moves it, so it is left out
  // of the set and the counts and listed in `onPins` alone: its limit is still a fact about the account. A caller that
  // names runs asks to keep them in.
  withPinned = false,
): Promise<{
  blocked: Doc<"conversations">[];
  // The same rows before the cap, for a caller that caps per machine.
  uncapped: Doc<"conversations">[];
  skipped: Doc<"conversations">[];
  // Left out of all the others: their machine is kept for its records.
  kept: Doc<"conversations">[];
  keptOn: string[];
  // Left out of all the others: held to their brief (lib/recordsHold.ts keepsToBrief). Their stop still tells about the account.
  oneBrief: Doc<"conversations">[];
  // Left out of all the others: a trigger's runs, each on the account its trigger pins.
  onPins: Doc<"conversations">[];
  topLevelCount: number;
  subagentCount: number;
  totalBlocked: number;
}> {
  const now = Date.now();
  // Only the flagged rows: a read of every recently updated conversation took
  // the busy sessions along, and their writes failed the commit of every
  // scheduled check that called this. updated_at is never older than the
  // block, so the range is a superset; isCurrentBlock then drops old parks
  // whose row was touched since.
  const recent = await ctx.db
    .query("conversations")
    .withIndex("by_user_pending_api_error", (q: any) =>
      q.eq("user_id", userId).eq("pending_api_error", true).gt("updated_at", now - BLOCKED_WINDOW_MS))
    .order("desc")
    .take(1000);
  const flagged: Doc<"conversations">[] = recent.map(withSafetyBlock).filter((c: Doc<"conversations">) => isBlockedConversation(c) && isCurrentBlock(c, now));
  // A run its trigger resumed is the trigger's, whoever asks: a second driver would work the same session twice.
  const heldRuns = await heldByTrigger(ctx, flagged);
  const current = heldRuns.size ? flagged.filter((c) => !heldRuns.has(String(c._id))) : flagged;
  // The incident notice (includeSafety) starts nothing, so it still tells the person about these.
  const records = includeSafety ? new Map() : await recordsMachines(ctx, userId);
  const kept = current.filter((c) => keptStopped(records, c, ask));
  const oneBrief = includeSafety ? [] : current.filter((c) => !kept.includes(c) && keepsToBrief(c, ask));
  // The machine's rule and the brief come first: a pinned run there counts under them, never as left on its pin.
  const parked = kept.length || oneBrief.length ? current.filter((c) => !kept.includes(c) && !oneBrief.includes(c)) : current;
  const onPins = withPinned ? [] : parked.filter((c) => c.cc_pin_fixed === true);
  const all = onPins.length ? parked.filter((c) => c.cc_pin_fixed !== true) : parked;
  const topLevel = all.filter((c: Doc<"conversations">) => !runsInParentProcess(c));
  const subagents = all.filter(runsInParentProcess);
  // A pass acts on so many at a time, and a machine wakes them in the order it gets them: those a person waits for lead.
  const acted = [...(includeSafety
    ? includeSubagents ? [...topLevel, ...subagents] : topLevel
    : actedBlockedConversations(all, includeSubagents))].sort((a, b) => wakeRank(a) - wakeRank(b));
  const selected = cap === null ? acted : acted.slice(0, cap);
  return {
    blocked: selected,
    uncapped: acted,
    skipped: skippedBlockedWorkers(all, includeSubagents),
    kept,
    keptOn: keptLabels(records, kept),
    oneBrief,
    onPins,
    topLevelCount: topLevel.length,
    subagentCount: subagents.length,
    totalBlocked: all.length,
  };
}


// A revive that leaves the workers out dismisses them in the same gesture:
// the user chose not to continue them, and nothing else ever will, so
// carrying them as "blocked" only keeps the incident count (and the header
// pill) inflated with rows nobody will act on. The web banner paints the
// same clear on the click and says so on the button; the CLI prints it.

// An automatic pass makes the same decision the revive button makes: the
// workers it leaves out are dismissed. Without this, the loop revived the
// top-level sessions of an incident and walked away from the workers parked
// beside them — nothing else ever acts on a worker (a continue cannot reach an
// in-process agent), so they sat in the fleet banner as "23 subagent workers
// skipped" until a human clicked the button the loop exists to make
// unnecessary (2026-09-13). Only with a recovery switched on: with both off
// the human runs the incident by hand and keeps the opt-in checkbox.
export async function dismissSkippedWorkersAutomatically(
  ctx: { db: any },
  primary: Doc<"devices"> | undefined,
  skipped: Doc<"conversations">[],
): Promise<number> {
  if (!autoRecoveryEnabled(primary)) return 0;
  return dismissSkippedWorkers(ctx, skipped);
}

// The workers a revive that leaves them out dismisses: all but the live stations.
export async function dismissibleWorkers(ctx: { db: any }, skipped: Doc<"conversations">[]): Promise<Doc<"conversations">[]> {
  const parents = await parentsOf(ctx, skipped);
  return skipped.filter((c) => !isLiveStation(c, parents));
}

export async function dismissSkippedWorkers(ctx: { db: any }, skipped: Doc<"conversations">[]): Promise<number> {
  const leaving = await dismissibleWorkers(ctx, skipped);
  for (const conv of leaving) await ctx.db.patch(conv._id, { ...BLOCKED_FLAG_CLEAR, ...withoutKeptNote(conv) });
  return leaving.length;
}

// The client id of the loop's continue for a limit-parked row: bucketed so a
// repeated pass inside the minute cannot queue a second row, and shared by
// the probe and the batches it releases (limit_probe.bucket).
export function limitContinueClientIds(blocked: Array<{ _id: string }>, bucket: number): Record<string, string> {
  return Object.fromEntries(blocked.map((conv) => [conv._id, `auto-switch-continue-${conv._id}-${bucket}`]));
}

// The account loop's "continue" for limit-parked rows. One row goes out as it
// always did. Two or more go out in stages behind a probe (pickLimitProbe):
// the probe now, the rest from throttleContinueCheck once the probe has
// shown the account really has room, at the throttle pace. A cloud host's
// own pass (`deviceId`) does the same on the host's row. Returns the probe
// to store on the switch state (null when nothing was staged) and the
// booked tick, for the caller's state write.
export async function continueLimitParks(
  ctx: { db: any; scheduler: { runAt: (at: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
  input: { blocked: Doc<"conversations">[]; online: Doc<"devices">[]; primary: Doc<"devices">; now: number; deviceId?: string },
): Promise<RecoveryDelivery & { restarted: number; probe: ReturnType<typeof pickLimitProbe>; throttle_check_at?: number }> {
  const { blocked, online, primary, now } = input;
  const picked = blocked.length > 1 ? pickLimitProbe(blocked, now) : null;
  const probe = picked && { ...picked, staged: blocked.map((c) => c._id) };
  const bucket = probe?.bucket ?? Math.floor(now / 60_000);
  const sending = probe ? blocked.filter((c) => c._id === probe.conversation_id) : blocked;
  const res = await insertSwitchCommands(ctx, userId, {
    origin: "automatic: limit check",
    profile: undefined,
    blocked: sending,
    online,
    primary,
    continueBlocked: true,
    now,
    loopContinueIds: limitContinueClientIds(sending, bucket),
  });
  if (!probe) return { ...res, probe: null };
  const at = now + THROTTLE_CONTINUE_SPACING_MS;
  await ctx.scheduler.runAt(at, internal.accountSwitch.throttleContinueCheck, { user_id: userId, ...(input.deviceId ? { device_id: input.deviceId } : {}) });
  return { ...res, probe, throttle_check_at: at };
}
