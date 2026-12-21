// Where a decision came from (shared/contracts/decisionOrigin.ts): walk back
// from the card to the words a person typed that set its work going.
//
//   decision → its task (filed from a session, a call, or by hand)
//            → the session the task was filed from, else the session that asked
//            → up through every parent that spawned it, to the first session a person drove
//            → the last thing that person typed there before the work began.
//
// Every read is bounded: a few gets per hop, at most MAX_HOPS hops, and the
// prompt index (only rows a person could have typed) read lazily until the
// first typed row. A batch shares one memo, so cards under one lead read its
// prompts once. Text is read only from what the viewer may open: a
// conversation (canAccessConversation), a call (canReadCall), a task's body
// (canAccessTask).

import type { Id } from "../_generated/dataModel";
import { canAccessConversation, canAccessTask } from "./access";
import { canReadCall } from "./callReadAccess";
import { isUserMessageNoise, ownText } from "./userSend";
import { isNavigableUserMessage, stripContextTags } from "../userMessagesFilter";
import { stripPastedContent } from "@codecast/shared/contracts";
import { ORIGIN_TEXT_CAP, type DecisionOrigin, type DecisionOriginHop, type DecisionOriginRaw } from "@codecast/shared/contracts/decisionOrigin";

type Ctx = { db: any };

const MAX_HOPS = 6;
/** Prompt rows read looking for the person's words before a moment. */
const PROMPT_SCAN = 30;

const cap = (s: string) => (s.length > ORIGIN_TEXT_CAP ? { text: s.slice(0, ORIGIN_TEXT_CAP), truncated: true as const } : { text: s });

function launchedBy(c: any): Id<"conversations"> | null {
  return (c?.spawned_by_conversation_id ?? c?.parent_conversation_id ?? null) as Id<"conversations"> | null;
}

/** A person's own words in a prompt row, or null when a program or the harness wrote it. */
function typedText(m: any): string | null {
  if (m.role !== "user" || m.is_encrypted || m.queued === "program") return null;
  if (m.tool_results?.length) return null;
  const content: string = m.content ?? "";
  if (!isNavigableUserMessage(m) || isUserMessageNoise(content)) return null;
  const own = stripPastedContent(stripContextTags(ownText(content))).trim();
  return own || null;
}

/** A person's words, null when the conversation has none, or "capped" when the scan stopped before it could say. */
type Words = { m: any; text: string } | null | "capped";

/** The first typed row in one direction of the prompt index, read one row at a time and never past PROMPT_SCAN. */
async function firstTyped(q: AsyncIterable<any>): Promise<Words> {
  let n = 0;
  for await (const m of q) {
    const text = typedText(m);
    if (text) return { m, text };
    if (++n >= PROMPT_SCAN) return "capped";
  }
  return null;
}

/** The last thing a person typed in a conversation at or before `before`, else the first thing after. */
async function personWords(ctx: Ctx, conv: any, before: number): Promise<Words> {
  const indexed = conv.nav_prompts_indexed_at !== undefined;
  const range = (order: "asc" | "desc", bound: (q: any) => any) =>
    (indexed
      ? ctx.db.query("messages").withIndex("by_conversation_nav_prompt", (q: any) => bound(q.eq("conversation_id", conv._id).eq("nav_prompt", true)))
      : ctx.db.query("messages").withIndex("by_conversation_role_timestamp", (q: any) => bound(q.eq("conversation_id", conv._id).eq("role", "user")))
    ).order(order);
  const back = await firstTyped(range("desc", (q) => q.lte("timestamp", before)));
  if (back && back !== "capped") return back;
  const on = await firstTyped(range("asc", (q) => q.gt("timestamp", before)));
  return on ?? back;
}

async function nameOf(ctx: Ctx, userId: Id<"users"> | undefined): Promise<string | undefined> {
  if (!userId) return undefined;
  const u = await ctx.db.get(userId);
  return u ? (u.name ?? u.github_username ?? u.email?.split("@")[0]) : undefined;
}

/** A conversation's newest prompt rows, newest first, read once per batch; `whole` when they are all it has. */
type Recent = { rows: Array<{ m: any; text: string | null }>; whole: boolean };

/** One batch's shared reads: each decision's origin by (task, asking session), and each conversation's newest prompts,
 *  so cards from many workers under one lead read the lead's prompts once whatever moment each one asks about. */
export type OriginMemo = { origins: Map<string, Promise<DecisionOrigin>>; recent: Map<string, Promise<Recent>>; scans: number };
export const newOriginMemo = (): OriginMemo => ({ origins: new Map(), recent: new Map(), scans: 0 });

/** The decision's origin, memoized per (task, asking session) so a batch of one run's cards reads it once. */
export function decisionOrigin(ctx: Ctx, row: { task_id?: Id<"tasks">; conversation_id: Id<"conversations">; created_at: number }, viewerId: Id<"users">, memo: OriginMemo = newOriginMemo()): Promise<DecisionOrigin> {
  const key = `${row.task_id ?? ""}|${row.conversation_id}`;
  const hit = memo.origins.get(key);
  if (hit) return hit;
  const p = resolve(ctx, row, viewerId, memo);
  memo.origins.set(key, p);
  return p;
}

function promptRange(ctx: Ctx, conv: any) {
  return conv.nav_prompts_indexed_at !== undefined
    ? ctx.db.query("messages").withIndex("by_conversation_nav_prompt", (q: any) => q.eq("conversation_id", conv._id).eq("nav_prompt", true))
    : ctx.db.query("messages").withIndex("by_conversation_role_timestamp", (q: any) => q.eq("conversation_id", conv._id).eq("role", "user"));
}

/** The person's words at `before` in a conversation, answered from its newest prompts (read once per batch); only a
 *  moment older than that window reads the index again, and then lazily, stopping at the first typed row. */
async function wordsOnce(ctx: Ctx, conv: any, before: number, memo: OriginMemo): Promise<Words> {
  const key = String(conv._id);
  let recent: Promise<Recent> | undefined = memo.recent.get(key);
  if (!recent) {
    memo.scans++;
    recent = promptRange(ctx, conv).order("desc").take(PROMPT_SCAN).then((ms: any[]): Recent => ({ rows: ms.map((m) => ({ m, text: typedText(m) })), whole: ms.length < PROMPT_SCAN }));
    memo.recent.set(key, recent!);
  }
  const { rows, whole }: Recent = await recent!;
  const at = rows.find((r) => r.text && r.m.timestamp <= before);
  if (at) return { m: at.m, text: at.text! };
  if (!whole) return personWords(ctx, conv, before);
  // The window is the whole history and nothing was typed by the moment: the first thing typed after it.
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].text && rows[i].m.timestamp > before) return { m: rows[i].m, text: rows[i].text! };
  return null;
}

async function resolve(ctx: Ctx, row: { task_id?: Id<"tasks">; conversation_id: Id<"conversations">; created_at: number }, viewerId: Id<"users">, memo: OriginMemo): Promise<DecisionOrigin> {
  const hops: DecisionOriginHop[] = [];
  const task = row.task_id ? await ctx.db.get(row.task_id) : null;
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
  let convId: Id<"conversations"> | null = (task?.created_from_conversation as Id<"conversations"> | undefined) ?? row.conversation_id;
  let before = task ? task._creationTime : row.created_at;
  let raw: DecisionOriginRaw | null = null;
  // The search stopped at a limit (hops, or a scan cap) rather than at the chain's start.
  let exhausted = false;
  const chain: DecisionOriginHop[] = [];
  const seen = new Set<string>();
  for (let i = 0; convId && i < MAX_HOPS && !seen.has(String(convId)); i++) {
    seen.add(String(convId));
    const conv = await ctx.db.get(convId);
    if (!conv) break;
    const readable = await canAccessConversation(ctx, viewerId, conv);
    const parent = launchedBy(conv);
    chain.unshift({ kind: "session", conversation_id: String(conv._id), title: readable ? conv.title : undefined, launched: !!parent, readable });
    if (!readable) break;
    // A program started this session, so its words are a brief: look in the session that launched it, at the moment it did.
    const own = parent ? null : await wordsOnce(ctx, conv, before, memo);
    if (own === "capped") { exhausted = true; break; }
    if (own) {
      raw = {
        kind: "message",
        ...cap(own.text),
        by_user_id: String(own.m.from_user_id ?? conv.user_id),
        by_name: await nameOf(ctx, own.m.from_user_id ?? conv.user_id),
        at: own.m.timestamp,
        conversation_id: String(conv._id),
        conversation_title: conv.title,
        message_id: String(own.m._id),
      };
      break;
    }
    before = conv._creationTime;
    convId = parent;
  }
  if (!raw && convId && !seen.has(String(convId)) && chain.length >= MAX_HOPS) exhausted = true;
  hops.push(...chain);
  if (taskHop) {
    // The task sits where it was filed: after the session it came from, before the session that asked.
    const filedFrom = task?.created_from_conversation ? String(task.created_from_conversation) : null;
    const at = filedFrom ? hops.findIndex((h) => h.kind === "session" && h.conversation_id === filedFrom) : -1;
    hops.splice(at >= 0 ? at + 1 : hops.length, 0, taskHop);
    // A task filed elsewhere than the asking session: the asking session follows it.
    if (filedFrom && filedFrom !== String(row.conversation_id) && !hops.some((h) => h.kind === "session" && h.conversation_id === String(row.conversation_id))) {
      const asker = await ctx.db.get(row.conversation_id);
      if (asker) {
        const readable = await canAccessConversation(ctx, viewerId, asker);
        hops.push({ kind: "session", conversation_id: String(asker._id), title: readable ? asker.title : undefined, launched: !!launchedBy(asker), readable });
      }
    }
  }
  // No person's words reachable: the task as it was filed is the rawest thing there is.
  // Its body only for a viewer the task's own workspace admits: a card can be routed to someone it is not readable by.
  if (!raw && task?.description && (await canAccessTask(ctx, viewerId, task))) {
    raw = { kind: "task", ...cap(task.description), by_name: await nameOf(ctx, task.user_id), at: task._creationTime, task_short_id: task.short_id };
  }
  return { raw, hops, ...(exhausted && !raw ? { exhausted: true } : {}) };
}
