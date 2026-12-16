// The opt-in buried-asks observer. After a settle with new assistant text, one
// cheap model pass reads a bounded tail and the session's cards. It files zero
// to three silent suggestions, and later passes withdraw handled ones.
//
// A suggestion reuses session_decisions with status "suggested" and an observer
// record. Existing pending-card queues, counts and pushes skip that status. No
// decision_inbox row or notification is written. Dismissed and resolved rows
// keep their fingerprints so the same ask does not come back. A session that
// ends, or an owner who switches the observer off, closes the open ones.
//
// No Convex functions live here. idleSummary.ts supplies the input, claim and
// write, modelCalls.ts makes the metered call, dispatch.ts handles the two
// writes and functions.ts watches for a session's end.
import { CHEAP_MODEL } from "@codecast/shared/contracts/modelOptions";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";
import type { Doc, Id } from "../_generated/dataModel";
import { humanStarterUser } from "../sessionOwners";
import { checkRateLimit, RateLimitError, refundRateLimit } from "../rateLimit";

type Ctx = { db: any };

export const OBSERVER_MAX_SUGGESTIONS = 3;
const OBSERVER_READ_CAP = OBSERVER_MAX_SUGGESTIONS * 2;
export const OBSERVER_SCAN_MESSAGES = 80;
export const OBSERVER_TAIL_CHARS = 12_000;
export const OBSERVER_HEAD_CHARS = 400;
export const OBSERVER_END_CHARS = 1_100;
export const OBSERVER_CARDS_PER_STATUS = 6;
export const OBSERVER_SUGGESTIONS_SHOWN = 20;
export const OBSERVER_CARD_CHARS = 200;
/** One pass per conversation in this window, and this many paid ones per owner a day. */
export const OBSERVER_MIN_INTERVAL_MS = 10 * 60_000;
export const OBSERVER_DAILY_PASSES = 50;
/** Open suggestions the owner's reactive feed reads, newest first. */
export const OBSERVER_FEED_CAP = 100;
/** Open suggestions one mutation closes when the switch goes off. */
export const OBSERVER_CLOSE_BATCH = 200;
export const OBSERVER_MAX_TOKENS = 800;
export const SAME_ASK_OVERLAP = 0.6;
export const SAME_ANCHOR_OVERLAP = 0.3;

const AGENT_CARD_STATUSES = ["pending", "checking", "answered", "dismissed", "withdrawn"] as const;

export type ObserverTailMessage = { ref: string; id: string; role: "user" | "assistant"; content: string; at: number };
export type ObserverCard = { question: string; status: string };
export type ObserverSuggestionRef = { ref: string; id: string; question: string; state: "open" | "dismissed" | "resolved" };
export type ObserverInput = {
  conversation_id: Id<"conversations">;
  tail: ObserverTailMessage[];
  cards: ObserverCard[];
  suggested: ObserverSuggestionRef[];
  /** The newest assistant text this pass reads, and the watermark it leaves. */
  last_text_at: number;
};
export type ObserverPass = { suggestions: Array<{ question: string; evidence: string[] }>; handled: string[] };

export const ASK_OBSERVER_PROMPT = `You watch a coding agent's conversation with a person and list asks the person may have missed: a question, a choice, an approval or an item handed to the person that is still open, most of all one buried under later turns.

Rules:
- Only asks directed at the person. Never the agent's own plans, findings, progress or next steps.
- Skip an ask the person answered, or that a later message settled, withdrew or made moot.
- Skip an ask that a card in CARDS covers, whatever its status, or that a suggestion in SUGGESTED covers, whatever its state.
- Zero is the usual answer. At most ${OBSERVER_MAX_SUGGESTIONS}, the most consequential first.
- question: one imperative line for the person, under 120 characters, starting with a verb.
- evidence: refs of the messages that make the ask (m1, m2, ...), earliest first.
- handled: refs of OPEN items in SUGGESTED (s1, s2, ...) that a later message answered, settled or made moot.
Answer with the JSON object only.`;

export const OBSERVER_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["suggestions", "handled"],
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "evidence"],
        properties: {
          question: { type: "string", description: "One imperative line for the person, under 120 characters." },
          evidence: { type: "array", items: { type: "string" }, description: "Message refs (m1, m2, ...) that make the ask." },
        },
      },
    },
    handled: { type: "array", items: { type: "string" }, description: "Refs (s1, s2, ...) of open suggestions a later message handled." },
  },
} as const;

function clipMessage(text: string): string {
  const t = text.trim();
  if (t.length <= OBSERVER_HEAD_CHARS + OBSERVER_END_CHARS) return t;
  return `${t.slice(0, OBSERVER_HEAD_CHARS)}\n[... ${t.length - OBSERVER_HEAD_CHARS - OBSERVER_END_CHARS} chars cut ...]\n${t.slice(-OBSERVER_END_CHARS)}`;
}

/** Newest readable rows become an oldest-first, character-bounded tail. */
export function shapeObserverTail(newestFirst: Array<{ _id: string; role?: string; content?: string | null; timestamp?: number; _creationTime?: number }>): ObserverTailMessage[] {
  const kept: Omit<ObserverTailMessage, "ref">[] = [];
  let used = 0;
  for (const m of newestFirst) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const content = clipMessage(m.content ?? "");
    if (!content) continue;
    if (kept.length && used + content.length > OBSERVER_TAIL_CHARS) break;
    used += content.length;
    kept.push({ id: String(m._id), role: m.role, content, at: m.timestamp ?? m._creationTime ?? 0 });
  }
  return kept.reverse().map((m, i) => ({ ...m, ref: `m${i + 1}` }));
}

export function buildObserverPrompt(input: Pick<ObserverInput, "tail" | "cards" | "suggested">): string {
  const cards = input.cards.length ? input.cards.map((c) => `- [${c.status}] ${c.question.slice(0, OBSERVER_CARD_CHARS)}`).join("\n") : "(none)";
  const suggested = input.suggested.length ? input.suggested.map((s) => `- ${s.ref} [${s.state}] ${s.question}`).join("\n") : "(none)";
  const turns = input.tail.map((m) => `<${m.ref} ${m.role}>\n${m.content}\n</${m.ref}>`).join("\n\n");
  return `${ASK_OBSERVER_PROMPT}\n\nCARDS (the agent's own cards):\n${cards}\n\nSUGGESTED (earlier suggestions of yours):\n${suggested}\n\nCONVERSATION (oldest first):\n${turns}`;
}

export function observerRequest(input: Pick<ObserverInput, "tail" | "cards" | "suggested">) {
  return { model: CHEAP_MODEL, max_tokens: OBSERVER_MAX_TOKENS, prompt: buildObserverPrompt(input), output_schema: OBSERVER_OUTPUT_SCHEMA as unknown as Record<string, unknown> };
}

/** Map model refs back to real ids. Unknown refs and evidence-free asks drop. */
export function parseObserverReply(json: unknown, input: Pick<ObserverInput, "tail" | "suggested">): ObserverPass {
  const out: ObserverPass = { suggestions: [], handled: [] };
  if (!json || typeof json !== "object") return out;
  const msgs = new Map(input.tail.map((m) => [m.ref, m.id]));
  const open = new Map(input.suggested.filter((s) => s.state === "open").map((s) => [s.ref, s.id]));
  const raw = json as { suggestions?: unknown; handled?: unknown };
  for (const s of Array.isArray(raw.suggestions) ? raw.suggestions : []) {
    const question = typeof s?.question === "string" ? s.question.trim().replace(/\s+/g, " ").slice(0, 120) : "";
    const evidence = (Array.isArray(s?.evidence) ? s.evidence : []).map((r: unknown) => msgs.get(String(r).trim())).filter((id: string | undefined): id is string => !!id);
    if (question && evidence.length) out.suggestions.push({ question, evidence: [...new Set<string>(evidence)] });
    if (out.suggestions.length >= OBSERVER_READ_CAP) break;
  }
  for (const r of Array.isArray(raw.handled) ? raw.handled : []) {
    const id = open.get(String(r).trim());
    if (id && !out.handled.includes(id)) out.handled.push(id);
  }
  return out;
}

const STOPWORDS = new Set(["the", "and", "for", "you", "your", "this", "that", "with", "from", "into", "should", "would", "whether", "which", "what", "about", "please", "now", "before", "after"]);

/** Stable content words, used to recognize a rephrased ask. */
export function askFingerprint(question: string): string {
  const words = question.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return [...new Set(words)].sort().join(" ");
}

export function sameAsk(a: string, b: string, overlap = SAME_ASK_OVERLAP): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const x = new Set(a.split(" "));
  const y = new Set(b.split(" "));
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= overlap;
}

type ObserverRow = Pick<Doc<"session_decisions">, "_id" | "observer">;

/** Pure reconciliation for one pass, including the three-open-suggestion cap. */
export function planObserverWrites(pass: ObserverPass, existing: ObserverRow[], agentCards: Array<{ question: string }>): { insert: Array<{ question: string; evidence: string[]; fingerprint: string }>; resolve: string[] } {
  const cardPrints = agentCards.map((c) => askFingerprint(c.question));
  const handled = new Set(pass.handled.map(String));
  const resolve: string[] = [];
  for (const r of existing) {
    if (r.observer?.state !== "open") continue;
    if (handled.has(String(r._id)) || cardPrints.some((p) => sameAsk(p, r.observer!.fingerprint))) resolve.push(String(r._id));
  }
  const stillOpen = existing.filter((r) => r.observer?.state === "open" && !resolve.includes(String(r._id))).length;
  const known = existing.filter((r) => r.observer).map((r) => ({ print: r.observer!.fingerprint, anchor: r.observer!.evidence[0] }));
  const insert: Array<{ question: string; evidence: string[]; fingerprint: string }> = [];
  for (const s of pass.suggestions) {
    if (stillOpen + insert.length >= OBSERVER_MAX_SUGGESTIONS) break;
    const fingerprint = askFingerprint(s.question);
    if (!fingerprint) continue;
    if (cardPrints.some((p) => sameAsk(p, fingerprint))) continue;
    if (known.some((k) => sameAsk(k.print, fingerprint) || (!!k.anchor && k.anchor === s.evidence[0] && sameAsk(k.print, fingerprint, SAME_ANCHOR_OVERLAP)))) continue;
    known.push({ print: fingerprint, anchor: s.evidence[0] });
    insert.push({ ...s, fingerprint });
  }
  return { insert, resolve };
}

/** The session's own cards, including settled ones that suppress a re-ask. */
async function agentCardsOf(ctx: Ctx, conversationId: Id<"conversations">, perStatus?: number): Promise<Doc<"session_decisions">[]> {
  const out: Doc<"session_decisions">[] = [];
  for (const status of AGENT_CARD_STATUSES) {
    const query = ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).order("desc");
    const rows = await (perStatus === undefined ? query.collect() : query.take(perStatus));
    out.push(...rows.filter((r: Doc<"session_decisions">) => !isPriorityCard(r)));
  }
  return out;
}

async function suggestionsOf(ctx: Ctx, conversationId: Id<"conversations">, limit?: number): Promise<Doc<"session_decisions">[]> {
  const query = ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "suggested")).order("desc");
  return limit === undefined ? query.collect() : query.take(limit);
}

/** The primary human owner, whose per-user opt-in and suggestion feed apply. */
async function observerOwner(ctx: Ctx, conv: Doc<"conversations">): Promise<Doc<"users"> | null> {
  const id = conv.owner_user_id ?? (await humanStarterUser(ctx, conv))?._id;
  return id ? await ctx.db.get(id) : null;
}

/** Killed or completed. A Close is neither (shared closedSession): it may
 *  leave the agent running, and its asks outlive it. */
function sessionOver(conv: Doc<"conversations">): boolean {
  return !!conv.inbox_killed_at || conv.status === "completed";
}

const claimedRecently = (conv: Doc<"conversations">, now: number) => now - (conv.ask_observer_claimed_at ?? 0) < OBSERVER_MIN_INTERVAL_MS;
/** A trailing run is scheduled and has not fired yet. */
const trailingPending = (conv: Doc<"conversations">, now: number) => (conv.ask_observer_trailing_at ?? 0) > now;

/** Input for one pass, or null when opt-in or the new-text gate says no, or a
 *  trailing run already waits out the interval. */
export async function askObserverInputCore(ctx: Ctx, conversationId: Id<"conversations">, readable: (m: any) => boolean, now: number): Promise<ObserverInput | null> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conv?.session_id || conv.is_subagent || conv.is_workflow_sub || sessionOver(conv)) return null;
  if (!(await observerOwner(ctx, conv))?.ask_observer_enabled) return null;
  if (claimedRecently(conv, now) && trailingPending(conv, now)) return null;
  const rows = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId)).order("desc").take(OBSERVER_SCAN_MESSAGES);
  const newestFirst = rows.filter(readable);
  const lastText = newestFirst.find((m: any) => m.role === "assistant");
  if (!lastText) return null;
  const last_text_at: number = lastText.timestamp ?? lastText._creationTime ?? 0;
  if ((conv.ask_observer_last_text_at ?? -1) >= last_text_at) return null;
  const tail = shapeObserverTail(newestFirst);
  const cards = (await agentCardsOf(ctx, conversationId, OBSERVER_CARDS_PER_STATUS)).map((c) => ({ question: c.question, status: c.status }));
  const suggested = (await suggestionsOf(ctx, conversationId, OBSERVER_SUGGESTIONS_SHOWN))
    .filter((r) => r.observer)
    .map((r, i) => ({ ref: `s${i + 1}`, id: String(r._id), question: r.question, state: r.observer!.state }));
  return { conversation_id: conversationId, tail, cards, suggested, last_text_at };
}

/** The pass is this caller's, or the caller schedules one trailing run. */
export type ObserverClaim = { claimed_at: number } | { retry_in: number } | null;

/** Take the right to run one pass, before the model call. Null when the
 *  watermark has moved, a trailing run is already pending or the owner's day is
 *  spent. Inside the interval the first settle with new text books the trailing
 *  run that reads it, so the last settle of a burst is not lost. */
export async function claimObserverPassCore(ctx: Ctx, args: { conversation_id: Id<"conversations">; last_text_at: number }, now: number): Promise<ObserverClaim> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(args.conversation_id);
  if (!conv || sessionOver(conv)) return null;
  if ((conv.ask_observer_last_text_at ?? -1) >= args.last_text_at) return null;
  const owner = await observerOwner(ctx, conv);
  if (!owner?.ask_observer_enabled) return null;
  if (claimedRecently(conv, now)) {
    if (trailingPending(conv, now)) return null;
    const at = conv.ask_observer_claimed_at! + OBSERVER_MIN_INTERVAL_MS;
    await ctx.db.patch(conv._id, { ask_observer_trailing_at: at });
    return { retry_in: at - now };
  }
  try {
    await checkRateLimit(ctx as any, owner._id, "askObserverPass", OBSERVER_DAILY_PASSES, 1, 24 * 60 * 60_000, now);
  } catch (error) {
    if (error instanceof RateLimitError) return null;
    throw error;
  }
  await ctx.db.patch(conv._id, { ask_observer_claimed_at: now });
  return { claimed_at: now };
}

/** Give back a claim that paid for nothing, and its daily pass, so the next
 *  settle may retry. */
export async function releaseObserverPassCore(ctx: Ctx, args: { conversation_id: Id<"conversations">; claimed_at: number }): Promise<void> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(args.conversation_id);
  if (conv?.ask_observer_claimed_at !== args.claimed_at) return;
  await ctx.db.patch(conv._id, { ask_observer_claimed_at: undefined });
  const owner = await observerOwner(ctx, conv);
  if (owner) await refundRateLimit(ctx as any, owner._id, "askObserverPass", args.claimed_at);
}

// observer.at is the suggestion's creation time, so an optimistic state change
// reconciles with the identical server object. resolved_at is when.
async function resolveSuggestion(db: any, row: Doc<"session_decisions">, now: number): Promise<void> {
  if (row.observer?.state === "open") await db.patch(row._id, { observer: { ...row.observer, state: "resolved" }, resolved_at: now });
}

/** A session that is killed or completes keeps no open suggestion. Watched at
 *  the write itself (functions.ts), as a close's adoptions are
 *  (lib/adoptionRelease), so every such path is covered. A conversation no
 *  pass has read holds none, so this costs one read and no query. */
export function makeObserverCloseDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    insert: (...args: any[]) => db.insert(...args),
    replace: (...args: any[]) => db.replace(...args),
    delete: (...args: any[]) => db.delete(...args),
    async patch(id: any, fields: any) {
      const res = await db.patch(id, fields);
      const ends = !!fields && (!!fields.inbox_killed_at || fields.status === "completed");
      if (!ends || !rawDb.normalizeId("conversations", String(id))) return res;
      if ((await rawDb.get(id))?.ask_observer_last_text_at === undefined) return res;
      // A pass keeps at most OBSERVER_MAX_SUGGESTIONS open, inside this cap.
      const open = await db.query("session_decisions").withIndex("by_conversation_observer_state", (q: any) => q.eq("conversation_id", id).eq("observer.state", "open")).take(OBSERVER_READ_CAP);
      const now = Date.now();
      for (const row of open) await resolveSuggestion(db, row, now);
      return res;
    },
  };
}

/** Apply one pass atomically and advance the conversation's watermark. */
export async function applyObserverPassCore(ctx: Ctx, args: { conversation_id: Id<"conversations">; last_text_at: number } & ObserverPass, now: number): Promise<{ inserted: number; resolved: number }> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(args.conversation_id);
  // The session may have ended while the model was answering.
  if (!conv?.session_id || sessionOver(conv)) return { inserted: 0, resolved: 0 };
  const owner = await observerOwner(ctx, conv);
  if (!owner?.ask_observer_enabled) return { inserted: 0, resolved: 0 };
  if ((conv.ask_observer_last_text_at ?? -1) >= args.last_text_at) return { inserted: 0, resolved: 0 };
  await ctx.db.patch(conv._id, { ask_observer_last_text_at: args.last_text_at });
  // The prompt is bounded, but dedupe is not: every earlier card and dismissal
  // participates, so an old settled ask cannot slip back in past a history cap.
  const existing = await suggestionsOf(ctx, args.conversation_id);
  const plan = planObserverWrites(args, existing, await agentCardsOf(ctx, args.conversation_id));
  for (const id of plan.resolve) {
    const row = existing.find((r: Doc<"session_decisions">) => String(r._id) === id);
    if (row) await resolveSuggestion(ctx.db, row, now);
  }
  for (const s of plan.insert) {
    await ctx.db.insert("session_decisions", {
      conversation_id: conv._id,
      session_id: conv.session_id,
      user_id: owner._id,
      question: s.question,
      options: [],
      blocking: false,
      silent: true,
      status: "suggested",
      observer: { fingerprint: s.fingerprint, evidence: s.evidence, state: "open", at: now },
      asked_user_ids: [],
      created_at: now,
      asked_message_count: conv.message_count,
      session_title: conv.title,
      project_path: conv.project_path,
    });
  }
  return { inserted: plan.insert.length, resolved: plan.resolve.length };
}

/** Dismiss only the owner's open suggestion. Its fingerprint stays on record. */
export async function dismissObserverSuggestionCore(ctx: Ctx, userId: Id<"users">, decisionId: string): Promise<{ ok: boolean }> {
  const id = ctx.db.normalizeId("session_decisions", decisionId);
  const row: Doc<"session_decisions"> | null = id ? await ctx.db.get(id) : null;
  if (!row || row.status !== "suggested" || row.observer?.state !== "open" || String(row.user_id) !== String(userId)) return { ok: false };
  await ctx.db.patch(row._id, { observer: { ...row.observer, state: "dismissed" }, resolved_at: Date.now(), resolved_by: userId });
  return { ok: true };
}

/** Close one batch of an owner's open suggestions, unless the switch is back
 *  on. True when more may remain. */
export async function closeOwnerSuggestionsCore(ctx: Ctx, userId: Id<"users">, now: number): Promise<boolean> {
  if ((await ctx.db.get(userId))?.ask_observer_enabled) return false;
  const open = await ctx.db.query("session_decisions").withIndex("by_user_observer_state", (q: any) => q.eq("user_id", userId).eq("observer.state", "open")).take(OBSERVER_CLOSE_BATCH);
  for (const row of open) await resolveSuggestion(ctx.db, row, now);
  return open.length === OBSERVER_CLOSE_BATCH;
}

/** Per-user opt-in. Off stores nothing and closes what was open; true asks the
 *  caller to schedule the rest (closeAskObserverSuggestions). */
export async function setAskObserverFor(ctx: Ctx, userId: Id<"users">, enabled: boolean): Promise<boolean> {
  await ctx.db.patch(userId, { ask_observer_enabled: enabled || undefined });
  return !enabled && (await closeOwnerSuggestionsCore(ctx, userId, Date.now()));
}
