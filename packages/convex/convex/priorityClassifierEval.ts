// The per-session classifier for calibration (packages/evals/scripts/
// priorities-measure.ts --classifier).
//
// `evalClassify` replays a window for one person in one workspace against the
// priorities it is handed (the golden set's, seeded), writing nothing. It
// reads the window's sessions through passInputs, oldest first, and does for
// each what live would have done, as live would have seen it then:
//   - a fork, a handoff or a peer (a plain `cast spawn`) whose parent the
//     replay placed takes its parent's placement, with no call
//     (lib/priorityLinks inheritLink); a worker or a workflow's session takes
//     nothing;
//   - else the classifier is asked at each of the person's typed messages and
//     each pin in the window from their first typed message on (live asks
//     only once they typed there: personTyped), in order, until an answer files the session
//     (lib/priorityClassifierHook asksNow), at most ASKS_PER_SESSION, each
//     through sessionFor `asOf` that moment: only what the person typed and
//     the task links made by then, the pin as it stood, its first generated
//     title (live reads the title it has then), and no `serves` hint.
// Only sessions live would ask about (classifierReads) are asked. A placement
// joins its priority in memory, so later sessions see it as an example, as
// they would live. Calls go on codecast's own key. Internal, so staff run it
// (packages/convex/run.sh).

import { isOpenPriority } from "@codecast/shared/contracts/priorities";
import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { nestParentIdOf } from "./ccAccountsShared";
import { asksAgain, classifierPriorities, type ClassifierChoice, type ClassifierSession, type ClassifierTask } from "./lib/priorityClassifier";
import { ASKS_PER_SESSION, classifierReads } from "./lib/priorityClassifierHook";
import type { PassPriority } from "./lib/priorityPass";
import { firstTyped } from "./lib/priorityPassSchedule";
import { LATE_MARGIN_MS, MINUTE, type PassInputs } from "./priorityPassInputs";
import { classifierTasks, classifyOnce, sessionFor } from "./priorityClassifier";

// Codegen catches up on the next push.
const fns = internal as any;

/** Sessions one evalFacts query reads. */
const FACTS_PER_QUERY = 6;

/** The most asks `every_message` makes of one session, and the typed messages it reads to pick them. */
const EVERY_MESSAGE_ASKS = 30;
const TYPED_SCAN = 400;

/** No new chunk (at most 50 sessions, up to two calls each, in turn) starts past this: the action returns `resume` inside Convex's ten minutes. */
const EVAL_CHUNKS_START_WITHIN_MS = 3 * MINUTE;

export type ClassifierEvalState = { cursor_at: number; priorities: PassPriority[] };

/**
 * What live asks about one session, in order: at each of the person's typed messages and each pin, until an answer files it.
 * With `every_message`, an ask at each typed message instead (a cadence to measure, not what live does), with `chars`
 * typed since the previous ask (this one's included). Every replayed ask sees the session's first generated title, the
 * oldest kept: live would see a later title once one is written (sessionFor `asOf`).
 */
export type EvalAsk = { trigger: "title" | "pin" | "message"; at: number; session: ClassifierSession; chars?: number };
/** Keyed by conversation id (a short id is shared by other conversations); in production a short id is its first 7 characters, which the golden labels use. */
export type EvalSession = { id: string; title: string; last_active: number; parent: string | null; asks: EvalAsk[]; truncated?: boolean };

export type ClassifierEvalResult = {
  /** One per session it placed or asked about, oldest first: the asks' choices in order, or the parent it inherited from. */
  placements: Array<{ session: string; title: string; choice: ClassifierChoice | null; asks: Array<{ trigger: string; choice: ClassifierChoice | null; error?: string }>; inherited_from?: string }>;
  /** The handed priorities, holding the sessions placed under them. */
  priorities: PassPriority[];
  /** Every session the window held for this workspace, asked about or not. */
  sessions_read: Array<{ id: string; title: string }>;
  cost_usd: number;
  /** Set when the window is not finished: call again with it as `resume`. */
  resume?: ClassifierEvalState;
};

/**
 * The session a child took its placement from when live created it
 * (lib/priorityLinks inheritLink's callers): a fork (forkConversation, or the
 * daemon's parent message), a handoff, or a peer (a plain `cast spawn`, its
 * spawner's, as spawn createSessionFromCli gives it). A worker (a `cast spawn`
 * subagent, a ship session, a review hand, a Task-tool subagent) and a
 * workflow's session get none.
 */
function inheritsFrom(conv: Doc<"conversations">): string | null {
  if (conv.is_subagent || conv.workflow_run_id || conv.is_workflow_sub || conv.is_workflow_primary) return null;
  if (conv.forked_from) return String(conv.forked_from);
  if (conv.handed_off_from_conversation_id) return String(conv.handed_off_from_conversation_id);
  if (conv.parent_conversation_id && conv.parent_message_uuid) return String(conv.parent_conversation_id);
  // A peer takes its spawner's placement as a first guess. A session that nests under another (nestParentIdOf: a
  // subagent, an agent-team teammate) is no peer, nor is a ship session or review hand that names a spawner without nesting.
  if (conv.spawned_by_conversation_id && !nestParentIdOf(conv) && !conv.ship_target_key && !conv.review_of_task_id && classifierReads(conv)) return String(conv.spawned_by_conversation_id);
  return null;
}

/**
 * The window's sessions as live would treat them: each one live asks about,
 * with its asks as of their moments (none before the person first typed
 * there), and each one live never asks about (a machine's session) that
 * inherits a placement, with none; each with the session it would inherit
 * from (inheritsFrom). Also the tasks the priorities name. A session with
 * nothing typed or pinned in the window is asked once, at its first activity
 * there, if the person had typed in it by then.
 */
export const evalFacts = internalQuery({
  args: {
    workspace: v.string(),
    /** The conversations passInputs read (PassInputs conversations), each with its first activity in the window. */
    sessions: v.array(v.object({ conversation_id: v.id("conversations"), first_at: v.number() })),
    tasks: v.array(v.string()),
    /** An ask at each typed message from the session's first activity to `until`, at most EVERY_MESSAGE_ASKS a session, evenly spread (priorities-measure --cadence). */
    every_message: v.optional(v.boolean()),
    /** The window's end, which bounds `every_message`'s asks. */
    until: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ sessions: EvalSession[]; tasks: ClassifierTask[] }> => {
    const sessions: EvalSession[] = [];
    for (const { conversation_id, first_at } of args.sessions) {
      const conv = await ctx.db.get(conversation_id);
      if (!conv) continue;
      const parent = inheritsFrom(conv);
      // One live never asks about can still inherit its placement at creation: read with no asks, so the replay only inherits.
      if (!classifierReads(conv)) {
        if (parent) sessions.push({ id: String(conv._id), title: conv.title ?? "", last_active: first_at, parent, asks: [] });
        continue;
      }
      // What the person typed in the window (the per-send log the live classifier reads), a picked card option aside.
      const until = args.until ?? Number.MAX_SAFE_INTEGER;
      const sends: Doc<"user_sends">[] = (await ctx.db
        .query("user_sends")
        .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id).gte("timestamp", first_at).lte("timestamp", until))
        .take(TYPED_SCAN))
        .filter((m: Doc<"user_sends">) => !m.decision?.picked);
      const truncated = sends.length === TYPED_SCAN ? { truncated: true } : {};
      // Live asks only once the owner typed there (askClassifier personTyped): no moment before their first typed message.
      const typedAt = await firstTyped(ctx, conv, until);
      if (typedAt === null) {
        if (parent) sessions.push({ id: String(conv._id), title: conv.title ?? "", last_active: first_at, parent, asks: [] });
        continue;
      }
      const read = (trigger: EvalAsk["trigger"], at: number, chars?: number): Promise<EvalAsk> =>
        sessionFor(ctx, conv, args.workspace, { at, pin: trigger !== "title" }).then((session) => ({ trigger, at, session, ...(chars === undefined ? {} : { chars }) }));
      const asks: EvalAsk[] = [];
      if (args.every_message) {
        const step = Math.max(1, Math.ceil(sends.length / EVERY_MESSAGE_ASKS));
        let chars = 0;
        for (const [i, m] of sends.entries()) {
          chars += m.text.length;
          if (i % step) continue;
          asks.push(await read("message", m.timestamp, chars));
          chars = 0;
        }
      } else {
        // Live's moments (lib/priorityClassifierHook): each typed message and each pin, in order; the replay reads them until the first filing.
        const pins: Doc<"thread_state_events">[] = await ctx.db
          .query("thread_state_events")
          .withIndex("by_conversation_at", (q) => q.eq("conversation_id", conv._id).gte("at", first_at).lte("at", until))
          .take(ASKS_PER_SESSION);
        const moments = [...sends.map((m) => ({ trigger: "message" as const, at: m.timestamp })), ...pins.map((p) => ({ trigger: "pin" as const, at: p.at }))]
          .filter((m) => m.at >= typedAt)
          .sort((a, b) => a.at - b.at)
          .slice(0, ASKS_PER_SESSION);
        for (const m of moments) asks.push(await read(m.trigger, m.at));
      }
      // Nothing typed or pinned in the window: asked once at its first activity, under the title it has, if they had typed there by then.
      if (!asks.length && typedAt <= first_at) asks.push(await read("title", first_at));
      sessions.push({ id: String(conv._id), title: conv.title ?? "", last_active: first_at, parent, asks, ...truncated });
    }
    return { sessions, tasks: [...(await classifierTasks(ctx, args.tasks, args.workspace)).values()] };
  },
});

/** The classifier over [window_start, window_end] for one person in one workspace, against `priorities`, written nowhere. `model` tries another tier. */
export const evalClassify = internalAction({
  args: { user_id: v.id("users"), workspace: v.string(), window_start: v.number(), window_end: v.number(), priorities: v.optional(v.any()), model: v.optional(v.string()), resume: v.optional(v.any()) },
  handler: async (ctx, args): Promise<ClassifierEvalResult> => {
    const started = Date.now();
    const now = Math.min(args.window_end + LATE_MARGIN_MS, started);
    let state: ClassifierEvalState = (args.resume as ClassifierEvalState | undefined) ?? { cursor_at: args.window_start, priorities: (args.priorities as PassPriority[] | undefined) ?? [] };
    const result: ClassifierEvalResult = { placements: [], priorities: state.priorities, sessions_read: [], cost_usd: 0 };
    const taskIds = [...new Set(state.priorities.flatMap((p) => p.tasks.map((t) => t.short_id)))];
    let tasks: Map<string, ClassifierTask> | null = null;
    const placementOf = (session: string) => {
      for (const p of state.priorities) for (const s of p.sessions) if (s.id === session) return { priority: p.short_id };
      return null;
    };
    for (;;) {
      if (result.sessions_read.length && Date.now() - started > EVAL_CHUNKS_START_WITHIN_MS) return { ...result, priorities: state.priorities, resume: state };
      const read: PassInputs = await ctx.runQuery(fns.priorityPassInputs.passInputs, { user_id: args.user_id, workspace: args.workspace, now, window_start: state.cursor_at });
      const firstAt = (s: PassInputs["input"]["sessions"][number]) => Math.min(...[...s.typed, ...s.pin_events].map((r) => r.at), s.last_active);
      // A few sessions a query: each may carry up to ASKS_PER_SESSION reads, and a query has a read limit.
      const wanted = read.input.sessions.filter((s) => s.kind !== "role").map((s) => ({ conversation_id: read.conversations[s.id]!, first_at: firstAt(s) }));
      const facts: { sessions: EvalSession[]; tasks: ClassifierTask[] } = { sessions: [], tasks: [] };
      for (let i = 0; i < Math.max(wanted.length, 1); i += FACTS_PER_QUERY) {
        const part: { sessions: EvalSession[]; tasks: ClassifierTask[] } = await ctx.runQuery(fns.priorityClassifierEval.evalFacts, {
          workspace: args.workspace,
          sessions: wanted.slice(i, i + FACTS_PER_QUERY),
          tasks: tasks || facts.tasks.length ? [] : taskIds,
          until: now,
        });
        facts.sessions.push(...part.sessions);
        if (!facts.tasks.length) facts.tasks = part.tasks;
      }
      tasks ??= new Map(facts.tasks.map((t) => [t.short_id, t]));
      result.sessions_read.push(...read.input.sessions.map((s) => ({ id: String(read.conversations[s.id] ?? s.id), title: s.title })));
      // One at a time, as live: each session sees the ones placed before it.
      for (const s of facts.sessions) {
        const inherited = s.parent ? placementOf(s.parent) : null;
        let choice: ClassifierChoice | null = inherited;
        const asks: ClassifierEvalResult["placements"][number]["asks"] = [];
        if (!inherited) {
          for (const ask of s.asks) {
            // Asked again after "new" or a failed call, as live (asksAgain).
            if (!asksAgain(choice)) break;
            const priorities = classifierPriorities(state.priorities.filter(isOpenPriority), tasks);
            const reply = await classifyOnce(ctx, { person: read.input.person, priorities, session: ask.session }, args.workspace, false, args.model);
            result.cost_usd += reply.cost_usd;
            choice = reply.choice;
            asks.push({ trigger: ask.trigger, choice, ...(reply.error ? { error: reply.error } : {}) });
          }
        }
        // A session live never asks about, whose parent the replay left unplaced, inherits nothing: it is no placement.
        if (!inherited && !s.asks.length) continue;
        result.placements.push({ session: s.id, title: s.title, choice, asks, ...(inherited ? { inherited_from: s.parent! } : {}) });
        if (!choice || choice === "new") continue;
        state.priorities.find((x) => x.short_id === choice.priority)?.sessions.unshift({ id: s.id, title: s.title, last_active: s.last_active });
      }
      if (!read.more || read.read_to <= state.cursor_at) return { ...result, priorities: state.priorities };
      state = { ...state, cursor_at: read.read_to };
    }
  },
});
