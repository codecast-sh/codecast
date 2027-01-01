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
import { isStandingSession } from "./orgOwnership";
import { classifyUserSend, isProgramLaunched, isUserMessageNoise, sendQueuedBy, sendText, stripMessageTags } from "./userSend";
import { isRunLog, parseDecisionAnswer, stripPastedContent } from "@codecast/shared/contracts";
import { cleanUserMessage, isBareNudge } from "../../../web/components/sessionMessage";
import { ORIGIN_TEXT_CAP, type DecisionOrigin, type DecisionOriginBrief, type DecisionOriginHop, type DecisionOriginRaw, type DecisionTaskAuthor } from "@codecast/shared/contracts/decisionOrigin";

type Ctx = { db: any };
type Conv = Doc<"conversations">;

/** Rows read looking for the person's words in one session. */
const SCAN = 30;
/** Answers and nudges in a row read looking for the prompt that moved a session on. */
const TURN_SCAN = 100;

const cap = (s: string) => (s.length > ORIGIN_TEXT_CAP ? { text: s.slice(0, ORIGIN_TEXT_CAP), truncated: true as const } : { text: s });

/** A session that carries on another's work for the same person: an agent switch, a plan handed to a fresh session, a fork. */
const carriesOn = (c: Conv) => c.parent_message_uuid === "agent-switch" || c.parent_message_uuid === "plan-handoff" || !!c.forked_from;

/** Claude Code opens a handed-off plan's session with the plan itself. */
const PLAN_OPENER = "Implement the following plan";

type Words = { user_id: Id<"users">; text: string; at: number; message_id: Id<"messages"> };
/** A person's words, null when there are none, or "capped" when the read stopped before it could say. */
type Found = Words | null | "capped";

/** The reads of one session's last words so far: what stood last by each moment asked about. */
type WordReads = { by: number; found: Words | null }[];

/** Words that ask for something, not a "go" or a "yes" that only keeps what was asked moving. */
const asks = (f: Found): f is Words => !!f && f !== "capped" && !isBareNudge(f.text);

/** The first row that asks for something, else the first nudge. */
async function firstOf(rows: AsyncIterable<any>, read: (row: any) => Words | null | Promise<Words | null>): Promise<Found> {
  let n = 0, nudge: Words | null = null;
  for await (const row of rows) {
    const words = await read(row);
    if (asks(words)) return words;
    nudge ??= words;
    if (++n >= SCAN) return "capped";
  }
  return nudge;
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
  // The server copies a fork's history in after it is made; a cloud agent's branch brings its own, up to the cut.
  const own = conv.fork_status ? conv._creationTime : conv.forked_from ? conv.fork_cutoff_timestamp ?? conv._creationTime : 0;
  const from = Math.max(after, own);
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

/**
 * The last thing a person typed in a session by `before`, answered from an earlier read of the batch where it can be:
 * what stood last at one moment stood last at every moment since it was typed. `shared`: other cards came through this
 * session too, so read its newest words first, which serve most of them.
 */
function lastWords(ctx: Ctx, conv: Conv, terminal: boolean, before: number, shared: boolean, memo: OriginMemo): Promise<Found> {
  const key = `${conv._id}|${terminal}`;
  const held = memo.words.get(key) ?? memo.words.set(key, { reads: [], last: Promise.resolve() }).get(key)!;
  // One card at a time per session: a batch resolves its cards together, and each looks at what the one before it read.
  const found = held.last.then(() => wordsBy(ctx, conv, terminal, before, shared, held.reads));
  held.last = found.catch(() => {});
  return found;
}

async function wordsBy(ctx: Ctx, conv: Conv, terminal: boolean, before: number, shared: boolean, reads: WordReads): Promise<Found> {
  const held = () => reads.find((r) => before <= r.by && (!r.found || r.found.at <= before));
  const read = async (by: number): Promise<Found> => {
    const found = later(
      await logged(ctx, conv, "desc", (q) => q.lte("timestamp", by)),
      terminal ? await atTerminal(ctx, conv, "desc", 0, by) : null,
      true,
    );
    if (found !== "capped") reads.push({ by, found });
    return found;
  };
  if (shared && !reads.length) await read(Number.MAX_SAFE_INTEGER);
  const hit = held();
  return hit ? hit.found : read(before);
}

/** The better of two reads: words that ask over a nudge, then the later (or the earlier) of the two. */
function later(a: Found, b: Found, last: boolean): Found {
  if (!a || a === "capped") return b && b !== "capped" ? b : a ?? b;
  if (!b || b === "capped") return a;
  if (asks(a) !== asks(b)) return asks(a) ? a : b;
  return a.at > b.at === last ? a : b;
}

/** The last thing a person asked in a session by `before`, else the first by `until`; a nudge only when neither asks. */
async function personWords(ctx: Ctx, conv: Conv, launched: boolean, before: number, until: number, shared: boolean, memo: OriginMemo): Promise<Found> {
  const terminal = !launched && (isProgramLaunched(conv) || carriesOn(conv) || !!conv.adopted_at);
  const back = await lastWords(ctx, conv, terminal, before, shared, memo);
  if (asks(back) || back === "capped" || until <= before) return back;
  const since = later(
    await logged(ctx, conv, "asc", (q) => q.gt("timestamp", before).lte("timestamp", until)),
    terminal ? await atTerminal(ctx, conv, "asc", before, until) : null,
    false,
  );
  return asks(since) || since === "capped" ? since : back ?? since;
}

/** Whether another prompt opened a turn after these words and before the work left the session: a wake, a
 *  session's message. What the session did then, it did on that prompt. An answer to the session's own question and a
 *  bare "continue", typed or sent by recovery, carry on what was already asked. */
async function turnedSince(ctx: Ctx, conv: Conv, words: { at: number }, before: number, memo: OriginMemo): Promise<boolean> {
  // The first such prompt, whenever it came: one read answers for every card that follows these words.
  const key = `${conv._id}|${words.at}`;
  let turned = memo.turns.get(key);
  if (!turned) {
    turned = (async () => {
      let n = 0;
      const prompts = ctx.db.query("messages").withIndex("by_conversation_nav_prompt", (q: any) => q.eq("conversation_id", conv._id).eq("nav_prompt", true).gt("timestamp", words.at));
      for await (const m of prompts) {
        if (!parseDecisionAnswer(m.content) && !isBareNudge(cleanUserMessage(m.content))) return m.timestamp as number;
        if (++n >= TURN_SCAN) break;
      }
      return Infinity;
    })();
    memo.turns.set(key, turned);
  }
  return (await turned) <= before;
}

async function nameOf(ctx: Ctx, userId: Id<"users"> | undefined): Promise<string | undefined> {
  if (!userId) return undefined;
  const u = await ctx.db.get(userId);
  return u?.name ?? u?.github_username;
}

/** A session and what started it, up to the first with nothing above it; `launched[i]` when a program started hop i;
 *  `many[i]` when an agent works through many asks in it: a role's seat, now or once, or a trigger's run. */
type Walk = { hops: ChainHop<Conv>[]; launched: boolean[]; many: boolean[]; stopped?: ChainStop };

/** One batch's shared reads, for one viewer: each origin by (task, asking session, moment), and what cards of one
 *  session or one lead share: rows, each session's walk, brief, access, a person's words in it and what followed them. */
export type OriginMemo = {
  origins: Map<string, Promise<DecisionOrigin>>;
  rows: Map<string, Promise<any>>;
  walks: Map<string, Promise<Walk | null>>;
  briefs: Map<string, Promise<DecisionOriginBrief | undefined>>;
  readable: Map<string, Promise<boolean>>;
  words: Map<string, { reads: WordReads; last: Promise<unknown> }>;
  turns: Map<string, Promise<number>>;
};
export const newOriginMemo = (): OriginMemo => ({ origins: new Map(), rows: new Map(), walks: new Map(), briefs: new Map(), readable: new Map(), words: new Map(), turns: new Map() });

/** The query's reads with each row fetched once: a query sees one moment, so a row cannot change under it. */
function sharingRows(ctx: Ctx, memo: OriginMemo): Ctx {
  const get = (...args: any[]) => {
    const key = args.map(String).join("|");
    const hit = memo.rows.get(key);
    if (hit) return hit;
    const row = ctx.db.get(...args);
    memo.rows.set(key, row);
    return row;
  };
  return { ...ctx, db: new Proxy(ctx.db, { get: (db, prop) => (prop === "get" ? get : typeof db[prop] === "function" ? db[prop].bind(db) : db[prop]) }) };
}

function mayOpen(ctx: Ctx, viewerId: Id<"users">, conv: Conv, memo: OriginMemo): Promise<boolean> {
  const key = String(conv._id);
  return memo.readable.get(key) ?? memo.readable.set(key, canAccessConversation(ctx, viewerId, conv)).get(key)!;
}

/** The seat a session held before its role moved on (orgRoles reseatRole clears the marks from the session, and the
 *  retired anchor keeps naming it). */
function formerSeat(ctx: Ctx, id: Id<"conversations">, memo: OriginMemo): Promise<Doc<"anchors"> | null> {
  const key = `seat|${id}`;
  return memo.rows.get(key) ?? memo.rows.set(key, ctx.db.query("anchors").withIndex("by_conversation", (q: any) => q.eq("conversation_id", id)).first()).get(key)!;
}

/** Whether a program started the session, by its own links. The pointer to a run a person's session started itself
 *  (the Workflow tool) and to a parent a person dragged it under later are not launches. */
async function launchedHere(ctx: Ctx, conv: Conv): Promise<boolean> {
  if (isRunLog(conv) || isStandingSession(conv)) return true;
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
        if (!c) return c;
        const seat = isStandingSession(c) ? null : await formerSeat(ctx, c._id, memo);
        return { ...c, ...(c.adopted_at ? { parent_conversation_id: undefined } : {}), ...(seat ? { anchor_id: seat._id } : {}) };
      };
      const start = await load(key);
      if (!start) return null;
      const { hops, stopped } = await walkOriginatorChain<Conv>({ ...base, conversation: load }, start);
      const launched: boolean[] = [], many: boolean[] = [];
      for (let i = hops.length - 1; i >= 0; i--) {
        const c = hops[i].conversation;
        // One that carries a session on is a program's when that one was. A fork is its person's own thread.
        launched[i] = (await launchedHere(ctx, c)) || (carriesOn(c) && !c.forked_from && !!launched[i + 1]);
        many[i] = isStandingSession(c) || !!c.agent_task_id || (c.parent_message_uuid === "agent-switch" && !!many[i + 1]);
      }
      return { hops, launched, many, ...(stopped ? { stopped } : {}) };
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
  const p = resolve(sharingRows(ctx, memo), row, viewerId, memo);
  memo.origins.set(key, p);
  return p;
}

/** The message a session or a trigger started this one with. A flow's stations are briefed by the flow itself, the
 *  same words on every run, so theirs say nothing about this work; nor does the charter a standing session was opened
 *  with, once later prompts have moved it on by `until`. A first message a person wrote is their words, not a brief. */
async function briefOf(ctx: Ctx, walk: Walk, i: number, until: number, memo: OriginMemo): Promise<DecisionOriginBrief | undefined> {
  const conv = walk.hops[i].conversation, above = walk.hops[i + 1]?.conversation;
  if (!walk.launched[i] || carriesOn(conv) || isRunLog(conv) || conv.workflow_run_id || (above && isRunLog(above))) return undefined;
  const key = String(conv._id);
  let brief = memo.briefs.get(key);
  if (!brief) {
    brief = (async () => {
      const m: Doc<"messages"> | null = await ctx.db.query("messages").withIndex("by_conversation_role_timestamp", (q: any) => q.eq("conversation_id", conv._id).eq("role", "user")).order("asc").first();
      if (m && (await ctx.db.query("user_sends").withIndex("by_message", (q: any) => q.eq("message_id", m._id)).first())) return undefined;
      const text = m && !m.is_encrypted && !m.tool_results?.length ? stripMessageTags(m.content ?? "") : "";
      return text ? { ...cap(text), at: m!.timestamp, message_id: String(m!._id) } : undefined;
    })();
    memo.briefs.set(key, brief);
  }
  const given = await brief;
  return given && walk.many[i] && (await turnedSince(ctx, conv, given, until, memo)) ? undefined : given;
}

async function sessionHop(ctx: Ctx, walk: Walk, i: number, readable: boolean, until: number, viewerId: Id<"users">, memo: OriginMemo): Promise<DecisionOriginHop> {
  const conv = walk.hops[i].conversation;
  const brief = readable ? await briefOf(ctx, walk, i, until, memo) : undefined;
  // Named here, not read from the hop above: the search stops at the first session a person typed in.
  const above = brief && walk.hops[i + 1]?.conversation;
  const by_title = above && (await mayOpen(ctx, viewerId, above, memo)) ? above.title : undefined;
  return { kind: "session", conversation_id: String(conv._id), title: readable ? conv.title : undefined, launched: walk.launched[i], readable, ...(brief ? { brief: { ...brief, ...(by_title ? { by_title } : {}) } } : {}) };
}

const TRACKERS: Record<string, string> = { linear: "Linear", github: "GitHub", kaneo: "Kaneo" };

/** Who a task came from: a person (by hand, in a meeting, from a plan's template or copy), the tracker it was synced
 *  from, or, for every other source, an agent or a program. `named`: the viewer may open the task, so may read who. */
async function taskAuthor(ctx: Ctx, task: Doc<"tasks">, named: boolean): Promise<DecisionTaskAuthor> {
  if (task.source === "import") return task.external ? { tracker: { name: TRACKERS[task.external.provider] ?? task.external.provider, ref: task.external.identifier } } : {};
  if (["human", "meeting", "template", "fork"].includes(task.source)) return { by_person: true, ...(named ? { by_name: await nameOf(ctx, task.user_id) } : {}) };
  return { by_agent: true };
}

/** `whole`: the chain was read to its start, so no words means nobody typed any. `exhausted`: a limit (the walk's
 *  depth, a scan's cap) stopped it short. `setAside`: a person's words were passed over (turnedSince). `nudge`: the
 *  nearest "continue" or "go ahead", for when nobody anywhere asked for anything in more words. */
type Search = { raw: DecisionOriginRaw | null; nudge?: DecisionOriginRaw; hops: DecisionOriginHop[]; whole: boolean; exhausted: boolean; setAside?: boolean };

/** Up a session's chain to the nearest one a person asked something in by `before`, with every hop from there down, oldest first. */
async function searchUp(ctx: Ctx, from: Id<"conversations">, before: number, row: Row, viewerId: Id<"users">, memo: OriginMemo): Promise<Search> {
  const walk = await walkOf(ctx, from, memo);
  const hops: DecisionOriginHop[] = [];
  let setAside = false, nudge: DecisionOriginRaw | undefined;
  for (const [i, hop] of (walk?.hops ?? []).entries()) {
    const conv = hop.conversation;
    const readable = await mayOpen(ctx, viewerId, conv, memo);
    // The asking session may have been started on a task filed earlier: there, what the person typed up to the card counts.
    const until = conv._id === row.conversation_id ? row.created_at : before;
    hops.unshift(await sessionHop(ctx, walk!, i, readable, until, viewerId, memo));
    if (!readable) return { raw: null, hops, whole: false, exhausted: false, setAside };
    let own = await personWords(ctx, conv, walk!.launched[i], before, until, i > 0, memo);
    // An agent's standing session (a lead, a trigger's) works through many people's asks and its own wakes: what
    // someone typed there set this going only when it opened the turn the work came out of. When their words from
    // before the task did not, the last ones by the card may have.
    if (walk!.launched[i] && (conv._id !== row.conversation_id || walk!.many[i])) {
      // Words from before the task led to it when nothing came between the two, whatever woke the session since.
      const passed = async (w: Found) => !!w && w !== "capped" && (await turnedSince(ctx, conv, w, w.at <= before ? before : until, memo));
      let aside = false;
      if (await passed(own)) {
        aside = asks(own);
        own = until > before ? await personWords(ctx, conv, true, until, until, i > 0, memo) : null;
        if (await passed(own)) {
          aside ||= asks(own);
          own = null;
        }
      }
      setAside ||= aside;
    }
    if (own === "capped") return { raw: null, hops, whole: false, exhausted: true, setAside };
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
      if (asks(own)) return { raw, hops, whole: true, exhausted: false };
      nudge ??= raw;
    }
    before = Math.min(before, await leftAt(ctx, hop));
  }
  const exhausted = walk?.stopped === "depth_cap";
  return { raw: null, nudge, hops, whole: !exhausted, exhausted, setAside };
}

async function resolve(ctx: Ctx, row: Row, viewerId: Id<"users">, memo: OriginMemo): Promise<DecisionOrigin> {
  const task: Doc<"tasks"> | null = row.task_id ? await ctx.db.get(row.task_id) : null;
  // The task's text and its author's name only for a viewer the task's own workspace admits: a card can be routed to
  // someone it is not readable by.
  const taskReadable = !!task && (await canAccessTask(ctx, viewerId, task));
  const taskHop: DecisionOriginHop | null = task ? { kind: "task", short_id: task.short_id, title: task.title, source: task.source, ...(await taskAuthor(ctx, task, taskReadable)) } : null;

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
  // The task's own time bounds only the session it was filed from. Filed from none (by hand, by a sync), it says nothing
  // about when the asking session was told to work on it, and what that session was told is what counts, up to the card.
  let found = await searchUp(ctx, filedFrom ?? row.conversation_id, filedFrom ? task!._creationTime : row.created_at, row, viewerId, memo);
  const hops = found.hops;
  // The task follows the chain it was filed from (its last hop), before a different session that asked. One filed from
  // no session stood before the sessions that picked it up.
  if (taskHop) filedFrom ? hops.push(taskHop) : hops.unshift(taskHop);
  const has = (h: DecisionOriginHop) => h.kind === "session" && hops.some((x) => x.kind === "session" && x.conversation_id === h.conversation_id);
  if (filedElsewhere) {
    // Nobody typed anything behind the task: whoever picked it up in the asking session set this work going. A chain
    // the search could not read to its start says nothing either way, so the asking session only follows it.
    const asker = found.raw || !found.whole ? null : await searchUp(ctx, row.conversation_id, row.created_at, row, viewerId, memo);
    if (asker?.setAside) found.setAside = true;
    // The asking session's own nudge is nearer the card than one behind the task; neither speaks for a chain not read to its start.
    if (asker) found.nudge = asker.whole ? asker.nudge ?? found.nudge : undefined;
    if (asker?.raw) {
      found = asker;
      hops.push(...asker.hops.filter((h) => !has(h)));
    } else {
      const walk = await walkOf(ctx, row.conversation_id, memo);
      const hop = walk && (await sessionHop(ctx, walk, 0, await mayOpen(ctx, viewerId, walk.hops[0].conversation, memo), row.created_at, viewerId, memo));
      if (hop && !has(hop)) hops.push(hop);
    }
  }
  // "continue" is the source only when that is all anyone said: a task a person or a tracker filed says more.
  const filed = taskHop?.kind === "task" && (taskHop.by_person || taskHop.tracker);
  let raw = found.raw ?? (found.whole && !filed ? found.nudge ?? null : null);
  // No person's words reachable: the task as it was filed is the rawest thing there is.
  if (!raw && task?.description && taskReadable) {
    raw = { kind: "task", ...cap(task.description), at: task._creationTime, task_short_id: task.short_id };
  }
  return { raw, hops, ...(found.exhausted && !raw ? { exhausted: true } : {}), ...(found.setAside && raw?.kind !== "message" ? { set_aside: true } : {}) };
}
