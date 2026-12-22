// Where a decision came from (shared/contracts/decisionOrigin.ts): walk back
// from the card to the words a person typed that set its work going.
//
//   decision → its task (filed from a session, a call, or by hand)
//            → the session the task was filed from, else (or when nobody typed behind it) the session that asked
//            → up through whatever started it (lib/originatorChain), to the first session a person typed in
//            → the last thing they typed there before the work began.
//
// A person's words are the ones the send log holds (user_sends, lib/userSend):
// it names each message a person wrote and leaves out what a program sent in
// their name. Text is read only from what the viewer may open: a conversation
// (canAccessConversation), a call (canReadCall), a task's body (canAccessTask).

import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation, canAccessTask } from "./access";
import { canReadCall } from "./callReadAccess";
import { chainLoader, walkOriginatorChain, type ChainHop, type ChainStop } from "./originatorChain";
import { classifyUserSend, isProgramLaunched, isUserMessageNoise, sendQueuedBy, sendText } from "./userSend";
import { isRunLog, stripPastedContent } from "@codecast/shared/contracts";
import { isHumanOrigin } from "@codecast/shared/tasks";
import { ORIGIN_TEXT_CAP, type DecisionOrigin, type DecisionOriginHop, type DecisionOriginRaw } from "@codecast/shared/contracts/decisionOrigin";

type Ctx = { db: any };
type Conv = Doc<"conversations">;

/** Rows read looking for the person's words in one session. */
const SCAN = 30;

const cap = (s: string) => (s.length > ORIGIN_TEXT_CAP ? { text: s.slice(0, ORIGIN_TEXT_CAP), truncated: true as const } : { text: s });

/** A session that carries on another's work for the same person: an agent switch, a plan handed to a fresh session, a fork. */
const carriesOn = (c: Conv) => c.parent_message_uuid === "agent-switch" || c.parent_message_uuid === "plan-handoff" || !!c.forked_from;

/** Claude Code opens a handed-off plan's session with the plan itself. */
const PLAN_OPENER = "Implement the following plan";

type Words = { user_id: Id<"users">; text: string; at: number; message_id: Id<"messages"> };
/** A person's words, null when there are none, or "capped" when the read stopped before it could say. */
type Found = Words | null | "capped";

async function firstOf(rows: AsyncIterable<any>, read: (row: any) => Words | null | Promise<Words | null>): Promise<Found> {
  let n = 0;
  for await (const row of rows) {
    const words = await read(row);
    if (words) return words;
    if (++n >= SCAN) return "capped";
  }
  return null;
}

/** The send log's words, nearest first. A picked option is an answer, not something the person typed. */
const logged = (ctx: Ctx, conv: Conv, order: "asc" | "desc", bound: (q: any) => any): Promise<Found> =>
  firstOf(ctx.db.query("user_sends").withIndex("by_conversation_timestamp", (q: any) => bound(q.eq("conversation_id", conv._id))).order(order), (s: Doc<"user_sends">) => {
    const text = s.decision?.picked ? "" : stripPastedContent(s.text).trim();
    return text ? { user_id: s.user_id, text, at: s.timestamp, message_id: s.message_id } : null;
  });

/**
 * What a person typed at the terminal of a session the log takes for a program's (lib/userSend isProgramLaunched):
 * one that carries theirs on, their own that ran a workflow, or one they dragged under another. A message that came through the queue is the log's to
 * name, and a copied history is the first session's.
 */
async function atTerminal(ctx: Ctx, conv: Conv, order: "asc" | "desc", after: number, until: number): Promise<Found> {
  const from = conv.fork_status ? Math.max(after, conv._creationTime) : after;
  if (until <= from) return null;
  const bound = (q: any) => q.gt("timestamp", from).lte("timestamp", until);
  const rows = conv.nav_prompts_indexed_at !== undefined
    ? ctx.db.query("messages").withIndex("by_conversation_nav_prompt", (q: any) => bound(q.eq("conversation_id", conv._id).eq("nav_prompt", true)))
    : ctx.db.query("messages").withIndex("by_conversation_role_timestamp", (q: any) => bound(q.eq("conversation_id", conv._id).eq("role", "user")));
  return firstOf(rows.order(order), async (m: Doc<"messages">) => {
    if (m.client_id || m.from_user_id || m.is_encrypted || !m.content) return null;
    if (isUserMessageNoise(m.content) || m.content.trimStart().startsWith(PLAN_OPENER)) return null;
    const send = classifyUserSend(conv, m);
    if (!send || (await sendQueuedBy(ctx, conv._id, null, m, m.timestamp))) return null;
    const text = stripPastedContent(sendText(m.content).text).trim();
    return text ? { user_id: send.user_id, text, at: m.timestamp, message_id: m._id } : null;
  });
}

/** The last thing a person typed in a session by `before`, else the first by `until`. */
async function personWords(ctx: Ctx, conv: Conv, launched: boolean, before: number, until: number): Promise<Found> {
  const terminal = !launched && (isProgramLaunched(conv) || carriesOn(conv) || !!conv.adopted_at);
  const pick = (a: Found, b: Found, later: boolean): Found => {
    if (!a || a === "capped") return b && b !== "capped" ? b : a ?? b;
    if (!b || b === "capped") return a;
    return a.at > b.at === later ? a : b;
  };
  const back = pick(
    await logged(ctx, conv, "desc", (q) => q.lte("timestamp", before)),
    terminal ? await atTerminal(ctx, conv, "desc", 0, before) : null,
    true,
  );
  if (back || until <= before) return back;
  return pick(
    await logged(ctx, conv, "asc", (q) => q.gt("timestamp", before).lte("timestamp", until)),
    terminal ? await atTerminal(ctx, conv, "asc", before, until) : null,
    false,
  );
}

async function nameOf(ctx: Ctx, userId: Id<"users"> | undefined): Promise<string | undefined> {
  if (!userId) return undefined;
  const u = await ctx.db.get(userId);
  return u ? (u.name ?? u.github_username ?? u.email?.split("@")[0]) : undefined;
}

/** A session and what started it, up to the first with nothing above it; `launched[i]` when a program started hop i. */
type Walk = { hops: ChainHop<Conv>[]; launched: boolean[]; stopped?: ChainStop };

/** One batch's shared reads: each origin by (task, asking session, moment), and each session's walk, which cards of
 *  one session or one lead share. */
export type OriginMemo = { origins: Map<string, Promise<DecisionOrigin>>; walks: Map<string, Promise<Walk | null>> };
export const newOriginMemo = (): OriginMemo => ({ origins: new Map(), walks: new Map() });

/** Whether a program started the session, by its own links. The pointer to a run a person's session started itself
 *  (the Workflow tool) and to a parent a person dragged it under later are not launches. */
async function launchedHere(ctx: Ctx, conv: Conv): Promise<boolean> {
  if (isRunLog(conv)) return true;
  const run = conv.workflow_run_id ? await ctx.db.get(conv.workflow_run_id) : null;
  const ranItself = !!run && String(run.primary_conversation_id) === String(conv._id);
  return isProgramLaunched({
    ...conv,
    ...(carriesOn(conv) || conv.adopted_at ? { parent_conversation_id: undefined } : {}),
    ...(ranItself ? { workflow_run_id: undefined } : {}),
  });
}

/** The walk up from a session, read whole whoever asks; what the viewer may read is decided per hop by the caller. */
function walkOf(ctx: Ctx, id: Id<"conversations">, memo: OriginMemo): Promise<Walk | null> {
  const key = String(id);
  let walk = memo.walks.get(key);
  if (!walk) {
    walk = (async (): Promise<Walk | null> => {
      const base = chainLoader<Conv>(ctx, async () => true);
      // A parent a person dragged the session under did not start it.
      const load = async (cid: string) => {
        const c = await base.conversation(cid);
        return c?.adopted_at ? { ...c, parent_conversation_id: undefined } : c;
      };
      const start = await load(key);
      if (!start) return null;
      const { hops, stopped } = await walkOriginatorChain<Conv>({ ...base, conversation: load }, start);
      const launched: boolean[] = [];
      // One that carries a session on is a program's when that one was.
      for (let i = hops.length - 1; i >= 0; i--) launched[i] = (await launchedHere(ctx, hops[i].conversation)) || (carriesOn(hops[i].conversation) && !!launched[i + 1]);
      return { hops, launched, ...(stopped ? { stopped } : {}) };
    })();
    memo.walks.set(key, walk);
  }
  return walk;
}

/** When a session's work left the one above it: the trigger or run that started it was made, the fork was cut, else the session began. */
async function leftAt(ctx: Ctx, { conversation: c, link }: ChainHop<Conv>): Promise<number> {
  const made = link === "agent_task" ? c.agent_task_id : link === "workflow_run" ? c.workflow_run_id : undefined;
  const at = made ? (await ctx.db.get(made))?._creationTime : link === "forked_from" ? c.fork_cutoff_timestamp : undefined;
  return Math.min(at ?? c._creationTime, c._creationTime);
}

type Row = { task_id?: Id<"tasks">; conversation_id: Id<"conversations">; created_at: number };

/** The decision's origin, memoized per (task, asking session, moment): two cards of one session can follow different words. */
export function decisionOrigin(ctx: Ctx, row: Row, viewerId: Id<"users">, memo: OriginMemo = newOriginMemo()): Promise<DecisionOrigin> {
  const key = `${row.task_id ?? ""}|${row.conversation_id}|${row.created_at}`;
  const hit = memo.origins.get(key);
  if (hit) return hit;
  const p = resolve(ctx, row, viewerId, memo);
  memo.origins.set(key, p);
  return p;
}

const sessionHop = (conv: Conv, launched: boolean, readable: boolean): DecisionOriginHop =>
  ({ kind: "session", conversation_id: String(conv._id), title: readable ? conv.title : undefined, launched, readable });

/** `whole`: the chain was read to its start, so no words means nobody typed any. `exhausted`: a limit (the walk's
 *  depth, a scan's cap) stopped it short. */
type Search = { raw: DecisionOriginRaw | null; hops: DecisionOriginHop[]; whole: boolean; exhausted: boolean };

/** Up a session's chain to the nearest one a person typed in by `before`, with every hop from there down, oldest first. */
async function searchUp(ctx: Ctx, from: Id<"conversations">, before: number, row: Row, viewerId: Id<"users">, memo: OriginMemo): Promise<Search> {
  const walk = await walkOf(ctx, from, memo);
  const hops: DecisionOriginHop[] = [];
  for (const [i, hop] of (walk?.hops ?? []).entries()) {
    const conv = hop.conversation;
    const readable = await canAccessConversation(ctx, viewerId, conv);
    hops.unshift(sessionHop(conv, walk!.launched[i], readable));
    if (!readable) return { raw: null, hops, whole: false, exhausted: false };
    // The asking session may have been started on a task filed earlier: there, what the person typed up to the card counts.
    const own = await personWords(ctx, conv, walk!.launched[i], before, conv._id === row.conversation_id ? row.created_at : before);
    if (own === "capped") return { raw: null, hops, whole: false, exhausted: true };
    if (own) {
      const raw: DecisionOriginRaw = {
        kind: "message",
        ...cap(own.text),
        by_user_id: String(own.user_id),
        by_name: await nameOf(ctx, own.user_id),
        at: own.at,
        conversation_id: String(conv._id),
        conversation_title: conv.title,
        message_id: String(own.message_id),
      };
      return { raw, hops, whole: true, exhausted: false };
    }
    before = Math.min(before, await leftAt(ctx, hop));
  }
  const exhausted = walk?.stopped === "depth_cap";
  return { raw: null, hops, whole: !exhausted, exhausted };
}

async function resolve(ctx: Ctx, row: Row, viewerId: Id<"users">, memo: OriginMemo): Promise<DecisionOrigin> {
  const task: Doc<"tasks"> | null = row.task_id ? await ctx.db.get(row.task_id) : null;
  const taskHop: DecisionOriginHop | null = task ? { kind: "task", short_id: task.short_id, title: task.title, source: task.source } : null;

  // A task filed from a call: the call is where it started. A call is its creator's until shared (canReadCall), so a
  // viewer who may not read it learns only that a call stands there.
  if (task?.from_call) {
    const call = await ctx.db.get(task.from_call);
    if (call) {
      const readable = await canReadCall(ctx, viewerId, call);
      return {
        raw: readable ? { kind: "call", call_id: String(call._id), title: call.title, summary: call.summary, at: call.started_at } : null,
        hops: [{ kind: "call", call_id: String(call._id), title: readable ? call.title : undefined, readable }, taskHop!],
      };
    }
  }

  // The session the work began in: the one the task was filed from, else the one that asked.
  const filedFrom = task?.created_from_conversation as Id<"conversations"> | undefined;
  const filedElsewhere = !!filedFrom && filedFrom !== row.conversation_id;
  let found = await searchUp(ctx, filedFrom ?? row.conversation_id, task ? task._creationTime : row.created_at, row, viewerId, memo);
  const hops = found.hops;
  // The task follows the chain it was filed from (its last hop), before a different session that asked.
  if (taskHop) hops.push(taskHop);
  const has = (h: DecisionOriginHop) => h.kind === "session" && hops.some((x) => x.kind === "session" && x.conversation_id === h.conversation_id);
  if (filedElsewhere) {
    // Nobody typed anything behind the task: whoever picked it up in the asking session set this work going. A chain
    // the search could not read to its start says nothing either way, so the asking session only follows it.
    const asker = found.raw || !found.whole ? null : await searchUp(ctx, row.conversation_id, row.created_at, row, viewerId, memo);
    if (asker?.raw) {
      found = asker;
      hops.push(...asker.hops.filter((h) => !has(h)));
    } else {
      const walk = await walkOf(ctx, row.conversation_id, memo);
      const conv = walk?.hops[0].conversation;
      const hop = conv && sessionHop(conv, walk.launched[0], await canAccessConversation(ctx, viewerId, conv));
      if (hop && !has(hop)) hops.push(hop);
    }
  }
  let raw = found.raw;
  // No person's words reachable: the task as it was filed is the rawest thing there is.
  // Its body only for a viewer the task's own workspace admits: a card can be routed to someone it is not readable by.
  if (!raw && task?.description && (await canAccessTask(ctx, viewerId, task))) {
    raw = { kind: "task", ...cap(task.description), ...(isHumanOrigin(task) ? { by_name: await nameOf(ctx, task.user_id) } : { by_agent: true as const }), at: task._creationTime, task_short_id: task.short_id };
  }
  return { raw, hops, ...(found.exhausted && !raw ? { exhausted: true } : {}) };
}
