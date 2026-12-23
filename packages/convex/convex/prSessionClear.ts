// Opt-in: a session leaves the inbox when its pull request ends.
//
// A person turns on "clear sessions when their pull request merges"
// (users.clear_sessions_on_pr, off when absent), with a second value that also
// covers a pull request closed unmerged. The close webhook (githubWebhooks
// processPRClosedEvent, and pull_requests scheduleClearOnPrEnd for every other
// writer that moves a pull request out of open) schedules clearForClosedPr, which closes the sessions
// that pushed to the pull request ("committed" links, never the "observed"
// ones that only sat on its branch) and belong to people who opted in.
//
// Whose session it is: its owners, the people in whose inbox it appears
// (session_owners and team owners, else the person who runs it), never the
// runner of a session assigned to someone else. A session on a row its owners
// share is closed on that row, so every one of them must have opted in. A team
// session is closed on each opted-in owner's own triage row.
//
// What it does is the same Close a person does by hand: dispatch's close shape
// (inbox_dismissed_at and inbox_closed_at written equal) and the same
// applyHideTransition. The agent's process stops (a kill_session command that
// keeps the worktree), the worktree stays, the session is neither retired nor
// marked completed, its schedules and queue are kept, and undo is the restore
// every close has. The server never retires on what it can read alone
// (retireOnLive.ts).
//
// A session committed to several pull requests is held while any of them is
// still open (a draft is open) and is judged when the last one ends, by that
// pull request's own run. It counts as merged if any of them merged: the person
// asked for the clear on a merge, and it only waited for the others. A held link
// is not stamped. Another pull request's merge counts only if it ended after the
// person switched the setting on (users.clear_sessions_on_pr_at, set by the one
// writer when it goes from off to on; an undated setting counts none), so a
// merge from before is never taken for the end the person asked to clear on.
// A link that is judged stamps the session's other ended links
// with it, so a redelivered close of the first does not close it again.
//
// Closed: a session the inbox reads as finished (its work state is done: a done
// pin, or a current settle verdict of done) with nothing asking its owners (no
// open question or permission prompt, no pending decision in their queues, no
// child's prompt) and no failed turn. A session nobody read as done keeps the
// inbox's needs-input default, so a missing, stale or contrary verdict, a wake
// nobody holds and an old dormant claim all leave it where it is.
//
// Left alone: a session still working or asking, or parked on a wake of its
// own (dormant, a snooze included); one a close would set aside because
// something of its own is in flight; one a person pinned, stashed or snoozed
// (on a team session, on their own triage row); one already closed, dismissed
// or stopped; a role's seat; a nested session, which its lead's close takes.
// A dim does not hold a session: it quiets a row where it sits.
//
// Webhook redelivery sends the same close twice, and a person may restore a
// session in between. Every link that is judged (closed, or refused for a reason
// that will not pass) is stamped (`cleared_for`) with the pull request's end
// (merged_at, else closed_at), so a second run for the same end changes nothing,
// and a session the person restored is never closed for that end again. A
// reopened pull request that ends again has a later end and is judged again. A
// link is not stamped while it is only waiting: another pull request is open, or
// the session is still going (working, asking, parked on a wake). A session none
// of whose owners has the setting on is judged once and stamped (the end's own run
// stamps the end, a settle stamps NO_ONE_OPTED), so nothing reads it again; nothing
// is written while nobody in the deployment has it on. A link that only waits and
// carries a stamp for another end (none recorded, or the end before a reopen) has
// that stamp lifted, so the settle that follows finds it again.
//
// A session still going when its pull request ends (the agent the merge woke
// works on for minutes) is judged again when it settles, not on a timer:
// performSetIdleSummary (a done verdict), performSetThreadState (a done pin) and
// the daemon's status change (a session done by its pin alone, with no verdict)
// ask clearForSettledSession through lib/prClearSettle. That leaf reads the
// cheapest facts first and no pull request row until an owner is known to want
// the clear: the setting's index (a few rows: the opted-in people, each tested
// against the session, so a big team nobody in which opted is never listed; past
// OPTED_READ people the session's own owners are checked instead), the session's
// newest unstamped committed links, then those few pull requests. A link to a
// pull request that ended out of the window, or with no recorded end, is stamped
// with that end there, so the next settle does not read it again. The job
// judges the session's latest ended, unstamped committed link with the same
// rules. Only a pull request that ended within SETTLE_WINDOW_MS counts, here and
// at the end itself (a late backfill, a reprocessed close): a session its person
// came back to days later is not closed for an old merge. A person who wrote to
// the session after the end is engaged with it: it is not closed, and the link is
// stamped. Two things stamp last_person_turn_at: a message a person typed
// (userSend.pinTurnKind, which a machine-delivered wake never is) and a person's
// answer to the agent's own AskUserQuestion (lib/askAnswer, which stamps nothing
// else, and only for a real answer: a deny the SDK backend writes for a delivered
// message, a scraped terminal dialog whose own deadline lapsed are no one's). A command the person invokes (a skill) stamps too, from its
// command line (userSend.isPersonCommand). The stamp is the message's own transcript time, the clock of the machine
// the agent runs on, not the server's, so it is compared with the end (GitHub's
// clock) within CLOCK_SKEW_MS. The rule leans toward clearing: a "merge it" prompt
// always comes before the merge, so a message after the end that the skew could
// hide is the rarer case. It cannot loop: judging writes no verdict and no pin,
// and what it closes or refuses for good it stamps. Known misses: a settle that
// never writes a verdict, a pin or a status, and a session stamped as nobody's
// (above) is not asked again for that end by an owner added after it, a member who
// joins its team after it, or an opt-in inside CLOCK_SKEW_MS after it. Each keeps
// the session open.
//
// Two limits keep one transaction small. It reads a page of links and goes on in
// a run of its own after the last link it read, so a pull request with many
// links is judged whole and no link is read twice. It stops at the hide budget
// dispatch uses and asks for the rest the same way (a scheduled mutation that
// throws is not retried, so a transaction past its limits would lose
// everything).

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { applyHideTransition } from "./cleanup";
import { hideBudgetLeft, spendHideBudget } from "./lib/hideBudget";
import { classifyNamedWorkState, loadPendingDecisionConvIds } from "./conversations";
import { noteWriteCause } from "./lifecycleEvents";
import { closeSetsAsideOnServer } from "./lib/closeAside";
import { listSessionOwnerIds, listSessionTeamOwnerIds } from "./sessionOwners";
import { isTeamOwnedConversation, recordViewerTriage, viewerTriageFor } from "./lib/viewerTriage";
import { CLOCK_SKEW_MS, optedOwnersOf, type Opted, prEndOf as endOf, readOpted, SETTLE_LINKS_READ, SETTLE_WINDOW_MS } from "./lib/prClearSettle";
import { clearsOnPrEnd, parseClearOnPrMode, type ClearOnPrMode } from "@codecast/shared/contracts/prClearSetting";
import { isClosedRow } from "@codecast/shared/contracts";

/** Links one transaction reads; the rest of a pull request's links follow in runs of their own, after the last one read. */
const PAGE_LINKS = 200;
/** Owners of one session read; a team that owns a session is read to this many people. */
const OWNERS_MAX = 50;
/** Committed links of one session read for its other pull requests; a session with more is held, as one that may have an open one. */
const SESSION_LINKS_MAX = SETTLE_LINKS_READ;

/** The setting's one writer (the store's setClearSessionsOnPr rides it); null turns it off. */
export async function setClearSessionsOnPrFor(ctx: { db: any }, userId: Id<"users">, mode: ClearOnPrMode | null): Promise<void> {
  if (mode !== null && !parseClearOnPrMode(mode)) throw new Error("Unknown setting");
  const user = await ctx.db.get(userId);
  // An agent account owns no session a person owns, so its setting could only crowd the opted set the cheap exit reads.
  if (mode !== null && user?.is_bot) return;
  // Dated when it goes from off to on, kept while it stays on: it says which merges the person asked to clear on.
  const at = mode === null ? undefined : (user?.clear_sessions_on_pr && user.clear_sessions_on_pr_at) || Date.now();
  await ctx.db.patch(userId, { clear_sessions_on_pr: mode ?? undefined, clear_sessions_on_pr_at: at });
}

/** Why a session stays. `going`: only because it is still working or waiting, which a later look may find settled. */
export type Refusal = { why: string; going: boolean };

/** What the row's own facts say, read from the row alone: stopped, nested, a role's seat, a failed turn. */
export function rowRefusal(conv: Doc<"conversations">): Refusal | null {
  if (conv.inbox_killed_at) return { why: "it is already stopped", going: false };
  if (conv.is_subagent || conv.parent_conversation_id) return { why: "it is nested in another session", going: false };
  if (conv.standing_role_id) return { why: "it is a role's standing session", going: false };
  // A failed turn is the person's to read (the web counts it failed), whatever the pin says.
  if ((conv as any).session_error) return { why: "its last turn failed", going: false };
  return null;
}

/**
 * What the session's work state says. Finished is the inbox's own verdict: done, which takes a done pin or a current
 * settle verdict of done. A session nobody read as done keeps the inbox's needs-input default. Working is running, an
 * open question, a blocked pin, an error or a dead process wait on the person, and dormant waits on a wake the merge
 * itself may resolve (a ship run's CI, a trigger), so all of these are still going and are judged again when the session settles.
 * `asks`: per person in `queues`, whether something asks them (a blocking decision in their queue, a child's prompt):
 * done does not outrank a question, and it holds the close for that person only.
 */
export async function workRefusal(
  ctx: { db: any },
  conv: Doc<"conversations">,
  now: number,
  queues: ReadonlyArray<Pick<ReadonlySet<string>, "has">>,
): Promise<{ refusal: Refusal | null; asks: boolean[] }> {
  const { state, asks } = await classifyNamedWorkState(ctx, conv, now, queues);
  if (state !== "done") return { refusal: { why: `it is not finished (${state})`, going: state === "working" || state === "needs_input" || state === "dormant" }, asks };
  // The Close gesture's own question (dispatch): a close of a session with something in flight sets it aside
  // instead of stopping it. Here that is a session still going, so it is left alone.
  if (await closeSetsAsideOnServer(ctx, conv, now)) return { refusal: { why: "something of its own is in flight", going: true }, asks };
  return { refusal: null, asks };
}

/** What one person's choice about this session says: already out of their inbox, pinned, set aside or snoozed. */
function personRefusal(mine: { inbox_dismissed_at?: number | null; inbox_closed_at?: number | null; inbox_pinned_at?: number | null; inbox_stashed_at?: number | null; inbox_stash_hidden?: boolean | null; inbox_snoozed_until?: number | null }): Refusal | null {
  // Closed is the contract's own predicate: a close marker left behind by a restore is inert, so it does not count alone.
  if (mine.inbox_dismissed_at || isClosedRow(mine)) return { why: "it is already out of the inbox", going: false };
  if (mine.inbox_pinned_at) return { why: "a person pinned it", going: false };
  if (mine.inbox_stashed_at) return { why: "a person set it aside", going: false };
  // Their own reminder on it, due or not. Dim only quiets a row where it sits, so it does not hold one.
  if (mine.inbox_snoozed_until) return { why: "a person snoozed it", going: false };
  return null;
}

/**
 * The people whose inbox the session is in: its person and team owners, else the person who runs it. Read to a bound:
 * `capped` says there are more than OWNERS_MAX, so the list proves nothing about the rest. (The team's people are read
 * to the bound before anything else happens, never collected whole.)
 */
async function ownersOf(run: Run, conv: Doc<"conversations">): Promise<{ owners: Id<"users">[]; capped: boolean }> {
  const { ctx } = run;
  const person = await listSessionOwnerIds(ctx, conv._id);
  let capped = person.length > OWNERS_MAX;
  const owners = person.slice(0, OWNERS_MAX);
  const seen = new Set(owners.map(String));
  const add = (id: Id<"users">) => { if (!seen.has(String(id))) { seen.add(String(id)); owners.push(id); } };
  for (const teamId of await listSessionTeamOwnerIds(ctx, conv._id)) {
    const key = String(teamId);
    if (!run.teams.has(key)) {
      const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).take(OWNERS_MAX + 1);
      const people: Id<"users">[] = [];
      for (const m of members.slice(0, OWNERS_MAX)) if (!(await run.user(m.user_id))?.is_bot) people.push(m.user_id);
      run.teams.set(key, { people, capped: members.length > OWNERS_MAX });
    }
    const team = run.teams.get(key)!;
    if (team.capped) capped = true;
    for (const id of team.people) add(id);
  }
  const cached = (conv as any).owner_user_id as Id<"users"> | undefined;
  if (cached && !seen.has(String(cached))) owners.unshift(cached);
  return { owners: owners.length ? owners : [conv.user_id], capped };
}

/** The Close gesture for one owner, as dispatch writes it. */
async function closeFor(ctx: { db: any }, conv: Doc<"conversations">, owner: Id<"users"> | null, now: number, cause: string): Promise<void> {
  const patch = { inbox_dismissed_at: now, inbox_closed_at: now };
  // A team session's close is each person's own, on their triage row, with no teardown (dispatch moves the fields there).
  if (owner) {
    await recordViewerTriage(ctx, owner, conv._id, patch);
    return;
  }
  await ctx.db.patch(conv._id, patch);
  // `conv` is the pre-patch row: the transition gate reads its old flags. A close is forced and keeps the worktree.
  await applyHideTransition(ctx, conv, patch, { forceKill: true, close: true, cause });
}

type Scheduler = { runAfter: (ms: number, fn: any, args: any) => Promise<unknown> };

/** What one run reads, each once: people, their setting, their pending decisions, a team's people. */
type Run = {
  ctx: { db: any };
  user: (id: Id<"users">) => Promise<Doc<"users"> | null>;
  /** When the person switched the setting on, null when it is off or undated (then no other pull request's merge counts). */
  enabledAt: (id: Id<"users">) => Promise<number | null>;
  /** The people who have the setting on (a few rows of its index), read once per run. */
  optedSet: () => Opted;
  /** Whether the person has the setting on at all, for any kind of end. */
  hasMode: (id: Id<"users">) => Promise<boolean>;
  /** A pull request row, read once per run (it is the heavy one) and charged to the hide budget. */
  pr: (id: Id<"pull_requests">) => Promise<Doc<"pull_requests"> | null>;
  /** Whether the person asked for the clear when a pull request ends so (merged, or closed without merging). */
  opted: (id: Id<"users">, merged: boolean) => Promise<boolean>;
  decisions: (id: Id<"users">) => Promise<Set<string>>;
  teams: Map<string, { people: Id<"users">[]; capped: boolean }>;
};

function newRun(ctx: { db: any }, opted: Opted): Run {
  const users = new Map<string, Promise<Doc<"users"> | null>>();
  const modes = new Map<string, unknown>();
  const prs = new Map<string, Promise<Doc<"pull_requests"> | null>>();
  const pending = new Map<string, Set<string>>();
  const modeOf = async (id: Id<"users">) => {
    const k = String(id);
    if (!modes.has(k)) modes.set(k, (await run.user(id))?.clear_sessions_on_pr);
    return modes.get(k);
  };
  const run: Run = {
    ctx, teams: new Map(), optedSet: () => opted,
    user: (id) => { const k = String(id); if (!users.has(k)) users.set(k, ctx.db.get(id)); return users.get(k)!; },
    opted: async (id, ended) => clearsOnPrEnd(await modeOf(id), ended),
    hasMode: async (id) => !!parseClearOnPrMode(await modeOf(id)),
    enabledAt: async (id) => (await run.user(id))?.clear_sessions_on_pr_at ?? null,
    pr: (id) => {
      const k = String(id);
      if (!prs.has(k)) {
        spendHideBudget(ctx, 1);
        prs.set(k, ctx.db.get(id));
      }
      return prs.get(k)!;
    },
    // A person's queue is read once for the whole run, and the read is charged to the hide budget: it is the dearest
    // read a judgment makes, and a team session asks for one per owner.
    decisions: async (id) => {
      const k = String(id);
      if (!pending.has(k)) {
        spendHideBudget(ctx, 1);
        pending.set(k, await loadPendingDecisionConvIds(ctx, id));
      }
      return pending.get(k)!;
    },
  };
  return run;
}

/**
 * What a judgment leaves behind. A link judged for good is stamped, with the session's other ended links it counted;
 * one that only waits (another pull request open, the session still going) is left as it was, and one no owner
 * asked for is stamped with this end so no redelivery reads its owners again.
 */
async function record(ctx: { db: any }, link: Doc<"pull_request_sessions">, end: number, judged: Judged): Promise<number> {
  // Nobody who owns it has the setting on: judged for this end all the same, so a redelivery does not read its owners again.
  // A person who opts in later has the setting dated after the end, so nothing they asked for is hidden.
  if (judged.idle) {
    if (link.cleared_for !== end) await ctx.db.patch(link._id, { cleared_for: end });
    return 0;
  }
  if (judged.held || judged.refusal?.going) {
    // Waiting on this end, so a stamp for another (none recorded, or the end before a reopen) is stale: lift it, or no settle looks again.
    if (link.cleared_for !== undefined) await ctx.db.patch(link._id, { cleared_for: undefined });
    return 0;
  }
  await ctx.db.patch(link._id, { cleared_for: end });
  // The session's other ended links were judged with it: a redelivered close of one must not close it again.
  for (const o of judged.alsoJudged) if (o.link.cleared_for !== o.end) await ctx.db.patch(o.link._id, { cleared_for: o.end });
  return judged.closed;
}

/**
 * Judge the unjudged committed links of an ended pull request, one page of links from `after`; the count is the
 * sessions closed. A page that stops short of the last link, or at the hide budget, asks for the rest in a run of
 * its own that starts at the last link read (`after`, with `seen` naming the links already read at that very time,
 * so a link made in the same instant is read and none is read twice).
 */
export async function clearSessionsForEndedPr(
  ctx: { db: any; scheduler?: Scheduler },
  prId: Id<"pull_requests">,
  opts: { now?: number; after?: number; seen?: Id<"pull_request_sessions">[]; pageSize?: number } = {},
): Promise<{ cleared: number }> {
  const now = opts.now ?? Date.now();
  const pr = await ctx.db.get(prId);
  if (!pr || (pr.state !== "merged" && pr.state !== "closed")) return { cleared: 0 };
  const ended = { merged: pr.state === "merged", end: endOf(pr) };
  // An end nobody recorded is not judged (never stamped as if it were). An end long past is no reason to close a session
  // still in use: a late backfill moves a stale open row to merged weeks on, and a reprocessed close repeats an old one.
  if (ended.end === 0 || now - ended.end > SETTLE_WINDOW_MS) return { cleared: 0 };
  // Nearly every pull request ends with nobody's setting on: the few rows of the setting's index and nothing else is read or written.
  const opted = await readOpted(ctx);
  if (opted.ids.length === 0) return { cleared: 0 };
  const pageSize = Math.max(1, opts.pageSize ?? PAGE_LINKS);
  const alreadyRead = new Set((opts.seen ?? []).map(String));
  const links = (await ctx.db.query("pull_request_sessions")
    .withIndex("by_pull_request", (q: any) => (opts.after === undefined ? q.eq("pull_request_id", prId) : q.eq("pull_request_id", prId).gte("_creationTime", opts.after)))
    .take(pageSize + alreadyRead.size)).filter((l: any) => !alreadyRead.has(String(l._id))).slice(0, pageSize);
  const run = newRun(ctx, opted);
  let cleared = 0;
  // The links this run is done with, at the latest time among them: the next run starts there.
  let readTo: number | undefined;
  let readAtTo: Id<"pull_request_sessions">[] = [];
  let more = links.length === pageSize;
  for (const link of links) {
    if ((link.tier ?? "observed") === "committed" && link.cleared_for !== ended.end) {
      // Each judgment reads a session's work state, and each close tears one down: both spend the budget dispatch uses.
      if (hideBudgetLeft(ctx) === 0) {
        more = true;
        break;
      }
      spendHideBudget(ctx, 1);
      cleared += await record(ctx, link, ended.end, await judge(run, link, ended, now));
    }
    if (link._creationTime !== readTo) {
      readTo = link._creationTime;
      readAtTo = readTo === opts.after ? [...alreadyRead] as Id<"pull_request_sessions">[] : [];
    }
    readAtTo.push(link._id);
  }
  if (more && ctx.scheduler) {
    const resume = readTo !== undefined ? { after: readTo, seen: readAtTo } : opts.after !== undefined ? { after: opts.after, seen: opts.seen ?? [] } : {};
    await ctx.scheduler.runAfter(0, (internal as any).prSessionClear.clearForClosedPr, { pr: prId, ...(opts.pageSize ? { pageSize: opts.pageSize } : {}), ...resume });
  }
  return { cleared };
}

/**
 * A session settled (a done verdict, a done pin) after a pull request it committed to ended: judge its latest ended
 * link that nobody stamped, within the window, with the same rules as the end itself. One link carries the judgment
 * (its end is the session's last), and the others it counts are stamped with it.
 */
export async function clearSettledSession(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  opts: { now?: number } = {},
): Promise<{ cleared: number }> {
  const now = opts.now ?? Date.now();
  const opted = await readOpted(ctx);
  if (opted.ids.length === 0) return { cleared: 0 };
  // The session's committed links, through the index that holds only those: observed links are never read.
  const rows = await ctx.db.query("pull_request_sessions").withIndex("by_conversation_tier_cleared", (q: any) => q.eq("conversation_id", conversationId).eq("tier", "committed")).take(SESSION_LINKS_MAX + 1);
  if (rows.length > SESSION_LINKS_MAX) return { cleared: 0 };
  const run = newRun(ctx, opted);
  let latest: { link: Doc<"pull_request_sessions">; merged: boolean; end: number } | null = null;
  for (const link of rows) {
    const pr = await run.pr(link.pull_request_id);
    if (!pr || (pr.state !== "merged" && pr.state !== "closed")) continue;
    const end = endOf(pr);
    if (end === 0 || link.cleared_for === end || now - end > SETTLE_WINDOW_MS) continue;
    if (!latest || end > latest.end) latest = { link, merged: pr.state === "merged", end };
  }
  if (!latest || hideBudgetLeft(ctx) === 0) return { cleared: 0 };
  spendHideBudget(ctx, 1);
  return { cleared: await record(ctx, latest.link, latest.end, await judge(run, latest.link, latest, now)) };
}

/** A session's other committed link to a pull request that has ended: the end it was judged for, and how it ended. */
type EndedLink = { link: Doc<"pull_request_sessions">; end: number; merged: boolean };

/**
 * The session's other committed pull requests: the ended ones, and whether any is still open (a draft is open).
 * Read from the session's committed links alone (an index that holds only those, so observed links cost nothing), to a
 * bound: a session with more than SESSION_LINKS_MAX of them is held as if one were open.
 */
async function otherPullRequests(run: Run, link: Doc<"pull_request_sessions">): Promise<{ ended: EndedLink[]; open: boolean }> {
  const { ctx } = run;
  // One more than the bound, and one for the link itself.
  const rows = await ctx.db.query("pull_request_sessions").withIndex("by_conversation_tier_cleared", (q: any) => q.eq("conversation_id", link.conversation_id).eq("tier", "committed")).take(SESSION_LINKS_MAX + 2);
  const ended: EndedLink[] = [];
  let open = false;
  let committed = 0;
  for (const other of rows) {
    if (String(other._id) === String(link._id)) continue;
    if (++committed > SESSION_LINKS_MAX) return { ended: [], open: true };
    const pr = await run.pr(other.pull_request_id);
    if (!pr) continue;
    if (pr.state === "open") open = true;
    // An end nobody recorded is not open, and not a date a merge can be counted by.
    else if (endOf(pr) !== 0) ended.push({ link: other, end: endOf(pr), merged: pr.state === "merged" });
  }
  return { ended, open };
}

/** `idle`: no owner has the setting on, so nothing was decided; record() stamps the end so it is not read again. */
type Judged = { closed: number; refusal: Refusal | null; held?: boolean; idle?: boolean; alsoJudged: EndedLink[] };

/**
 * One link's session: close it for the owners who opted in, or say why it stays. A session committed to several pull
 * requests waits for the last of them to end (`held`), and then counts as merged if any of them merged: the person asked
 * for the clear on a merge, and it only waited for the others.
 */
async function judge(run: Run, link: Doc<"pull_request_sessions">, ended: { merged: boolean; end: number }, now: number): Promise<Judged> {
  const { ctx } = run;
  const conv = await ctx.db.get(link.conversation_id);
  if (!conv?.user_id) return { closed: 0, refusal: null, alsoJudged: [] };
  // What the row alone says is read first: a refused row spends no owner, queue or work-state read.
  const own = rowRefusal(conv);
  if (own) return { closed: 0, refusal: own, alsoJudged: [] };
  // The opted-in people first, each tested against the session: a team nobody in which opted is never listed.
  // Past the opted set's bound (null) the session's own owners are read and checked instead.
  const wanting = await optedOwnersOf(ctx, conv, run.optedSet());
  if (wanting && wanting.length === 0) return { closed: 0, refusal: null, idle: true, alsoJudged: [] };
  // A team session is acted for those who opted in, each already tested against it (never the team's list, so a member
  // past its first OWNERS_MAX is not lost). Anything else reads the session's owners, since every one of them must opt.
  const team = await isTeamOwnedConversation(ctx, conv._id, conv);
  const { owners, capped } = wanting && team ? { owners: wanting, capped: false } : await ownersOf(run, conv);
  if (!wanting) {
    let anyOn = false;
    for (const owner of owners) if (await run.hasMode(owner)) { anyOn = true; break; }
    if (!anyOn) return { closed: 0, refusal: null, idle: true, alsoJudged: [] };
  }
  const others = await otherPullRequests(run, link);
  // A merge counts while its link is unjudged (one judged long ago, and perhaps restored since, is not this end's) and
  // only for a person who had the setting on when it happened.
  const done = (closed: number, refusal: Refusal | null): Judged => ({ closed, refusal, alsoJudged: others.ended });
  const willing: Id<"users">[] = [];
  let merged = ended.merged;
  for (const owner of owners) {
    // Only an end after the person switched the setting on is one they asked to clear on (an undated setting is read
    // as live for this pull request, whose end is what woke the run, and counts no other).
    const since = await run.enabledAt(owner);
    // An end within the clock's slack of the switch is the same moment (GitHub reports the second, the switch the millisecond).
    const after = (end: number) => since !== null && end + CLOCK_SKEW_MS >= since;
    const fresh = since === null || after(ended.end);
    const otherMerge = others.ended.some((o) => o.merged && o.link.cleared_for !== o.end && after(o.end));
    const counted = (fresh && ended.merged) || otherMerge;
    if ((fresh || otherMerge) && await run.opted(owner, counted)) {
      willing.push(owner);
      merged = merged || counted;
    }
  }
  const cause = merged ? "pr_merged" : "pr_closed";
  if (willing.length === 0) return done(0, null);
  if (others.open) return { closed: 0, refusal: null, held: true, alsoJudged: [] };
  // A person who wrote to the session after the end is engaged with it (a request of their own, an answer to the agent):
  // closing it now would take it from under them. The merge's own wake is machine-delivered and never stamps this field
  // (userSend.pinTurnKind), so the case the setting is for still closes. The stamp is the message's transcript time (the
  // agent machine's clock), set against the end within CLOCK_SKEW_MS. Judged for good: this end is not the one it clears on.
  if ((conv.last_person_turn_at ?? 0) > ended.end + CLOCK_SKEW_MS) return done(0, null);
  // The row's close is every owner's close, so every owner must have asked for it, and every owner must have been read.
  if (!team && (willing.length < owners.length || capped)) return done(0, null);
  // What a person already answered is cheap to read and final: it comes before the work-state read.
  // On a team session only the owners read (the first OWNERS_MAX people) are acted for.
  let acting: Id<"users">[] = willing;
  if (team) {
    acting = [];
    for (const owner of willing) if (!personRefusal(await viewerTriageFor(ctx, owner, conv._id))) acting.push(owner);
    if (acting.length === 0) return done(0, null);
  } else if (personRefusal(conv)) return done(0, null);
  // Only the people the close acts for are asked about: their queues hold the questions that keep it.
  const { refusal, asks } = await workRefusal(ctx, conv, now, await Promise.all(acting.map((owner) => run.decisions(owner))));
  if (refusal) return done(0, refusal);
  const asking: Refusal = { why: "something asks the person", going: true };
  if (!team) {
    // One row, one close: it lands on everyone, so nobody may be asked.
    if (asks.some(Boolean)) return done(0, asking);
    await closeFor(ctx, conv, null, now, cause);
    return done(1, null);
  }
  // Each owner's triage row is their own: the one who is asked keeps the session, the rest close it.
  const closing = acting.filter((_, i) => !asks[i]);
  if (closing.length === 0) return done(0, asking);
  for (const owner of closing) await closeFor(ctx, conv, owner, now, cause);
  return done(1, null);
}

/** Scheduled by the close webhook, in a transaction of its own: a failure here must not undo the event. */
export const clearForClosedPr = internalMutation({
  args: {
    pr: v.id("pull_requests"),
    // A continuation: where the last run left off.
    after: v.optional(v.number()),
    seen: v.optional(v.array(v.id("pull_request_sessions"))),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ cleared: number }> => {
    noteWriteCause(ctx, "pr:clearSessions");
    return await clearSessionsForEndedPr(ctx, args.pr, { after: args.after, seen: args.seen, pageSize: args.pageSize });
  },
});

/** Scheduled by a settle (lib/prClearSettle), for the session that settled. */
export const clearForSettledSession = internalMutation({
  args: { conversation: v.id("conversations") },
  handler: async (ctx, args): Promise<{ cleared: number }> => {
    noteWriteCause(ctx, "pr:clearSessions");
    return await clearSettledSession(ctx, args.conversation);
  },
});
