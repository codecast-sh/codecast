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
//   packages/convex/run.sh modelOutageBackfill:checks '{"since": 1797796260000}'                  # dry run: one step
//   packages/convex/run.sh modelOutageBackfill:checks '{"since": 1797796260000, "dry_run": false}' # schedules, pages itself, and alerts nobody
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
// is. Its dry run counts one step of
// the walk: a page of the new sessions first, then a page of one person's older
// ones at a time. Zero counts with a `next` mean nothing in
// that step, not nothing to do: the following step is `since` plus the latest
// `next`'s fields alone, until it comes back null.
//
// `tell` runs once the checks have. It takes only the sessions created since
// `since`. It judges the ones `checks` left, then takes those that still wait on
// the ask their verdict found, routes each by the
// live rules, and sends an agent one message naming all of its sessions,
// however many. A wait no agent can hear goes to its people through the live
// needs-input check, which folds a person's alerts into one an hour unless they
// turned that off. The dry run names each listener with the most it could hear,
// counting a session not judged yet as if it asked something.
// A session is told once, so a second run names only what is new; leave an
// hour between two.
//
// Idempotent: a session with a title pass behind it (a subtitle) is skipped,
// and the settle classifier spends nothing when its verdict is current.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "./functions";
import { formatScheduledTask, isClosedSession, isSettleVerdictCurrent } from "@codecast/shared/contracts";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { CHEAP_MODEL } from "./lib/anthropic";
import { worstCaseCost } from "./lib/teamBudget";
import { escalateWait, inboxOwnersOf, waitAudienceOf } from "./lib/inboxOwners";
import { ownedWaitAdvice } from "./lib/agentOwnerWaits";
import { findRoleEventTrigger, ROLE_NEEDS_INPUT_SPEC } from "./lib/orgRoutine";
import { waitEpisode, type RoutedWait } from "./lib/roleRouteUp";
import { vendorRefusalFor } from "./lib/vendorGuard";
import { placedNeedsInput, refutedDone, routeSettledAsk, settleCheckRefusal } from "./idleSummary";
import { distinctShortRef } from "./conversationSessionLookup";
import { enqueuePendingMessage } from "./pendingMessages";
import { listSessionPartyIds } from "./sessionOwners";
import type { TitlePass } from "./titleGeneration";

const PAGE = 200;
/** Model calls a second this sweep schedules, kept well under the account's rate limit. */
const PER_SECOND = 4;
/** Users one pass looks through for the next one with activity in the window. */
const USERS = 100;
/** Model calls made at once. */
const CALLS_AT_ONCE = 8;
/** An action hands over to the next after this long, checked between groups, well inside Convex's ten minutes. */
const TITLES_RUN_MS = 4 * 60_000;
export const TITLES_CAP_USD = 5;
/** The most one title can cost: a prompt far above titleRequest's own limits, and every output token. */
export const TITLE_WORST_USD = worstCaseCost(CHEAP_MODEL, 40_000, 400);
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

export const checks = internalMutation({
  args: {
    since: v.number(),
    dry_run: v.optional(v.boolean()),
    /** Checks already scheduled by earlier pages, so the stagger continues across pages. */
    offset: v.optional(v.number()),
    ...stepArgs,
  },
  handler: async (ctx, { since, dry_run, offset: start, ...step }): Promise<{ scanned: number; settles: number; next: Step | null }> => {
    const dryRun = dry_run !== false;
    const { rows, scanned, next } = await walkStep(ctx, since, step);
    const due = rows.filter(needsSettle);
    // A dry run reads one step and reports; the real run walks the window.
    if (!dryRun) {
      let offset = start ?? 0;
      for (const conv of due) await ctx.scheduler.runAfter((offset++ / PER_SECOND) * 1000, internal.idleSummary.classifySettle, { conversation_id: conv._id, silent: true });
      if (next) await ctx.scheduler.runAfter(0, internal.modelOutageBackfill.checks, { since, dry_run: false, offset, ...next });
    }
    return { scanned, settles: due.length, next };
  },
});

/** One step's sessions that need a title. A read: a page holds rows people are working in, and a write to them could conflict and end the sweep. */
export const titlesDue = internalQuery({
  args: { since: v.number(), ...stepArgs },
  handler: async (ctx, { since, ...step }): Promise<{ ids: Id<"conversations">[]; scanned: number; next: Step | null }> => {
    const { rows, scanned, next } = await walkStep(ctx, since, step);
    return { ids: rows.filter(needsTitle).map((c) => c._id), scanned, next };
  },
});

const totals = v.object({ scanned: v.number(), due: v.number(), answered: v.number(), unanswered: v.number(), cost_usd: v.number() });
type Totals = typeof totals.type;
type TitlesResult = Totals & { ended: "done" | "cap" | "refused" | "failed" | "continues" };

export const titles = internalAction({
  args: { since: v.number(), dry_run: v.optional(v.boolean()), cap_usd: v.optional(v.number()), so_far: v.optional(totals), pending: v.optional(v.array(v.id("conversations"))), last: v.optional(v.boolean()), ...stepArgs },
  handler: async (ctx, { since, dry_run, cap_usd, so_far, pending, last, ...first }): Promise<TitlesResult> => {
    const dryRun = dry_run !== false;
    const cap = cap_usd ?? TITLES_CAP_USD;
    const started = Date.now();
    const t: Totals = so_far ?? { scanned: 0, due: 0, answered: 0, unanswered: 0, cost_usd: 0 };
    const end = (ended: TitlesResult["ended"]): TitlesResult => {
      console.log(`modelOutageBackfill titles${dryRun ? " (dry run)" : ""} ${ended}: ${JSON.stringify(t)}`);
      return { ...t, ended };
    };
    // `queue` holds the sessions a page found and nobody has asked about yet; `step` is where the walk goes once it is empty.
    let queue: Id<"conversations">[] = pending ?? [];
    let step: Step | null = last ? null : first;
    let refused = 0;
    while (queue.length || step) {
      if (Date.now() - started > TITLES_RUN_MS) {
        await ctx.scheduler.runAfter(0, internal.modelOutageBackfill.titles, { since, dry_run: dryRun, cap_usd: cap, so_far: t, pending: queue, ...(step ?? { last: true }) });
        return end("continues");
      }
      if (!queue.length) {
        let page: { ids: Id<"conversations">[]; scanned: number; next: Step | null };
        try {
          page = await ctx.runQuery(internal.modelOutageBackfill.titlesDue, { since, ...step });
        } catch (error) {
          console.error("modelOutageBackfill titles: a page failed:", error);
          return end("failed");
        }
        t.scanned += page.scanned;
        t.due += page.ids.length;
        step = page.next;
        if (!dryRun) queue = page.ids;
        continue;
      }
      const ids = queue.slice(0, CALLS_AT_ONCE);
      if (t.cost_usd + ids.length * TITLE_WORST_USD > cap) return end("cap");
      queue = queue.slice(CALLS_AT_ONCE);
      // A pass that throws costs its own title and no other. What it spent is
      // unknown, so it counts at the worst.
      const passes = await Promise.all(ids.map(async (conversation_id): Promise<TitlePass & { threw?: true }> => {
        try {
          const pass: TitlePass = await ctx.runAction(internal.titleGeneration.generateTitle, { conversation_id, skip_classifier: true });
          // Our own refusal to send a regulated team's content is not the provider's: nothing was asked.
          if (pass.answered === false && (await vendorRefusalFor(ctx, { conversationId: conversation_id }, "anthropic"))) pass.answered = null;
          return pass;
        } catch (error) {
          console.error(`modelOutageBackfill titles: ${conversation_id} failed:`, error);
          return { cost_usd: TITLE_WORST_USD, answered: false, threw: true };
        }
      }));
      for (const pass of passes) {
        t.cost_usd += pass.cost_usd;
        if (pass.answered) t.answered++;
        else if (pass.answered === false) t.unanswered++;
      }
      if (passes.some((pass) => pass.answered)) refused = 0;
      else if (passes.some((pass) => pass.answered === false && !pass.threw)) refused++;
      if (refused >= REFUSED_GROUPS) return end("refused");
    }
    return end("done");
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

type Reach = { conversation_id: Id<"conversations">; episode: string; agents: Via[]; rings: boolean; unjudged: boolean; people: Id<"users">[] };

export const waitsPage = internalQuery({
  args: { since: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { since, cursor }): Promise<{ ids: Id<"conversations">[]; cursor: string | null }> => {
    const page = await ctx.db.query("conversations").withIndex("by_creation_time", (q) => q.gte("_creationTime", since)).paginate({ cursor, numItems: PAGE });
    const ids = page.page.filter((c) => stillAsks(c) || needsSettle(c)).map((c) => c._id);
    return { ids, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const reachOf = internalQuery({
  args: { ids: v.array(v.id("conversations")) },
  handler: async (ctx, { ids }): Promise<Reach[]> => {
    const out: Reach[] = [];
    for (const id of ids) {
      const conv = await ctx.db.get(id);
      const reach = await askReach(ctx, conv);
      if (!conv || !reach || (!reach.agents.length && !reach.rings)) continue;
      const audience = reach.rings ? await waitAudienceOf(ctx, conv, { agentReachable: false }) : null;
      const people = !reach.rings ? [] : audience ? audience.people : [conv.user_id, ...(conv.owner_user_id ? [conv.owner_user_id] : []), ...(await listSessionPartyIds(ctx, id))];
      out.push({ conversation_id: id, episode: waitEpisode(conv), agents: reach.agents, rings: reach.rings, unjudged: reach.unjudged, people: [...new Set(people.map(String))] as Id<"users">[] });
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

type TellResult = { waiting: number; unjudged: number; agents: Record<string, number>; people: Record<string, number>; told: number; rung: number; failed: number };

export const tell = internalAction({
  args: { since: v.number(), dry_run: v.optional(v.boolean()) },
  handler: async (ctx, { since, dry_run }): Promise<TellResult> => {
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
    const route = async (): Promise<Reach[]> => {
      const out: Reach[] = [];
      for (let i = 0; i < found.length; i += ROUTED_AT_ONCE) {
        const some: Reach[] = await ctx.runQuery(internal.modelOutageBackfill.reachOf, { ids: found.slice(i, i + ROUTED_AT_ONCE) });
        out.push(...some);
      }
      return out;
    };
    let reaches = await route();
    const unjudged = reaches.filter((r) => r.unjudged).map((r) => r.conversation_id);
    if (dry_run === false && unjudged.length) {
      for (let i = 0; i < unjudged.length; i += CALLS_AT_ONCE) {
        await Promise.all(unjudged.slice(i, i + CALLS_AT_ONCE).map((conversation_id) => attempt(`judging ${conversation_id}`, () => ctx.runAction(internal.idleSummary.generateIdleSummary, { conversation_id, silent: true }))));
      }
      // One the model did not answer for is still unjudged, so it is told about by nobody: a later run asks again.
      reaches = (await route()).filter((r) => !r.unjudged);
    }
    const agents = new Map<Id<"conversations">, Array<{ id: Id<"conversations">; episode: string; as: Via["as"] }>>();
    const people: Record<string, number> = {};
    for (const r of reaches) {
      for (const { agent, as } of r.agents) agents.set(agent, [...(agents.get(agent) ?? []), { id: r.conversation_id, episode: r.episode, as }]);
      for (const person of r.people) people[person] = (people[person] ?? 0) + 1;
    }
    const result: TellResult = { waiting: reaches.length, unjudged: unjudged.length, agents: Object.fromEntries([...agents].map(([agent, sessions]) => [agent, sessions.length])), people, told: 0, rung: 0, failed: 0 };
    if (dry_run === false) {
      const named = new Set<Id<"conversations">>();
      for (const [agent, sessions] of agents) {
        const told: Id<"conversations">[] | null = await attempt(`telling ${agent}`, () => ctx.runMutation(internal.modelOutageBackfill.tellAgent, { agent, sessions: sessions.map((s) => ({ ...s, again: named.has(s.id) })) }));
        for (const id of told ?? []) named.add(id);
      }
      result.told = named.size;
      const rings = reaches.filter((r) => r.rings).map((r) => r.conversation_id);
      for (let i = 0; i < rings.length; i += ROUTED_AT_ONCE) result.rung += (await attempt("ringing a batch of people", () => ctx.runMutation(internal.modelOutageBackfill.tellPeople, { ids: rings.slice(i, i + ROUTED_AT_ONCE) }))) ?? 0;
    }
    result.failed = failed;
    console.log(`modelOutageBackfill tell${dry_run === false ? "" : " (dry run)"}: ${JSON.stringify(result)}`);
    return result;
  },
});
