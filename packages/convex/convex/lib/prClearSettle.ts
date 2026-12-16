// The cheap half of clearing a session when it settles after its pull request ended (prSessionClear.ts).
//
// The writers of a settle (a done verdict from the settle check, a done pin) call scheduleClearOnSettle. It is a
// leaf on purpose: conversations.ts and idleSummary.ts import it, and the module that judges imports conversations.
// Most settles end at the first read (a session with no committed pull request); a job is asked for only when a
// pull request the session committed to has ended inside the window, nobody's stamp says it was judged, and one of
// its owners has the setting on.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { listSessionOwnerIds, listSessionTeamOwnerIds } from "../sessionOwners";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "../inboxFilters";
import { parseClearOnPrMode } from "@codecast/shared/contracts/prClearSetting";

/**
 * How long after a pull request ended a session's settle, or its own end run, may still close it. A session its person
 * came back to days later and finished for other work is not closed because an old pull request of it merged.
 */
export const SETTLE_WINDOW_MS = 3 * 86_400_000;
/** Links of one session the judge reads to find its committed ones; it holds a session with more. */
export const SETTLE_LINKS_READ = 50;
/** Unstamped committed links a settle looks at, newest first, before asking for a job: a long-lived session's old ones are not its business. */
export const DUE_LINKS_READ = 5;
/** People of a team read to find one who has the setting on (the judge reads the same first fifty). */
const TEAM_PEOPLE_READ = 50;
/**
 * GitHub reports a pull request's end to the second, and the person's switch is stamped to the millisecond: an end
 * this much before the switch is still the same moment, not an older merge.
 */
export const CLOCK_SKEW_MS = 5_000;

/** A pull request's end: when it merged, else when it closed. */
export const prEndOf = (pr: { state: string; merged_at?: number | null; closed_at?: number | null }): number =>
  (pr.state === "merged" ? (pr.merged_at ?? pr.closed_at) : pr.closed_at) ?? 0;

/**
 * What a link is stamped with when none of its session's owners had the setting on (the prefilter, which reads no pull
 * request row to know the end). It matches no end, so an end that comes later is judged, and a person who opts in after
 * it has the setting dated later than anything it stood for.
 */
export const NO_ONE_OPTED = -1;

/** Opted-in people read at once. With more, the set is not gone by and the session's own owners are checked instead. */
export const OPTED_READ = 25;
export type Opted = { ids: string[]; overflow: boolean };

/** The people who have the setting on, from its index: a few rows, however big the deployment's teams are. */
export async function readOpted(ctx: { db: any }): Promise<Opted> {
  const rows = await ctx.db.query("users").withIndex("by_clear_sessions_on_pr", (q: any) => q.gte("clear_sessions_on_pr", "merged")).take(OPTED_READ + 1);
  // An agent account owns nothing a person owns (sessionOwners), whatever its setting.
  return { ids: rows.slice(0, OPTED_READ).filter((r: any) => !r.is_bot).map((r: any) => String(r._id)), overflow: rows.length > OPTED_READ };
}

/**
 * The opted-in people who own the session: each is tested against it (its runner, its person owners, a membership of a
 * team that owns it by one point read), so a team of sixty with nobody opted costs a handful of reads and its members are
 * never listed. Null when the opted set overflowed: it proves nothing, and the caller checks the session's owners instead.
 */
export async function optedOwnersOf(ctx: { db: any }, conv: any, opted: Opted): Promise<Id<"users">[] | null> {
  if (opted.overflow) return null;
  if (opted.ids.length === 0) return [];
  const want = new Set(opted.ids);
  const hit = new Set<string>();
  const people = [conv.owner_user_id, ...(await listSessionOwnerIds(ctx, conv._id))].filter(Boolean);
  const teams = await listSessionTeamOwnerIds(ctx, conv._id);
  // The one who runs a session is its owner only when nothing else owns it (the owners a judgment reads, ownersOf).
  if (people.length === 0 && teams.length === 0) people.push(conv.user_id);
  for (const id of people) if (want.has(String(id))) hit.add(String(id));
  for (const teamId of teams) {
    for (const id of opted.ids) {
      if (hit.has(id)) continue;
      if (await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", id).eq("team_id", teamId)).first()) hit.add(id);
    }
  }
  return [...hit] as Id<"users">[];
}

/** Whether a person has the setting on, whatever the kind of end. */
const wants = async (ctx: { db: any }, id: Id<"users"> | undefined | null): Promise<boolean> =>
  !!id && !!parseClearOnPrMode((await ctx.db.get(id))?.clear_sessions_on_pr);

/** Whether any of the session's owners (its people, then the people of its teams, to a bound) has the setting on. */
async function ownerWants(ctx: { db: any }, conv: any): Promise<boolean> {
  const people = new Set<string>([String(conv.user_id), ...(conv.owner_user_id ? [String(conv.owner_user_id)] : []), ...(await listSessionOwnerIds(ctx, conv._id)).map(String)]);
  for (const id of people) if (await wants(ctx, id as Id<"users">)) return true;
  for (const teamId of await listSessionTeamOwnerIds(ctx, conv._id)) {
    const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).take(TEAM_PEOPLE_READ);
    for (const m of members) if (await wants(ctx, m.user_id)) return true;
  }
  return false;
}

/**
 * Ask for the session's ended pull requests to be judged again, if there is anything to judge and anyone to judge for.
 * Cheapest check first, and no pull request row (the heavy one) is read until an owner is known to want it:
 * the setting's index (the opted people), then the session's newest few unstamped committed links, then its owners, and
 * only then the state of those few pull requests. `pinned`: only a session whose pin says done (a status change has
 * no verdict to go by). `delayMs`: when the job runs (a status change waits out the idle grace).
 */
export async function scheduleClearOnSettle(ctx: { db: any; scheduler?: any }, conversationId: Id<"conversations">, opts: { delayMs?: number; pinned?: boolean } = {}): Promise<void> {
  if (!ctx.scheduler) return;
  // The setting's index, read once for the deployment and again for the session's owners: nobody on is the cheap exit.
  const opted = await readOpted(ctx);
  if (opted.ids.length === 0 && !opted.overflow) return;
  const conv = await ctx.db.get(conversationId);
  if (!conv || (opts.pinned && conv.thread_state_status !== "done")) return;
  const links = await ctx.db.query("pull_request_sessions")
    .withIndex("by_conversation_tier_cleared", (q: any) => q.eq("conversation_id", conversationId).eq("tier", "committed").eq("cleared_for", undefined))
    .order("desc").take(DUE_LINKS_READ);
  if (links.length === 0) return;
  // The opted-in people first, then each against the session: a big team nobody in which opted costs a few reads.
  const owners = await optedOwnersOf(ctx, conv, opted);
  if (owners ? owners.length === 0 : !(await ownerWants(ctx, conv))) {
    // Nobody who owns it opted in, so these links are judged: no later settle reads its owners again. Whoever opts in
    // later has the setting dated after these ends (clear_sessions_on_pr_at), and an end still to come is judged anew.
    for (const link of links) await ctx.db.patch(link._id, { cleared_for: NO_ONE_OPTED });
    return;
  }
  const now = Date.now();
  for (const link of links) {
    const pr = await ctx.db.get(link.pull_request_id);
    if (!pr || (pr.state !== "merged" && pr.state !== "closed")) continue;
    const end = prEndOf(pr);
    // An end too old to act on, or one nobody recorded (0), is stamped as just that, so the next settle does not read
    // this pull request again. The stamp is the end itself: a pull request that later gets another end is due again.
    if (end === 0 || now - end > SETTLE_WINDOW_MS) {
      await ctx.db.patch(link._id, { cleared_for: end });
      continue;
    }
    await ctx.scheduler.runAfter(opts.delayMs ?? 0, (internal as any).prSessionClear.clearForSettledSession, { conversation: conversationId });
    return;
  }
}

/** The daemon's status change to idle (managedSessions, beside the worker and waiter settles): a session done by its pin alone is judged again. */
export const scheduleClearOnIdle = (ctx: { db: any; scheduler?: any }, conversationId: Id<"conversations">, _statusTs?: number): Promise<void> =>
  scheduleClearOnSettle(ctx, conversationId, { delayMs: NEEDS_INPUT_IDLE_CHECK_DELAY_MS, pinned: true });
