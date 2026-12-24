// After the model provider refused every call for a while (Anthropic out of
// credit, Dec 20 2026), sessions created in that window carry no generated
// title and the ones that settled carry no summary verdict. An active session
// heals itself on its next message batch (titleSchedule's no-subtitle
// self-heal); a quiet one never does. An older session that settled in the
// window misses its verdict too, and that verdict is the only thing that
// catches a "done" whose last words ask the person something, so nobody was
// told. Two sweeps ask again, by hand once a provider answers, each over every
// session created since `since` and then every older one active since; then
// `tell` lets the new sessions' waits be heard:
//
//   packages/convex/run.sh modelOutageBackfill:titles '{"since": 1797796260000}'                  # dry run: counts the whole window
//   packages/convex/run.sh modelOutageBackfill:titles '{"since": 1797796260000, "dry_run": false}' # asks, and alerts nobody
//   packages/convex/run.sh modelOutageBackfill:checks '{"since": 1797796260000}'                  # dry run: counts the whole window
//   packages/convex/run.sh modelOutageBackfill:checks '{"since": 1797796260000, "dry_run": false}' # asks, and alerts nobody
//   packages/convex/run.sh modelOutageBackfill:previewChecks '{"ids": ["…"]}'                      # the verdicts for these sessions, saving nothing
//   packages/convex/run.sh modelOutageBackfill:undoChecks '{"run": 1797800000000}'                 # dry run: what undoing that run would change
//   packages/convex/run.sh modelOutageBackfill:undoChecks '{"run": 1797800000000, "dry_run": false}' # puts it back
//   packages/convex/run.sh modelOutageBackfill:tell '{"since": 1797796260000}'                    # dry run: who would hear, and how much
//   packages/convex/run.sh modelOutageBackfill:tell '{"since": 1797796260000, "dry_run": false}'   # tells them
//
// `titles` writes titles and nothing else: the priority classifier, which a
// first title usually starts, is left out, so nobody's allowance for the day's
// own sessions is spent on old ones. It adds up what its calls cost and stops
// short of `cap_usd` ($5 unless named). It returns its totals; a run too long
// for one action goes on in the next, and each logs the total so far under
// "modelOutageBackfill titles", a dry run's included. A page that cannot be read
// ends it as "failed" with that total: run it again with the total as `so_far`,
// so the cap still covers both.
//
// `checks` corrects each session's state and tells nobody. It leaves a session
// filed done that no agent answers for, since filing it as waiting would sound
// a person's open app: `tell` judges the new ones, and an older one stays as it
// is. It runs like `titles`, short of its own `cap_usd` ($2 unless named), and
// adds `notes`: `verdict_…` for each answer, `left_…` for each session it did
// not change, and why. `owners` is how many people's sessions it changed. Its
// dry run reads every session it would ask about (`would_ask`) and calls no model.
//
// Each correction is saved beside what it replaced, under the `run` that
// `checks` returns and logs; pass that `run` on, with `so_far`, to go on with a
// run that failed. `undoChecks` puts a run back. A session that
// moved on since, or that someone changed, keeps what it has. `back_to_waiting`
// counts those that file as waiting again, which an open app may sound for.
//
// `tell` runs once the checks have. It takes only the sessions created since
// `since`. It judges the ones `checks` left, then takes those that still wait on
// the ask their verdict found, routes each by the
// live rules, and sends an agent one message naming all of its sessions,
// however many. A wait no agent can hear goes to its people through the live
// needs-input check, which folds a person's alerts into one an hour unless they
// turned that off. The dry run names each listener with the most it could hear,
// counting a session not judged yet as if it asked something.
// `named` (user ids) tells those people and nobody else: no agent, no watcher,
// and none of the sessions they opened or wrote in since it stopped, test chats,
// sessions of someone whose "session idle" alerts are off, or ones the live check
// would stay quiet about (`live_check_` and its reason). It sends nothing
// when it would reach more than NAMED_PEOPLE_MAX people or NAMED_EACH_MAX
// sessions for one of them. `heard` then reads back what reached their bells,
// from the `rung_ids` and `at` it returned.
// A session is told once, so a second run names only what is new; leave an
// hour between two.
//
// Idempotent: a session with a title pass behind it (a subtitle) is skipped,
// and the settle classifier spends nothing when its verdict is current.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./functions";
import { formatScheduledTask, isClosedSession, isSettleVerdictCurrent, sessionIdleOn } from "@codecast/shared/contracts";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { CHEAP_MODEL } from "./lib/anthropic";
import { worstCaseCost } from "./lib/teamBudget";
import { escalateWait, inboxOwnersOf, waitAudienceOf } from "./lib/inboxOwners";
import { declaredBlocked } from "@codecast/shared/contracts/inboxPlacement";
import { agentOwnerFor, ownedWaitAdvice, routeWaitToAgentOwner } from "./lib/agentOwnerWaits";
import { findRoleEventTrigger, ROLE_NEEDS_INPUT_SPEC } from "./lib/orgRoutine";
import { routeUpWaitingSession, waitEpisode, type RoutedWait } from "./lib/roleRouteUp";
import { focusHolds } from "./lib/priorityFocus";
import { idleDigestOn } from "./lib/sessionNotify";
import { performNeedsInputCheck } from "./notifications";
import { watchersOf } from "./lib/sessionWatchers";
import { vendorRefusalFor } from "./lib/vendorGuard";
import { placedNeedsInput, refutedDone, routeSettledAsk, settleCheckRefusal, undoCorrection, type SilentSettle } from "./idleSummary";
import { distinctShortRef } from "./conversationSessionLookup";
import { enqueuePendingMessage } from "./pendingMessages";
import { listSessionPartyIds } from "./sessionOwners";
import type { TitlePass } from "./titleGeneration";

const PAGE = 200;
/** Users one pass looks through for the next one with activity in the window. */
const USERS = 100;
/** Model calls made at once. */
const CALLS_AT_ONCE = 8;
/** An action hands over to the next after this long, checked between groups, well inside Convex's ten minutes. */
const SWEEP_RUN_MS = 4 * 60_000;
export const TITLES_CAP_USD = 5;
/** The most one title can cost: a prompt far above titleRequest's own limits, and every output token. */
export const TITLE_WORST_USD = worstCaseCost(CHEAP_MODEL, 40_000, 400);
export const CHECKS_CAP_USD = 2;
/** The most one settle check can cost, reckoned the same way over settleRequest. */
export const CHECK_WORST_USD = worstCaseCost(CHEAP_MODEL, 40_000, 200);
/** This many groups in a row with no answer mean the provider is refusing again. */
const REFUSED_GROUPS = 3;

export function needsTitle(conv: Pick<Doc<"conversations">, "subtitle" | "title_is_custom" | "skip_title_generation" | "message_count">): boolean {
  return conv.subtitle === undefined && !conv.title_is_custom && !conv.skip_title_generation && (conv.message_count ?? 0) >= 2;
}

export function needsSettle(conv: Pick<Doc<"conversations">, "settle_verdict_at" | "updated_at" | "message_count" | "is_subagent" | "is_workflow_sub" | "inbox_adopted_at">): boolean {
  // classifySettle refuses a nested row; leaving it out here keeps it from taking a slot in the stagger.
  if ((conv.is_subagent || conv.is_workflow_sub) && !conv.inbox_adopted_at) return false;
  return (conv.message_count ?? 0) > 0 && !(conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at);
}

/** The next user, by creation time after `after`, with a session active since `since`; `next` is where to look on when this batch holds none. */
async function nextActiveUser(ctx: QueryCtx, since: number, after: number): Promise<{ user_id: Id<"users"> | null; next: number | null }> {
  const users = await ctx.db.query("users").withIndex("by_creation_time", (q) => q.gt("_creationTime", after)).take(USERS);
  for (const user of users) {
    const active = await ctx.db
      .query("conversations")
      .withIndex("by_user_updated", (q) => q.eq("user_id", user._id).gte("updated_at", since))
      .first();
    if (active) return { user_id: user._id, next: user._creationTime };
  }
  return { user_id: null, next: users.length === USERS ? users[users.length - 1]._creationTime : null };
}

/** The arguments that take the walk on from where a pass ended. */
type Step = { active?: boolean; after_user?: number; user_id?: Id<"users">; cursor?: string | null };

const stepArgs = {
  cursor: v.optional(v.union(v.string(), v.null())),
  /** The second walk: sessions created before `since` and active after it, one user at a time. */
  active: v.optional(v.boolean()),
  /** In that walk, the creation time of the last user reached: `user_id` when it is set. */
  after_user: v.optional(v.number()),
  /** The user `cursor` pages through, held so one becoming active mid-walk cannot take the cursor. */
  user_id: v.optional(v.id("users")),
};

/** One step of the walk both sweeps take: its sessions, how many rows it read, and where to go next (null at the end). */
async function walkStep(ctx: QueryCtx, since: number, step: Step): Promise<{ rows: Doc<"conversations">[]; scanned: number; next: Step | null }> {
  const after = step.after_user ?? 0;
  const at = !step.active ? null : step.user_id ? { user_id: step.user_id, next: after } : await nextActiveUser(ctx, since, after);
  const userId = at?.user_id;
  const query = ctx.db.query("conversations");
  const page = at && !userId
    ? { page: [], isDone: true, continueCursor: null }
    : await (userId
        ? query.withIndex("by_user_updated", (q) => q.eq("user_id", userId).gte("updated_at", since))
        : query.withIndex("by_creation_time", (q) => q.gte("_creationTime", since))
      ).paginate({ cursor: step.cursor ?? null, numItems: PAGE });
  // This list's next page, then the older sessions' first user, then each
  // user after that.
  const next: Step | null = !page.isDone
    ? at && userId
      ? { active: true, after_user: at.next ?? after, user_id: userId, cursor: page.continueCursor }
      : { cursor: page.continueCursor }
    : !at
      ? { active: true }
      : at.next !== null
        ? { active: true, after_user: at.next }
        : null;
  // A session created in the window is the first walk's.
  const rows = step.active ? page.page.filter((c) => c._creationTime < since) : page.page;
  return { rows, scanned: page.page.length, next };
}

type Due = { ids: Id<"conversations">[]; scanned: number; next: Step | null };

/** One step's sessions that need a title. A read: a page holds rows people are working in, and a write to them could conflict and end the sweep. */
export const titlesDue = internalQuery({
  args: { since: v.number(), ...stepArgs },
  handler: async (ctx, { since, ...step }): Promise<Due> => {
    const { rows, scanned, next } = await walkStep(ctx, since, step);
    return { ids: rows.filter(needsTitle).map((c) => c._id), scanned, next };
  },
});

/** One step's sessions whose last settle has no verdict. */
export const settlesDue = internalQuery({
  args: { since: v.number(), ...stepArgs },
  handler: async (ctx, { since, ...step }): Promise<Due> => {
    const { rows, scanned, next } = await walkStep(ctx, since, step);
    return { ids: rows.filter(needsSettle).map((c) => c._id), scanned, next };
  },
});

const totals = v.object({
  scanned: v.number(), due: v.number(), answered: v.number(), unanswered: v.number(), cost_usd: v.number(),
  notes: v.optional(v.record(v.string(), v.number())),
  owners: v.optional(v.array(v.id("users"))),
});
type Totals = typeof totals.type;
type SweepResult = Omit<Totals, "owners"> & { owners?: number; ended: "done" | "cap" | "refused" | "failed" | "continues" };

const sweepArgs = {
  since: v.number(), dry_run: v.optional(v.boolean()), cap_usd: v.optional(v.number()), so_far: v.optional(totals),
  pending: v.optional(v.array(v.id("conversations"))), last: v.optional(v.boolean()), ...stepArgs,
};
type SweepArgs = { since: number; dry_run?: boolean; cap_usd?: number; so_far?: Totals; pending?: Id<"conversations">[]; last?: boolean } & Step;

/** One session's pass: what it cost, whether the model answered, and what to count it under. */
type Pass = TitlePass & { note?: string; owner?: Id<"users"> | null };

/** The loop both sweeps share: page the window, ask about a few sessions at once, and stop short of the cap. */
async function sweep(ctx: ActionCtx, { since, dry_run, cap_usd, so_far, pending, last, ...first }: SweepArgs, how: {
  name: string;
  cap: number;
  /** The most one session can cost. */
  worst: number;
  due: (step: Step) => Promise<Due>;
  ask: (id: Id<"conversations">) => Promise<Pass>;
  /** What a dry run does with each session it finds: nothing, unless this is given. It must call no model. */
  look?: (id: Id<"conversations">) => Promise<Pass>;
  resume: (args: SweepArgs) => Promise<unknown>;
}): Promise<SweepResult> {
  const dryRun = dry_run !== false;
  const cap = cap_usd ?? how.cap;
  const ask = dryRun ? how.look : how.ask;
  const worst = dryRun ? 0 : how.worst;
  const started = Date.now();
  const t: Totals = so_far ?? { scanned: 0, due: 0, answered: 0, unanswered: 0, cost_usd: 0 };
  const end = (ended: SweepResult["ended"]): SweepResult => {
    const { owners, ...counts } = t;
    const out = { ...counts, ...(owners ? { owners: owners.length } : {}) };
    console.log(`modelOutageBackfill ${how.name}${dryRun ? " (dry run)" : ""} ${ended}: ${JSON.stringify(out)}`);
    return { ...out, ended };
  };
  // `queue` holds the sessions a page found and nobody has asked about yet; `step` is where the walk goes once it is empty.
  let queue: Id<"conversations">[] = pending ?? [];
  let step: Step | null = last ? null : first;
  let refused = 0;
  while (queue.length || step) {
    if (Date.now() - started > SWEEP_RUN_MS) {
      await how.resume({ since, dry_run: dryRun, cap_usd: cap, so_far: t, pending: queue, ...(step ?? { last: true }) });
      return end("continues");
    }
    if (!queue.length) {
      let page: Due;
      try {
        page = await how.due(step!);
      } catch (error) {
        console.error(`modelOutageBackfill ${how.name}: a page failed:`, error);
        return end("failed");
      }
      t.scanned += page.scanned;
      t.due += page.ids.length;
      step = page.next;
      if (ask) queue = page.ids;
      continue;
    }
    const ids = queue.slice(0, CALLS_AT_ONCE);
    if (t.cost_usd + ids.length * worst > cap) return end("cap");
    queue = queue.slice(CALLS_AT_ONCE);
    // A pass that throws costs its own session and no other. What it spent is
    // unknown, so it counts at the worst.
    const passes = await Promise.all(ids.map(async (conversation_id): Promise<Pass & { threw?: true }> => {
      try {
        const pass = await ask!(conversation_id);
        // Our own refusal to send a regulated team's content is not the provider's: nothing was asked.
        if (pass.answered === false && (await vendorRefusalFor(ctx, { conversationId: conversation_id }, "anthropic"))) pass.answered = null;
        return pass;
      } catch (error) {
        console.error(`modelOutageBackfill ${how.name}: ${conversation_id} failed:`, error);
        return { cost_usd: worst, answered: false, threw: true };
      }
    }));
    for (const { cost_usd, answered, note, owner } of passes) {
      t.cost_usd += cost_usd;
      if (answered) t.answered++;
      else if (answered === false) t.unanswered++;
      if (note) t.notes = { ...t.notes, [note]: (t.notes?.[note] ?? 0) + 1 };
      if (owner && !t.owners?.includes(owner)) t.owners = [...(t.owners ?? []), owner];
    }
    if (passes.some((pass) => pass.answered)) refused = 0;
    else if (passes.some((pass) => pass.answered === false && !pass.threw)) refused++;
    if (refused >= REFUSED_GROUPS) return end("refused");
  }
  return end("done");
}

export const titles = internalAction({
  args: sweepArgs,
  handler: (ctx, args): Promise<SweepResult> => sweep(ctx, args, {
    name: "titles",
    cap: TITLES_CAP_USD,
    worst: TITLE_WORST_USD,
    due: (step) => ctx.runQuery(internal.modelOutageBackfill.titlesDue, { since: args.since, ...step }),
    ask: (conversation_id) => ctx.runAction(internal.titleGeneration.generateTitle, { conversation_id, skip_classifier: true }),
    resume: (next) => ctx.scheduler.runAfter(0, internal.modelOutageBackfill.titles, next),
  }),
});

export const checks = internalAction({
  args: { ...sweepArgs, run: v.optional(v.number()) },
  handler: async (ctx, { run: given, ...args }): Promise<SweepResult & { run?: number }> => {
    const run = given ?? Date.now();
    const out = await sweep(ctx, args, {
      name: `checks run ${run}`,
      cap: CHECKS_CAP_USD,
      worst: CHECK_WORST_USD,
      due: (step) => ctx.runQuery(internal.modelOutageBackfill.settlesDue, { since: args.since, ...step }),
      ask: async (conversation_id) => {
        const { cost_usd, answered, verdict, left, owner }: SilentSettle = await ctx.runAction(internal.idleSummary.settleSilently, { conversation_id, run });
        const written = !!verdict && !left;
        return { cost_usd, answered, note: written ? `verdict_${verdict}` : `left_${left ?? "no_verdict"}`, owner: written ? owner : null };
      },
      look: async (conversation_id) => {
        const { refusal, owner } = await ctx.runQuery(internal.idleSummary.silentCheck, { conversation_id });
        return { cost_usd: 0, answered: null, note: refusal ? `left_${refusal}` : "would_ask", owner: refusal ? null : owner };
      },
      resume: (next) => ctx.scheduler.runAfter(0, internal.modelOutageBackfill.checks, { ...next, run }),
    });
    return args.dry_run === false ? { ...out, run } : out;
  },
});

/** Sessions one preview asks about. */
export const PREVIEW_MAX = 25;

/** What `checks` would write for these sessions, asked the same way and saved nowhere. */
export const previewChecks = internalAction({
  args: { ids: v.array(v.id("conversations")) },
  handler: async (ctx, { ids }): Promise<{ cost_usd: number; sessions: Array<{ conversation_id: Id<"conversations">; waiting: boolean; verdict?: string; summary?: string; left?: string }> }> => {
    if (ids.length > PREVIEW_MAX) throw new Error(`previewChecks takes at most ${PREVIEW_MAX} sessions`);
    let cost_usd = 0;
    const sessions = await Promise.all(ids.map(async (conversation_id) => {
      const pass: SilentSettle = await ctx.runAction(internal.idleSummary.settleSilently, { conversation_id });
      cost_usd += pass.cost_usd;
      return { conversation_id, waiting: pass.waiting, verdict: pass.verdict, summary: pass.summary, left: pass.left ?? (pass.verdict ? undefined : "no_verdict") };
    }));
    return { cost_usd, sessions };
  },
});

const UNDO_PAGE = 50;

type UndoPage = { undone: number; moved_on: number; back_to_waiting: number; next: string | null };

export const undoPage = internalMutation({
  args: { run: v.number(), dry_run: v.boolean(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { run, dry_run, cursor }): Promise<UndoPage> => {
    const page = await ctx.db.query("settle_corrections").withIndex("by_run", (q) => q.eq("run", run)).paginate({ cursor, numItems: UNDO_PAGE });
    const out: UndoPage = { undone: 0, moved_on: 0, back_to_waiting: 0, next: page.isDone ? null : page.continueCursor };
    for (const record of page.page) {
      const did = await undoCorrection(ctx, record, dry_run);
      out[did]++;
      if (did === "undone" && record.was_waiting && !record.now_waiting) out.back_to_waiting++;
    }
    return out;
  },
});

export const undoChecks = internalAction({
  args: { run: v.number(), dry_run: v.optional(v.boolean()) },
  handler: async (ctx, { run, dry_run }): Promise<Omit<UndoPage, "next">> => {
    const out = { undone: 0, moved_on: 0, back_to_waiting: 0 };
    let cursor: string | null = null;
    do {
      const page: UndoPage = await ctx.runMutation(internal.modelOutageBackfill.undoPage, { run, dry_run: dry_run !== false, cursor });
      out.undone += page.undone;
      out.moved_on += page.moved_on;
      out.back_to_waiting += page.back_to_waiting;
      cursor = page.next;
    } while (cursor !== null);
    console.log(`modelOutageBackfill undoChecks run ${run}${dry_run !== false ? " (dry run)" : ""}: ${JSON.stringify(out)}`);
    return out;
  },
});

/** Sessions one query or mutation routes: each reads its owners, its role and their machines. */
const ROUTED_AT_ONCE = 20;

/** The row alone says the ask still stands: open, and its verdict covers its last activity. */
const stillAsks = (conv: Doc<"conversations">): boolean =>
  !conv.inbox_killed_at && !isClosedSession(conv) && (conv.settle_verdict === "needs_input" || conv.settle_verdict === "machine_wait") &&
  isSettleVerdictCurrent({ settle_verdict_at: conv.settle_verdict_at, updated_at: conv.updated_at });

/** An agent that hears a wait, and how it answers for it: as the role over the session, or as the session that owns it. */
type Via = { agent: Id<"conversations">; as: "role" | "owner" };

/** Who a session's standing ask would reach by the live rules, writing nothing. Null when it asks nothing now: it moved on, closed, or never asked. One `checks` left unjudged counts as asking.
 *  What was told is read off the row, so a run after one that stopped partway finds what is left. */
async function askReach(ctx: { db: any }, conv: Doc<"conversations"> | null): Promise<{ agents: Via[]; unreachable: boolean; rings: boolean; unjudged: boolean } | null> {
  if (!conv) return null;
  const unjudged = needsSettle(conv) && (await settleCheckRefusal(ctx, conv, { silent: true }))?.reason === "would_chime";
  if (!unjudged && (!stillAsks(conv) || !(await placedNeedsInput(ctx, conv)))) return null;
  const agents: NonNullable<RoutedWait["reach"]> = new Map();
  const unreachable = await routeSettledAsk(ctx, conv, agents);
  const told = (key: string | undefined) => (key ?? "").startsWith(`${conv.message_count ?? 0}:`);
  // A session pinned done or parked was quiet at its settle, so an ask its
  // verdict found since is news to its people, like a refuted done status.
  const quiet = conv.thread_state_status === "done" || conv.thread_state_status === "dormant" || (await refutedDone(ctx, conv));
  const theirs = unreachable || (!agents.size && !told(conv.hand_wake_notified_key) && (unjudged || quiet));
  return { agents: [...agents].map(([agent, as]) => ({ agent, as })), unreachable, rings: theirs && !told(conv.needs_input_notified_key), unjudged };
}

type Reach = { conversation_id: Id<"conversations">; episode: string; agents: Via[]; rings: boolean; unjudged: boolean; people: Id<"users">[]; left_out?: string; unfolded?: Id<"users">[] };

/** `tell` for named people goes back to whoever approved it when it would reach more than this. */
export const NAMED_PEOPLE_MAX = 25;
export const NAMED_EACH_MAX = 5;
/** A session shorter than this is taken for a test chat ("reply ok"). */
export const TEST_CHAT_MESSAGES = 5;
/** A person's newest views of one session read to see whether they opened it: several clients can hold one open. */
const VIEWS_READ = 20;

/** Who the live needs-input check would ring for a session that asks something now, or why nobody. It is the live check itself, run over a database that keeps no write: an unjudged session reads as judged to ask, and the rows it would leave in people's bells are the answer. `reached` is everyone who would get one; `people` leaves out those who hold the session to their bell ("only my top priorities"), since no alert ever names it to them. */
async function wouldRing(ctx: { db: any }, conv: Doc<"conversations">): Promise<{ people: Id<"users">[]; reached: Id<"users">[]; reason: string }> {
  let row: Doc<"conversations"> = { ...conv, settle_verdict: "needs_input", settle_verdict_at: Math.max(Date.now(), conv.updated_at) };
  const rows: Array<{ to: Id<"users">; quiet: boolean }> = [];
  const keep = (to: Id<"users">, fields: any) => { if (fields.type === "session_idle") rows.push({ to, quiet: !!fields.quiet }); };
  const db = {
    get: (id: any) => (id === conv._id ? row : ctx.db.get(id)),
    query: (table: any) => ctx.db.query(table),
    normalizeId: (table: any, id: any) => ctx.db.normalizeId(table, id),
    patch: async (id: any, fields: any) => {
      if (id === conv._id) row = { ...row, ...fields };
      // A quiet row takes the place of the session's earlier one.
      else if (fields.type) keep((await ctx.db.get(id))?.recipient_user_id, fields);
    },
    insert: async (table: string, fields: any) => {
      if (table === "notifications") keep(fields.recipient_user_id, fields);
      return conv._id;
    },
    delete: async () => {},
  };
  const { reason } = await performNeedsInputCheck({ db, scheduler: { runAfter: async () => null, runAt: async () => null, cancel: async () => {} } }, { conversation_id: conv._id });
  const people = new Set<Id<"users">>();
  for (const { to, quiet } of rows) {
    const user = quiet ? await ctx.db.get(to) : null;
    if (!user || !(await focusHolds(ctx, user, row))) people.add(to);
  }
  return { people: [...people], reached: [...new Set(rows.map(({ to }) => to))], reason: reason ?? "held_for_the_person" };
}

/** Whether an agent over the session would hear its declared block. The settle's route leaves such a block to the live check, which takes it there. */
async function agentHearsBlock(ctx: { db: any }, conv: Doc<"conversations">): Promise<boolean> {
  if (!declaredBlocked(conv)) return false;
  const reach: NonNullable<RoutedWait["reach"]> = new Map();
  const wait: RoutedWait = { why: "blocked", since: conv.thread_state_at ?? conv.updated_at, reach };
  const model = await agentOwnerFor(ctx, conv);
  if (model?.agent && !model.reachedPeople) await routeWaitToAgentOwner(ctx, conv, model.agent, wait);
  else if (!model && (conv.org_role_id || conv.standing_role_id)) await routeUpWaitingSession(ctx as any, conv, wait);
  return reach.size > 0;
}

/** For a `tell` to named people: who would hear this session, or why it is left out. Its people's own views decide `seen` here and go no further: only counts leave this module. */
async function namedReach(ctx: { db: any }, conv: Doc<"conversations">, audience: Id<"users">[], named: ReadonlySet<string>): Promise<{ people: Id<"users">[]; left_out?: string }> {
  const out = (left_out: string) => ({ people: [], left_out });
  if (!audience.length || (await agentHearsBlock(ctx, conv))) return out("agent");
  if (!audience.some((id) => named.has(String(id)))) return out("other_person");
  // A watcher hears every session on its own, outside the hourly fold.
  if ((await watchersOf(ctx, conv._id, ["needs_input", "all"])).length) return out("watched");
  if ((conv.message_count ?? 0) < TEST_CHAT_MESSAGES) return out("test_chat");
  const users: (Doc<"users"> | null)[] = await Promise.all(audience.map((id) => ctx.db.get(id)));
  if (!users.some((user) => sessionIdleOn(user?.notification_preferences))) return out("alerts_off");
  // The live check's own word on who gets it, which an earlier escalation can make someone outside today's audience.
  const ring = await wouldRing(ctx, conv);
  if (ring.reached.some((id) => !named.has(String(id)))) return out("other_person");
  if (!ring.people.length) return out(`live_check_${ring.reason}`);
  // It stopped at the agent's last words: a person's message after them is their answer.
  const last = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id)).order("desc").filter((q: any) => q.eq(q.field("role"), "assistant")).first();
  const stopped = Math.min(conv.updated_at, last?.timestamp ?? conv.updated_at);
  if ((conv.last_person_turn_at ?? 0) > stopped) return out("seen");
  for (const id of new Set([...audience, ...ring.reached])) {
    const views: Doc<"session_views">[] = await ctx.db.query("session_views").withIndex("by_user_conversation", (q: any) => q.eq("user_id", id).eq("conversation_id", conv._id)).order("desc").take(VIEWS_READ);
    if (views.some((view) => Math.max(view.seen_at, view.until ?? 0) >= stopped)) return out("seen");
  }
  return { people: ring.people };
}

export const waitsPage = internalQuery({
  args: { since: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { since, cursor }): Promise<{ ids: Id<"conversations">[]; cursor: string | null }> => {
    const page = await ctx.db.query("conversations").withIndex("by_creation_time", (q) => q.gte("_creationTime", since)).paginate({ cursor, numItems: PAGE });
    const ids = page.page.filter((c) => stillAsks(c) || needsSettle(c)).map((c) => c._id);
    return { ids, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const reachOf = internalQuery({
  args: { ids: v.array(v.id("conversations")), named: v.optional(v.array(v.id("users"))) },
  handler: async (ctx, { ids, named }): Promise<Reach[]> => {
    const out: Reach[] = [];
    const only = named && new Set(named.map(String));
    for (const id of ids) {
      const conv = await ctx.db.get(id);
      const reach = await askReach(ctx, conv);
      if (!conv || !reach || (!reach.agents.length && !reach.rings)) continue;
      const audience = reach.rings ? await waitAudienceOf(ctx, conv, { agentReachable: false }) : null;
      const people = !reach.rings ? [] : audience ? audience.people : [conv.user_id, ...(conv.owner_user_id ? [conv.owner_user_id] : []), ...(await listSessionPartyIds(ctx, id))];
      const heard = [...new Set(people.map(String))] as Id<"users">[];
      const row: Reach = { conversation_id: id, episode: waitEpisode(conv), agents: reach.agents, rings: reach.rings, unjudged: reach.unjudged, people: heard };
      if (only) {
        Object.assign(row, await namedReach(ctx, conv, heard, only));
        const users: (Doc<"users"> | null)[] = await Promise.all(row.people.map((person) => ctx.db.get(person)));
        row.unfolded = row.people.filter((_, i) => !idleDigestOn(users[i]?.notification_preferences));
      }
      out.push(row);
    }
    return out;
  },
});

/** One message to one agent naming its waiting sessions. reachOf routed them moments ago, a batch at a time, so this
 *  reads only each row: one that moved on, or that a live check told about since, is left out. `again` marks a session
 *  this run already named to another of its listeners. Returns the sessions it named; each counts as told from here. */
export const tellAgent = internalMutation({
  args: { agent: v.id("conversations"), sessions: v.array(v.object({ id: v.id("conversations"), episode: v.string(), as: v.union(v.literal("role"), v.literal("owner")), again: v.boolean() })) },
  handler: async (ctx, { agent, sessions }): Promise<Id<"conversations">[]> => {
    const listener = await ctx.db.get(agent);
    if (!listener) return [];
    const lines = { role: [] as string[], owner: [] as string[] };
    const told: Id<"conversations">[] = [];
    for (const { id, episode, as, again } of sessions) {
      const conv = await ctx.db.get(id);
      if (!conv || !stillAsks(conv) || waitEpisode(conv) !== episode || (!again && conv.hand_wake_notified_key === episode)) continue;
      const ask = (conv.thread_state ?? "").split("\n")[0].trim() || (conv.idle_summary ?? "").trim();
      lines[as].push(`- ${await distinctShortRef(ctx, conv)} ${(conv.title ?? "").slice(0, 80)}${ask ? `: ${ask.slice(0, 200)}` : ""}`);
      told.push(id);
      await ctx.db.patch(id, { hand_wake_notified_key: episode });
    }
    if (!told.length) return [];
    // Each group ends with what its listener does about such a wait, in the words a live one carries.
    const trigger = lines.role.length ? await findRoleEventTrigger(ctx, listener, ROLE_NEEDS_INPUT_SPEC.event) : null;
    const groups = [
      ...(lines.role.length ? [`${lines.role.join("\n")}\n\n${trigger?.prompt ?? ROLE_NEEDS_INPUT_SPEC.prompt}`] : []),
      ...(lines.owner.length ? [`${lines.owner.join("\n")}\n\nFor each: ${ownedWaitAdvice("<its id>")}`] : []),
    ];
    await enqueuePendingMessage(ctx, listener, listener.user_id, {
      content: formatScheduledTask({
        title: told.length === 1 ? "A session waits on you" : `${told.length} sessions wait on you`,
        body: `These ended a turn needing input while the check that tells you was down, so this is the first you hear of them.\n\n${groups.join("\n\n")}`,
      }),
      origin: "scheduler",
      client_id: `outage-waits:${agent}:${told.join(",")}:${Date.now()}`,
    });
    return told;
  },
});

/** Sends the asks no agent hears to their people, through the live check. */
export const tellPeople = internalMutation({
  args: { ids: v.array(v.id("conversations")) },
  handler: async (ctx, { ids }): Promise<number> => {
    let rung = 0;
    for (const id of ids) {
      const conv = await ctx.db.get(id);
      const reach = await askReach(ctx, conv);
      if (!conv || !reach?.rings || reach.unjudged) continue;
      // The escalation stamp is the owners model's; off it the check alone reaches its people.
      if (reach.unreachable && (await inboxOwnersOf(ctx, conv))) await escalateWait(ctx, conv);
      await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: id });
      rung++;
    }
    return rung;
  },
});

/** What a `tell` for named people left in their bells: the sessions that wrote a row, the people who got one, and how many of the rows alerted at once; a quiet one waits for the hourly fold, or stays in the bell for someone who hears only their top priorities. */
export const heard = internalQuery({
  args: { ids: v.array(v.id("conversations")), people: v.array(v.id("users")), at: v.number() },
  handler: async (ctx, { ids, people, at }): Promise<{ sessions: number; people: number; alerted: number; quiet: number; most: number }> => {
    const sessions = new Set<string>();
    const per = new Map<string, number>();
    let alerted = 0;
    let quiet = 0;
    for (const person of people) {
      for (const id of ids) {
        const rows = await ctx.db.query("notifications").withIndex("by_recipient_conversation", (q) => q.eq("recipient_user_id", person).eq("conversation_id", id)).collect();
        for (const row of rows) {
          if (row.type !== "session_idle" || row.created_at < at) continue;
          sessions.add(String(id));
          per.set(String(person), (per.get(String(person)) ?? 0) + 1);
          if (row.quiet) quiet++; else alerted++;
        }
      }
    }
    return { sessions: sessions.size, people: per.size, alerted, quiet, most: Math.max(0, ...per.values()) };
  },
});

type NamedTell = Partial<{ left_out: Record<string, number>; over_limit?: true; rung_ids?: Id<"conversations">[]; at?: number }>;
type TellResult = NamedTell & { waiting: number; unjudged: number; agents: Record<string, number>; people: Record<string, number>; told: number; rung: number; failed: number };

export const tell = internalAction({
  args: { since: v.number(), dry_run: v.optional(v.boolean()), named: v.optional(v.array(v.id("users"))) },
  handler: async (ctx, { since, dry_run, named: only }): Promise<TellResult> => {
    // One failed call costs its own session, agent or batch, and a later run takes it up.
    let failed = 0;
    const attempt = async <T>(what: string, call: () => Promise<T>): Promise<T | null> => {
      try {
        return await call();
      } catch (error) {
        failed++;
        console.error(`modelOutageBackfill tell: ${what} failed:`, error);
        return null;
      }
    };
    const found: Id<"conversations">[] = [];
    for (let cursor: string | null = null, more = true; more; ) {
      const page: { ids: Id<"conversations">[]; cursor: string | null } = await ctx.runQuery(internal.modelOutageBackfill.waitsPage, { since, cursor });
      found.push(...page.ids);
      cursor = page.cursor;
      more = cursor !== null;
    }
    let leftOut: Record<string, number> = {};
    const asked = new Set<Id<"conversations">>();
    const route = async (): Promise<Reach[]> => {
      const out: Reach[] = [];
      leftOut = {};
      const unfolded = new Set<string>();
      for (let i = 0; i < found.length; i += ROUTED_AT_ONCE) {
        const some: Reach[] = await ctx.runQuery(internal.modelOutageBackfill.reachOf, { ids: found.slice(i, i + ROUTED_AT_ONCE), ...(only ? { named: only } : {}) });
        for (const r of some) {
          // One the model was asked about and did not answer for is told about by nobody: a later run asks again.
          // A person who turned the hourly fold off would hear each session on its own, so they get one.
          const why = r.left_out ?? (r.unjudged && asked.has(r.conversation_id) ? "unanswered" : r.unfolded?.some((person) => unfolded.has(person)) ? "one_an_hour" : undefined);
          if (why) { leftOut[why] = (leftOut[why] ?? 0) + 1; continue; }
          for (const person of r.unfolded ?? []) unfolded.add(person);
          out.push(only ? { ...r, agents: [] } : r);
        }
      }
      return out;
    };
    let reaches = await route();
    const overLimit = () => {
      if (!only) return false;
      const each = new Map<string, number>();
      for (const r of reaches) for (const person of r.people) each.set(person, (each.get(person) ?? 0) + 1);
      return each.size > NAMED_PEOPLE_MAX || [...each.values()].some((n) => n > NAMED_EACH_MAX);
    };
    const toJudge = () => reaches.filter((r) => r.unjudged).map((r) => r.conversation_id);
    const first = toJudge().length;
    // A verdict moves a session in people's inboxes, so the limit comes before each round. A round that finds a
    // person's one session done gives their place to the next, which the next round judges.
    for (let unjudged = toJudge(); dry_run === false && unjudged.length && !overLimit(); unjudged = toJudge()) {
      for (const id of unjudged) asked.add(id);
      for (let i = 0; i < unjudged.length; i += CALLS_AT_ONCE) {
        await Promise.all(unjudged.slice(i, i + CALLS_AT_ONCE).map((conversation_id) => attempt(`judging ${conversation_id}`, () => ctx.runAction(internal.idleSummary.generateIdleSummary, { conversation_id, silent: true }))));
      }
      reaches = await route();
    }
    const agents = new Map<Id<"conversations">, Array<{ id: Id<"conversations">; episode: string; as: Via["as"] }>>();
    const people: Record<string, number> = {};
    for (const r of reaches) {
      for (const { agent, as } of r.agents) agents.set(agent, [...(agents.get(agent) ?? []), { id: r.conversation_id, episode: r.episode, as }]);
      for (const person of r.people) people[person] = (people[person] ?? 0) + 1;
    }
    const result: TellResult = { waiting: reaches.length, unjudged: asked.size || first, agents: Object.fromEntries([...agents].map(([agent, sessions]) => [agent, sessions.length])), people, told: 0, rung: 0, failed: 0, ...(only ? { left_out: leftOut } : {}) };
    if (overLimit()) result.over_limit = true;
    if (dry_run === false && !result.over_limit) {
      const named = new Set<Id<"conversations">>();
      for (const [agent, sessions] of agents) {
        const told: Id<"conversations">[] | null = await attempt(`telling ${agent}`, () => ctx.runMutation(internal.modelOutageBackfill.tellAgent, { agent, sessions: sessions.map((s) => ({ ...s, again: named.has(s.id) })) }));
        for (const id of told ?? []) named.add(id);
      }
      result.told = named.size;
      const rings = reaches.filter((r) => r.rings).map((r) => r.conversation_id);
      if (only) Object.assign(result, { rung_ids: rings, at: Date.now() });
      for (let i = 0; i < rings.length; i += ROUTED_AT_ONCE) result.rung += (await attempt("ringing a batch of people", () => ctx.runMutation(internal.modelOutageBackfill.tellPeople, { ids: rings.slice(i, i + ROUTED_AT_ONCE) }))) ?? 0;
    }
    result.failed = failed;
    console.log(`modelOutageBackfill tell${dry_run === false ? "" : " (dry run)"}: ${JSON.stringify(result)}`);
    return result;
  },
});
