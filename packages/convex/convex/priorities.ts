// Priorities (shared/contracts/priorities.ts): the reads behind /priorities,
// the pin line and `cast priorities`, and the person's own controls over them.
//
// Access follows the workspace's sharing settings (lib/priorityAccess.ts): a
// priority is readable by its owner, and by a teammate holding its `workspace`
// key only while the owner lists their sessions to that team, or while the
// teammate can read the call it was pulled from (`from_call`) and neither a
// pass nor its session has written it yet (`written_at` 0); nothing is
// readable, writable or run while the `priorities` feature is off there. Only the owner
// changes a priority (a member of its workspace may create one for them or add
// a task to it, priorityCreate.ts), and every change marks its field set by
// the person, so the pass (lib/priorityPass.ts, priorityPassRun applyPlan)
// never overrides it: a placed rank; its title; set aside, done and merge; a
// session's move and "not this". Corrections are the person's words to the
// pass, read by every later pass until deleted.

import { v, type ObjectType, type PropertyValidators } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import { accessStampFromDoc, authorizedFor, heldKeysFor, parseWorkspaceKey } from "./lib/accessKeys";
import { callNames } from "./lib/callSpeakers";
import { teamFeatureOffMessage } from "./lib/teamFeatureGuard";
import { FEATURE, featureCheck, readerFor, type Reader } from "./lib/priorityAccess";
import { hasOkRun, runBlocker } from "./priorityPassRun";
import { goalChanged, nextAt, parseEstimate, readProgress, recordEstimate, recordGoalChange } from "./lib/priorityProgress";
import { CALL_LINE_WINDOW_MS, GOAL_BRIEF_MAX, MILESTONES_GONE, type PriorityProgress, type PriorityCallLine, type PriorityDetail, type PriorityHistory, type PriorityList, type PriorityPinLine } from "@codecast/shared/contracts/priorities";
import type { Doc, Id } from "./_generated/dataModel";
import { OPEN_STATUSES, type Priority, type Result, cliWorkspace, criticalCounts, isOwner, listFor, owned, showFor, tokenUser } from "./priorityRead";
import { positionOf } from "./lib/priorityGroup";
import { hiddenSessions, sessionLeftOut } from "./lib/searchSelf";
import { historyFor } from "./priorityHistory";
import { passOn, prioritiesOn } from "./lib/priorityPassSchedule";
import { doCreate, doWebCreate, typedOrigin } from "./priorityCreate";
import { doPass, takersOf, type PriorityTakers } from "./priorityHandoff";
import { createWorkContext } from "./data";
import { fromCallWorkspace } from "./callReads";
import { canReadCall } from "./lib/callReadAccess";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { callWait, listenerReads, listenerRun } from "./priorityListener";
import { passReadsCall } from "./priorityCallReads";
import { passTiming } from "./priorityPassSweep";
import { doArchive, doCorrect, doCorrectionDelete, doMerge, doMove, doPriorityDone, doRetitle, doSessionMove, doSessionNotThis, doSetAside, doSnooze, doTaskMove, doUndoPriorityDone, doCheck } from "./priorityWrite";
import { refsOf } from "./lib/priorityRefs";
import { linkWork, unlinkWork } from "./lib/priorityLinks";
import { findConversationByAnyRef, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { markNotesSeen, sessionFieldsFor, tellPriority } from "./prioritySessions";
import { inRollout, prioritySessionsOn } from "./lib/prioritySessionGate";
import { actingPersonOf } from "./lib/userSend";
import { priorityOfNest, priorityOfOwnSession } from "./lib/prioritySessionRow";

function orThrow<T>(res: Result<T>): T {
  if (res && typeof res === "object" && "error" in res) throw new Error(res.error);
  return res as T;
}

const statusArg = v.optional(v.union(v.literal("active"), v.literal("evaluating"), v.literal("done"), v.literal("quiet"), v.literal("set_aside"), v.literal("merged")));
const setByArg = v.union(v.literal("pass"), v.literal("person"), v.literal("session"));
/** What a person's done replaced (shared/contracts/priorities PriorDone). */
const priorDoneArg = v.object({
  status: v.union(v.literal("active"), v.literal("evaluating"), v.literal("quiet"), v.literal("set_aside")),
  status_set_by: v.optional(setByArg),
  person_pos: v.optional(v.number()),
  ai_rank: v.optional(v.number()),
  snoozed_until: v.optional(v.number()),
});
const cliScope = { team_id: v.optional(v.id("teams")), personal: v.optional(v.boolean()) };

// ── Web (signed-in user) ─────────────────────────────────────────────────

export const list = query({
  args: { workspace: v.optional(v.string()), status: statusArg, all: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<PriorityList | null> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    return listFor(ctx, viewer, args);
  },
});

/**
 * When the viewer's pass in one workspace runs (the header's behind chip and
 * next pass, beside a list of every workspace): its own small subscription,
 * so switching workspace never re-runs the list. Nothing for a workspace the
 * viewer does not hold.
 */
export const timing = query({
  args: { workspace: v.string() },
  handler: async (ctx, { workspace }): Promise<{ behind_by_ms: number | null; next_pass_at: number | null } | null> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    if (!(await readerFor(ctx, viewer)).held.has(workspace)) return { behind_by_ms: null, next_pass_at: null };
    return passTiming(ctx, viewer, workspace, Date.now());
  },
});

/** The most calls one callsWaiting answers for: a fortnight of a team's calls. */
const WAITING_CALLS = 60;
/** The most people on one call it answers for, as many as a landed summary acts for (lib/priorityAfterCall). */
const WAITING_PEOPLE = 16;

/** The people a call counts as in: who spoke, was filmed, or started it (priorityCallReads passReadsCall). */
const callPeople = (t: Doc<"transcripts">): string[] =>
  [...new Set([...(t.participants ?? []).map((p) => String(p.id)), ...(t.recorded_people ?? []).map(String), String(t.started_by)])].slice(0, WAITING_PEOPLE);

/**
 * Which people each named call is still on its way to, in one workspace (the
 * calls board's "Allocating priorities"): by call id, each such person's user
 * id and until when (priorityListener callWait; a time far off when nothing
 * but a row changing ends it). Only calls of that workspace the viewer may
 * read; nothing for a workspace they do not hold, or where priorities are off.
 */
export const callsWaiting = query({
  args: { workspace: v.string(), transcript_ids: v.array(v.string()) },
  handler: async (ctx, { workspace, transcript_ids }): Promise<Record<string, Record<string, number>>> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer || !(await readerFor(ctx, viewer)).held.has(workspace) || !(await prioritiesOn(ctx, workspace))) return {};
    const vis = sessionVisibility(ctx);
    const out: Record<string, Record<string, number>> = {};
    for (const ref of [...new Set(transcript_ids)].slice(0, WAITING_CALLS)) {
      const id = ctx.db.normalizeId("transcripts", ref);
      const t: Doc<"transcripts"> | null = id ? await ctx.db.get(id) : null;
      if (!t || `team:${t.team_id}` !== workspace || !(await canReadCall(ctx, viewer, t))) continue;
      for (const person of callPeople(t)) {
        const user = ctx.db.normalizeId("users", person);
        const until = user ? await callWait(ctx, vis, user, t) : null;
        if (until !== null) (out[ref] ??= {})[person] = until;
      }
    }
    return out;
  },
});

/**
 * Deploy aid: open web tabs from before callsWaiting still subscribe to this.
 * It answers nothing, so their board shows no spinner until they reload.
 * Delete once those tabs have reloaded (ct-111490 follow-up).
 */
export const passReadTo = query({
  args: { workspace: v.string(), user_ids: v.array(v.string()) },
  handler: async (): Promise<Record<string, number>> => ({}),
});

/** The most of a team's recent calls the live line looks through. */
const LINE_CALLS = 30;

/**
 * The viewer's newest call that ended in the last CALL_LINE_WINDOW_MS whose
 * summary feeds their priorities (the listener reads it for them, or their
 * pass does), for the /priorities live line: until when it is still on its
 * way (callWait), and what the listener did with it once its run is ok.
 */
export const callLine = query({
  args: {},
  handler: async (ctx): Promise<PriorityCallLine | null> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    const now = Date.now();
    const vis = sessionVisibility(ctx);
    const calls: Doc<"transcripts">[] = [];
    for (const key of (await readerFor(ctx, viewer)).held) {
      const ws = parseWorkspaceKey(key);
      if (ws?.type !== "team" || !(await prioritiesOn(ctx, key))) continue;
      // A call that ended in the window started at most a day before it.
      const recent: Doc<"transcripts">[] = await ctx.db
        .query("transcripts")
        .withIndex("by_team_started", (q: any) => q.eq("team_id", ws.teamId).gte("started_at", now - CALL_LINE_WINDOW_MS - 24 * 3600_000))
        .order("desc")
        .take(LINE_CALLS);
      calls.push(...recent.filter((t) => t.status === "ended" && now - (t.ended_at ?? t.started_at) <= CALL_LINE_WINDOW_MS && callPeople(t).includes(String(viewer))));
    }
    calls.sort((a, b) => (b.ended_at ?? b.started_at) - (a.ended_at ?? a.started_at));
    for (const t of calls) {
      if (t.summary_status !== "pending" && !(t.summary_status === "done" && (t.summary?.trim() || t.action_items?.length))) continue;
      const listener = await listenerReads(ctx, viewer, t);
      if (listener === "skips") continue;
      if (listener === "off" && !((await passOn(ctx, viewer, `team:${t.team_id}`)) && (await passReadsCall(ctx, vis, viewer, t)))) continue;
      const run = listener === "reads" ? await listenerRun(ctx, viewer, t._id) : null;
      return {
        call: { _id: String(t._id), short_id: t.short_id, title: t.title, room_key: t.room_key, started_at: t.started_at, participants: (await callNames(ctx, t, [])).people(), team_id: String(t.team_id) },
        ended_at: t.ended_at ?? t.started_at,
        until: await callWait(ctx, vis, viewer, t, run),
        heard: run?.status === "ok" && run.listened ? run.listened : null,
      };
    }
    return null;
  },
});

export const show = query({
  args: { short_id: v.string() },
  handler: async (ctx, { short_id }): Promise<PriorityDetail | null> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    const res = await showFor(ctx, viewer, short_id);
    return "error" in res ? null : res;
  },
});

export const history = query({
  args: { days: v.optional(v.number()), workspace: v.optional(v.string()), tz_offset_minutes: v.optional(v.number()) },
  handler: async (ctx, args): Promise<PriorityHistory> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return { days: [], lanes: [] };
    return historyFor(ctx, viewer, args);
  },
});

/**
 * The line under a mapped session's pinned state: for the priority's owner,
 * and for a teammate holding its workspace key when this open session is
 * listed to that team and the priority needs no rewrite (summary level is
 * enough: the line names the priority, not the transcript). Access judges
 * the open session alone: one conversation read, one priority read, the
 * owner's membership. Its position reads the owner's active priorities, and
 * for a teammate which of them they can read (positionOf), so the line, the
 * list and the page give one number.
 */
export const pinLine = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }): Promise<PriorityPinLine | null> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    const conv = await ctx.db.get(conversation_id);
    if (!conv?.priority_id) return null;
    const p = await ctx.db.get(conv.priority_id);
    if (!p || p.status === "merged") return null;
    const r = await readerFor(ctx, viewer);
    // A session not listed to the viewer (a teammate's Start made private) never names its priority.
    if (String(conv.user_id) !== String(viewer) && !(await r.listed(conv))) return null;
    // The open session is judged when it is the owner's, listed to the team that holds the priority; a teammate's session on it (a Start) never opens it: the priority must be readable (Reader.canRead).
    if (String(p.user_id) !== String(viewer)) {
      const ws = parseWorkspaceKey(p.workspace);
      if (p.needs_rewrite || ws?.type !== "team" || !authorizedFor(accessStampFromDoc("priorities", p), String(viewer), r.held)) return null;
      if (!(String(conv.user_id) === String(p.user_id) ? await r.vis.listedTo(conv, ws.teamId) : await r.canRead(p))) return null;
    }
    if (!(await featureCheck(ctx)(p.workspace))) return null;
    return { short_id: p.short_id, title: p.title, rank: await positionOf(ctx, r, p), ...criticalCounts(p), plan_id: p.plan_id ? String(p.plan_id) : null };
  },
});

async function authed(ctx: any): Promise<Id<"users">> {
  const viewer = await getAuthUserId(ctx);
  if (!viewer) throw new Error("Not signed in");
  return viewer;
}

export const moveTo = mutation({
  args: { short_id: v.string(), to: v.number() },
  handler: async (ctx, args) => orThrow(await doMove(ctx, await authed(ctx), args.short_id, args.to)),
});

export const moveUp = mutation({
  args: { short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doMove(ctx, await authed(ctx), args.short_id, "up")),
});

export const moveDown = mutation({
  args: { short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doMove(ctx, await authed(ctx), args.short_id, "down")),
});

export const renameTitle = mutation({
  args: { short_id: v.string(), title: v.string() },
  handler: async (ctx, args) => orThrow(await doRetitle(ctx, await authed(ctx), args.short_id, args.title)),
});

export const markDone = mutation({
  args: { short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doPriorityDone(ctx, await authed(ctx), args.short_id)),
});

/** The undo of the person's own Mark done: back to the status and place it had. */
export const undoDone = mutation({
  args: { short_id: v.string(), prior: priorDoneArg },
  handler: async (ctx, args) => orThrow(await doUndoPriorityDone(ctx, await authed(ctx), args.short_id, args.prior)),
});

export const merge = mutation({
  args: { short_id: v.string(), into: v.string() },
  handler: async (ctx, args) => orThrow(await doMerge(ctx, await authed(ctx), args.short_id, args.into)),
});

/** Whom the viewer may pass one of their priorities to (priorityHandoff takersOf); the web reads it while its Pass to… is open. */
export const takers = query({
  args: { short_id: v.string() },
  handler: async (ctx, args): Promise<PriorityTakers | null> => {
    const viewer = await getAuthUserId(ctx);
    return viewer ? takersOf(ctx, viewer, args.short_id) : null;
  },
});

/** One of the viewer's priorities to a teammate (a user id), with the sessions and open tasks they hold on it (priorityHandoff doPass). */
export const pass = mutation({
  args: { short_id: v.string(), to: v.string() },
  handler: async (ctx, args) => orThrow(await doPass(ctx, await authed(ctx), args.short_id, args.to)),
});

// `step_key` is ignored: a running web client still sends it (pl-1199 follow-up: drop the arg once none does).
export const moveSession = mutation({
  args: { session: v.string(), short_id: v.string(), step_key: v.optional(v.string()) },
  handler: async (ctx, args) => orThrow(await doSessionMove(ctx, await authed(ctx), args.session, args.short_id)),
});

/** A task onto one of the viewer's priorities, and off their others (doTaskMove). */
export const moveTask = mutation({
  args: { task: v.string(), short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doTaskMove(ctx, await authed(ctx), args.task, args.short_id)),
});

/** The web's New priority (dispatch createPriority, which drops the web's paint-only `from`): one of the viewer's own, from a task or a call's action item; a re-driven send with the same client key finds the row it made (doWebCreate). */
export const create = mutation({
  args: { workspace: v.string(), title: v.string(), client_key: v.string(), task: v.optional(v.string()), from_call: v.optional(v.string()), call_item: v.optional(v.string()) },
  handler: async (ctx, args) => orThrow(await doWebCreate(ctx, await authed(ctx), args)),
});

export const sessionNotThis = mutation({
  args: { session: v.string() },
  handler: async (ctx, args) => orThrow(await doSessionNotThis(ctx, await authed(ctx), args.session)),
});

// `step_key` is ignored, as for moveSession.
export const correct = mutation({
  args: { short_id: v.string(), text: v.string(), step_key: v.optional(v.string()), client_key: v.optional(v.string()) },
  handler: async (ctx, args) => orThrow(await doCorrect(ctx, await authed(ctx), args.short_id, args.text, args.client_key)),
});

export const deleteCorrection = mutation({
  args: { correction_id: v.string() },
  handler: async (ctx, args) => orThrow(await doCorrectionDelete(ctx, await authed(ctx), args.correction_id)),
});

export const setAside = mutation({
  args: { short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doSetAside(ctx, await authed(ctx), args.short_id, true)),
});

export const restore = mutation({
  args: { short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doSetAside(ctx, await authed(ctx), args.short_id, false)),
});

/** Close: done, unfinished (an ✕ in the Completed timeline). */
export const close = mutation({
  args: { short_id: v.string() },
  handler: async (ctx, args) => orThrow(await doPriorityDone(ctx, await authed(ctx), args.short_id, true)),
});

/** Snooze until a time (ms); null wakes it now. */
export const snooze = mutation({
  args: { short_id: v.string(), until: v.union(v.number(), v.null()) },
  handler: async (ctx, args) => orThrow(await doSnooze(ctx, await authed(ctx), args.short_id, args.until)),
});

/** Hide a done priority from the Completed timeline (or show it again). */
export const archive = mutation({
  args: { short_id: v.string(), archived: v.boolean() },
  handler: async (ctx, args) => orThrow(await doArchive(ctx, await authed(ctx), args.short_id, args.archived)),
});

// ── CLI (api token) ──────────────────────────────────────────────────────

// `open`: the open ones, active then evaluating (`cast priorities ls`'s default).
export const cliList = query({
  args: { api_token: v.string(), status: statusArg, open: v.optional(v.boolean()), all: v.optional(v.boolean()), ...cliScope, ...hiddenSessions },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    return await listFor(ctx, viewer, { workspace: cliWorkspace(viewer, args), status: args.status, ...(args.open ? { statuses: OPEN_STATUSES } : {}), all: args.all, leftOut: sessionLeftOut(args) });
  },
});

export const cliShow = query({
  args: { api_token: v.string(), short_id: v.string(), ...hiddenSessions },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    const detail = await showFor(ctx, viewer, args.short_id, sessionLeftOut(args));
    if ("error" in detail) return detail;
    // Its owner, in the rollout, also reads its session, its done condition and the notes since the session last looked.
    const p = await owned(ctx, viewer, args.short_id);
    if ("error" in p || !isOwner(viewer, p) || !(await prioritySessionsOn(ctx, p))) return detail;
    return { ...detail, ...(await sessionFieldsFor(ctx, p, Date.now())) };
  },
});

/**
 * A priority-sessions write through the CLI: its owner's own priority, the owner
 * in the rollout, and the calling session (when the CLI names one) resolved among
 * the owner's own. `own_session` says the caller is the priority's own session.
 * Refused when a teammate is driving the turn in the owner's session: their
 * words are not the owner's (actingPersonOf).
 */
async function sessionWriter(ctx: any, viewer: Id<"users">, shortId: string, conversationRef: string | undefined): Promise<Result<{ p: Priority; caller: Doc<"conversations"> | null; own_session: boolean }>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (!(await prioritySessionsOn(ctx, p))) return { error: `priority sessions are not on for ${p.short_id}` };
  const caller: Doc<"conversations"> | null = conversationRef ? await findConversationByAnyRef(ctx, conversationRef, viewer) : null;
  const own = !!caller && String(caller.user_id) === String(viewer);
  if (own && String(actingPersonOf(caller, viewer)) !== String(viewer)) {
    return { error: `someone else is driving this session's turn; only ${p.short_id}'s owner can write to it, from a turn of their own` };
  }
  return { p, caller: own ? caller : null, own_session: own && String(caller!._id) === String(p.session_id ?? "") };
}

/**
 * The priority the calling session is the own session of, for the verbs any
 * caller may run (rename, done, session move, not-this): the owner's own
 * session, the owner driving its turn, the owner in the rollout; else null.
 * The CLI names the calling session from exact evidence only.
 */
async function callerPriority(ctx: any, viewer: Id<"users">, conversationRef: string | undefined): Promise<Priority | null> {
  const caller: Doc<"conversations"> | null = conversationRef ? await findConversationByAnyRef(ctx, conversationRef, viewer) : null;
  if (!caller || String(caller.user_id) !== String(viewer) || String(actingPersonOf(caller, viewer)) !== String(viewer)) return null;
  const p = await priorityOfOwnSession(ctx, caller);
  return p && (await prioritySessionsOn(ctx, p)) ? p : null;
}

/**
 * A `cast priorities` write verb. The CLI names its calling session from exact
 * evidence only (`conversation_id`); when that is the own session of a priority
 * the write changed (`touched`, the verb's short_id unless it says otherwise),
 * that priority's written_at bumps: its words are the session's from then.
 * The one place a priority session's write is stamped.
 */
function cliWrite<A extends PropertyValidators>(
  args: A,
  write: (ctx: any, viewer: Id<"users">, a: ObjectType<A> & { conversation_id?: string }) => Promise<any>,
  touched: (a: ObjectType<A>, res: any) => Array<string | undefined> = (a: any) => [a.short_id],
) {
  return mutation({
    args: { api_token: v.string(), conversation_id: v.optional(v.string()), ...hiddenSessions, ...args },
    handler: async (ctx: any, a: any) => {
      const viewer = await tokenUser(ctx, a.api_token);
      if (!viewer) return { error: "Unauthorized" };
      const own = await callerPriority(ctx, viewer, a.conversation_id);
      // The priority it answers with leaves out the sessions an agent is not told of (`hides`, lib/noMemory.ts).
      const res = await write(Object.create(ctx, { leftOut: { value: sessionLeftOut(a) } }), viewer, a);
      if (own && !(res && typeof res === "object" && "error" in res) && touched(a, res).some((id) => id?.trim().toLowerCase() === own.short_id)) {
        await ctx.db.patch(own._id, { written_at: Date.now() });
      }
      return res;
    },
  });
}

/**
 * `cast priorities tell <id> "<words>" [--wake]`: a note to the priority's
 * session, from one of its owner's own sessions only; the server stamps where
 * it came from (prioritySessions tellPriority).
 */
export const cliTell = mutation({
  args: { api_token: v.string(), short_id: v.string(), text: v.string(), wake: v.optional(v.boolean()), conversation_id: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    const w = await sessionWriter(ctx, viewer, args.short_id, args.conversation_id);
    if ("error" in w) return w;
    if (!w.caller) return { error: `tell runs from one of your own sessions; this one is not a session of yours codecast knows` };
    return tellPriority(ctx, w.p, { text: args.text, wake: !!args.wake, source: { kind: "session", conversation_id: w.caller._id } });
  },
});

/**
 * After `cast priorities show` from the priority's own session: it has read
 * the notes up to `seen_at` (the newest it was shown), so the next `show`
 * lists only later ones. From any other session it changes nothing.
 */
export const cliNotesSeen = mutation({
  args: { api_token: v.string(), short_id: v.string(), seen_at: v.number(), conversation_id: v.string() },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    const w = await sessionWriter(ctx, viewer, args.short_id, args.conversation_id);
    if ("error" in w) return w;
    if (w.own_session) await markNotesSeen(ctx, w.p, args.seen_at);
    return { short_id: w.p.short_id, marked: w.own_session };
  },
});

/** The longest done condition kept. */
const DONE_WHEN_MAX = 500;

/**
 * `cast priorities set <id> [--done-when "<line>"] [--goal "<line>"]
 * [--progress <pct> --confidence <low|medium|high> --basis "<line>"]`: its done
 * condition (the goal its session judges), the one-line brief of it the list
 * shows, and an estimate of progress toward that condition, by its owner or
 * its priority session. An empty done condition or goal clears it. A changed
 * done condition is a goal event that resets the estimate; one call carrying
 * both writes the change first, so the estimate it carries is the new
 * condition's (lib/priorityProgress).
 */
export const cliSet = cliWrite({
  short_id: v.string(),
  done_when: v.optional(v.string()),
  goal_brief: v.optional(v.string()),
  progress: v.optional(v.number()),
  confidence: v.optional(v.string()),
  basis: v.optional(v.string()),
}, async (ctx, viewer, args) => {
  const w = await sessionWriter(ctx, viewer, args.short_id, args.conversation_id);
  if ("error" in w) return w;
  if (args.done_when === undefined && args.goal_brief === undefined && args.progress === undefined) return { error: "nothing to set (--done-when, --goal, --progress)" };
  const goal_brief = args.goal_brief?.trim();
  if (goal_brief && goal_brief.length > GOAL_BRIEF_MAX) return { error: `a goal brief is one line of at most ${GOAL_BRIEF_MAX} characters; this one is ${goal_brief.length}` };
  const done_when = args.done_when?.trim().slice(0, DONE_WHEN_MAX);
  const est = args.progress === undefined ? null : parseEstimate(args.progress, args.confidence, args.basis);
  if (est && "error" in est) return est;
  if (est && !(done_when ?? w.p.done_when)) return { error: "a progress estimate measures against its done condition, and it has none: set --done-when first" };
  const now = Date.now();
  await ctx.db.patch(w.p._id, {
    ...(done_when !== undefined ? { done_when: done_when || undefined } : {}),
    ...(goal_brief !== undefined ? { goal_brief: goal_brief || undefined } : {}),
    updated_at: now,
  });
  const changed = done_when !== undefined && goalChanged(w.p.done_when, done_when);
  // Each event goes after the newest, so a goal change and the estimate it came with, or two calls in one millisecond, keep their order.
  const [newest] = changed || est ? await readProgress(ctx, w.p, 1) : [];
  let at = nextAt(newest, now);
  if (changed) await recordGoalChange(ctx, w.p, done_when || undefined, at++);
  const progress: PriorityProgress | undefined = est ? await recordEstimate(ctx, w.p, est, at) : undefined;
  return {
    short_id: w.p.short_id,
    ...(done_when !== undefined ? { done_when: done_when || null } : {}),
    ...(goal_brief !== undefined ? { goal_brief: goal_brief || null } : {}),
    // The change reset an estimate that held: the session estimates against the new condition.
    ...(changed ? { goal_changed: true, ...(newest?.kind === "estimate" ? { progress_reset: true } : {}) } : {}),
    ...(progress ? { progress } : {}),
  };
});

/** `cast priorities check <id> --at <when>`: when an evaluating priority's session next checks its done condition, by its owner or its priority session. */
export const cliCheck = cliWrite({ short_id: v.string(), at: v.number() }, async (ctx, viewer, args) => {
  const w = await sessionWriter(ctx, viewer, args.short_id, args.conversation_id);
  if ("error" in w) return w;
  return doCheck(ctx, viewer, args.short_id, args.at);
});

/** `cast priorities link <id> <ct-N|pl-N>` and `unlink`, by its owner or its priority session. */
export const cliLink = cliWrite({ short_id: v.string(), ref: v.string(), unlink: v.optional(v.boolean()) }, async (ctx, viewer, args) => {
  const w = await sessionWriter(ctx, viewer, args.short_id, args.conversation_id);
  if ("error" in w) return w;
  const res = args.unlink ? await unlinkWork(ctx, w.p, args.ref) : await linkWork(ctx, w.p, args.ref);
  if ("error" in res) return res;
  return { short_id: w.p.short_id, ref: args.ref.trim().toLowerCase(), ...res };
});

export const cliHistory = query({
  args: { api_token: v.string(), days: v.optional(v.number()), tz_offset_minutes: v.optional(v.number()), ...cliScope, ...hiddenSessions },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    return historyFor(ctx, viewer, { days: args.days, tz_offset_minutes: args.tz_offset_minutes, workspace: cliWorkspace(viewer, args), leftOut: sessionLeftOut(args) });
  },
});

/**
 * `cast priorities create`: a priority a person names, in the workspace a task
 * filed from the same place lands in (createWorkContext: the named one, else
 * the calling session's team when it is team visible, else the directory
 * rule), so `cast task create --under` it needs no --team either.
 */
export const cliCreate = mutation({
  args: {
    api_token: v.string(),
    title: v.string(),
    summary: v.optional(v.string()),
    owner: v.optional(v.string()),
    from_call: v.optional(v.string()),
    workspace: v.optional(v.union(v.literal("personal"), v.literal("team"))),
    team_id: v.optional(v.id("teams")),
    conversation_id: v.optional(v.string()),
    project_path: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    // A priority pulled from one person's own huddle is theirs (fromCallWorkspace).
    const callWorkspace = await fromCallWorkspace(ctx, viewer, args.from_call);
    const { db } = await createWorkContext(ctx, { userId: viewer, workspace: callWorkspace ?? args.workspace, team_id: callWorkspace ? undefined : args.team_id, project_path: args.project_path, conversation_id: args.conversation_id });
    const origin = await typedOrigin(ctx, viewer, args.conversation_id);
    return doCreate(ctx, viewer, { workspace: db.workspaceKey, title: args.title, summary: args.summary, owner: args.owner, from_call: args.from_call, origin });
  },
});

/** `cast priorities rank <id> <n>`: move to position n. */
export const cliMove = cliWrite({ short_id: v.string(), to: v.number() }, (ctx, viewer, args) => doMove(ctx, viewer, args.short_id, args.to));

// Deploy aliases (pl-1199): `cast priorities step` and `cast priorities milestone` from a CLI released before milestones
// went. Each answers that milestones are gone. Delete both, and their routes (lib/priorityRoutes), after the next CLI release.
export const cliSetStepTier = mutation({
  args: { api_token: v.string(), short_id: v.string(), step_key: v.string(), tier: v.string() },
  handler: async () => ({ error: MILESTONES_GONE }),
});

export const cliMilestone = mutation({
  args: { api_token: v.string(), short_id: v.string(), step_key: v.string(), done: v.optional(v.boolean()), title: v.optional(v.string()), drop: v.optional(v.boolean()) },
  handler: async () => ({ error: MILESTONES_GONE }),
});

/** `cast priorities rename <id> <title>`. */
export const cliRename = cliWrite({ short_id: v.string(), title: v.string() }, (ctx, viewer, args) => doRetitle(ctx, viewer, args.short_id, args.title));

/** Why a priority's own session, or a worker nested under it, may not mark it done yet; null when it may (or the caller is a person). */
async function sessionDoneRefusal(ctx: any, viewer: Id<"users">, shortId: string, conversationRef: string | undefined): Promise<string | null> {
  const caller: Doc<"conversations"> | null = conversationRef ? await findConversationByAnyRef(ctx, conversationRef, viewer) : null;
  // A person driving the turn in it (its owner typing "it's done", or a teammate) is a person, whose done stands at any time.
  if (!caller || caller.last_turn_origin === "person" || String(actingPersonOf(caller, viewer)) !== String(viewer)) return null;
  const p = await priorityOfNest(ctx, caller);
  if (!p || p.short_id !== shortId.trim().toLowerCase() || p.status === "evaluating" || p.status === "done") return null;
  return `${p.short_id} isn't evaluating yet: its work is still in flight, or none of it has finished. A priority's session marks it done only from evaluating.`;
}

// `at` (priority sessions): the date it was met. A done from the priority's own session is the session's, and only
// from evaluating (sessionDoneRefusal); a person's done stands at any time.
export const cliDone = cliWrite({ short_id: v.string(), at: v.optional(v.number()) }, async (ctx, viewer, args) => {
  const refused = await sessionDoneRefusal(ctx, viewer, args.short_id, args.conversation_id);
  if (refused) return { error: refused };
  if (args.at == null) {
    const own = await callerPriority(ctx, viewer, args.conversation_id);
    return doPriorityDone(ctx, viewer, args.short_id, false, { by: own && own.short_id === args.short_id.trim().toLowerCase() ? "session" : "person" });
  }
  const w = await sessionWriter(ctx, viewer, args.short_id, args.conversation_id);
  if ("error" in w) return w;
  return doPriorityDone(ctx, viewer, args.short_id, false, { at: args.at, by: w.own_session ? "session" : "person" });
});

export const cliMerge = cliWrite({ short_id: v.string(), into: v.string() }, (ctx, viewer, args) => doMerge(ctx, viewer, args.short_id, args.into), (a) => [a.short_id, a.into]);

// `step_key` is ignored: an older CLI still sends it. The priority the session left is written too (`moved_from`).
export const cliMoveSession = cliWrite(
  { session: v.string(), short_id: v.string(), step_key: v.optional(v.string()) },
  async (ctx, viewer, args) => {
    const conv = await findConversationByAnyRefWhere(ctx, args.session, (c) => String(c.user_id) === String(viewer));
    const left: Priority | null = conv?.priority_id ? await ctx.db.get(conv.priority_id) : null;
    const res = await doSessionMove(ctx, viewer, args.session, args.short_id);
    return left && !("error" in res) ? { ...res, moved_from: left.short_id } : res;
  },
  (a, res) => [a.short_id, res?.moved_from],
);

// The priority the session left is the one written.
export const cliSessionNotThis = cliWrite({ session: v.string() }, (ctx, viewer, args) => doSessionNotThis(ctx, viewer, args.session), (_a, res) => [res.short_id]);

// `step_key` is ignored, as for cliMoveSession.
export const cliCorrect = cliWrite({ short_id: v.string(), text: v.string(), step_key: v.optional(v.string()) }, (ctx, viewer, args) => doCorrect(ctx, viewer, args.short_id, args.text));

export const cliDeleteCorrection = mutation({
  args: { api_token: v.string(), correction_id: v.string() },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    return doCorrectionDelete(ctx, viewer, args.correction_id);
  },
});

export const cliSetAside = cliWrite({ short_id: v.string() }, (ctx, viewer, args) => doSetAside(ctx, viewer, args.short_id, true));

export const cliClose = cliWrite({ short_id: v.string() }, (ctx, viewer, args) => doPriorityDone(ctx, viewer, args.short_id, true));

export const cliSnooze = cliWrite({ short_id: v.string(), until: v.union(v.number(), v.null()) }, (ctx, viewer, args) => doSnooze(ctx, viewer, args.short_id, args.until));

export const cliRestore = cliWrite({ short_id: v.string() }, (ctx, viewer, args) => doSetAside(ctx, viewer, args.short_id, false));

/** Why Run now refuses a person in the priority-sessions rollout. */
export const LISTENER_REPLACES_PASS = "The call listener replaces the priorities pass for you here: it runs when a call ends, so there is no pass to run.";

/**
 * One pass now, for the caller, in the named workspace (one they belong to)
 * or in every workspace of theirs with the feature on. Returns at once with
 * what was scheduled and the plain reason runNow would refuse any other.
 */
async function runFor(ctx: any, viewer: Id<"users">, named: string | undefined): Promise<Result<{ scheduled: string[]; skipped: Array<{ workspace: string; reason: string }>; note: string }>> {
  const held = await heldKeysFor(ctx, viewer);
  if (named && !held.has(named)) return { error: "you are not a member of that team" };
  const featureOn = featureCheck(ctx);
  const now = Date.now();
  const scheduled: string[] = [];
  const skipped: Array<{ workspace: string; reason: string }> = [];
  let first = false;
  for (const workspace of named ? [named] : held) {
    if (!(await featureOn(workspace))) continue;
    if (await inRollout(ctx, viewer, workspace)) { skipped.push({ workspace, reason: LISTENER_REPLACES_PASS }); continue; }
    // runNow's own checks, read-only: reserve decides for real when the pass starts.
    const catchUp = !(await hasOkRun(ctx, viewer, workspace));
    const blocked = await runBlocker(ctx, viewer, workspace, now, true, catchUp);
    if (blocked && "kind" in blocked) { skipped.push({ workspace, reason: blocked.reason }); continue; }
    first ||= catchUp;
    await ctx.scheduler.runAfter(0, (internal as any).priorityPassRun.runNow, { user_id: viewer, workspace });
    scheduled.push(workspace);
  }
  if (!scheduled.length) return { error: skipped.length ? skipped.map((s) => s.reason).join(" ") : teamFeatureOffMessage(FEATURE) };
  const note = first
    ? "A pass is running; results land in a few minutes. This first catch-up reads your last two weeks, oldest work first, over a few runs."
    : "A pass is running; results land in a few minutes.";
  return { scheduled, skipped, note };
}

/** `cast priorities run`. */
export const cliRun = mutation({
  args: { api_token: v.string(), ...cliScope },
  handler: async (ctx, args) => {
    const viewer = await tokenUser(ctx, args.api_token);
    if (!viewer) return { error: "Unauthorized" };
    return runFor(ctx, viewer, cliWorkspace(viewer, args));
  },
});

/** The web's Run now (dispatch runPriorities): one pass in a workspace, refused with the same plain reasons. */
export const run = mutation({
  args: { workspace: v.string() },
  handler: async (ctx, args) => orThrow(await runFor(ctx, await authed(ctx), args.workspace)),
});

/** The most correction cases one export returns, oldest applied first from `since`. */
const EXPORT_CASES = 200;

/**
 * Every correction a pass applied after `since` (its applied_at), oldest
 * first, as an eval case: the priority as the person saw it when they wrote
 * it (`before`, the snapshot), their words, the window the pass that applied
 * it read (`window`: replay it with priorityPassEval evalPass, window_start to
 * window.to), and the priority as it stands now (`after`). A correction no
 * pass has read yet is not a case: its after is its before. Staff read it
 * through packages/convex/run.sh; packages/evals/scripts/
 * priority-corrections-export.ts freezes each case under EVALS_HOME. Real
 * content: never written into the repo.
 */
export const exportCases = internalQuery({
  args: { since: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows: Doc<"priority_corrections">[] = await ctx.db
      .query("priority_corrections")
      .withIndex("by_applied", (q: any) => q.gt("applied_at", args.since ?? 0))
      .take(EXPORT_CASES);
    const out = [];
    for (const c of rows) {
      // One applied unread (superseded) taught the pass nothing, and one the person deleted they took back: neither is a case.
      if (c.superseded || c.deleted_at) continue;
      const now: Priority | null = await ctx.db.get(c.priority_id);
      out.push({
        id: c._id, user_id: c.user_id, workspace: c.workspace, created_at: c.created_at, applied_at: c.applied_at!, window: c.applied_window ?? null,
        step_key: c.step_key ?? null, text: c.text, before: c.snapshot,
        after: now ? { short_id: now.short_id, title: now.title, summary: now.summary, status: now.status, refs: refsOf(now), steps: now.steps } : null,
      });
    }
    return { cases: out, more: rows.length === EXPORT_CASES };
  },
});
