import { threadStateShown, threadStateCardLine } from "@codecast/shared/contracts";
import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { ATTEMPT_LIMIT_MS, CALL_LIMIT_MS, evidenceOf, gatherEvidence, overviewDue, overviewRequest, readOverview, type Excerpt } from "./lib/sessionOverview";
import { overviewValue, type Overview } from "./lib/sessionOverviewShape";
import { approxMessageBytes, MESSAGE_SCAN_BYTE_LIMIT } from "./userMessagesFilter";
import { v } from "convex/values";
import { query, action, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { canAccessConversation } from "./lib/access";
import { isLowSignalPrompt } from "./lib/titleText";
import { CHEAP_MODEL, callModel, callModelMetered } from "./lib/anthropic";
import type { VendorGate } from "./lib/vendorGuard";

// Story and Summary are chunked first-person retellings of a session. Rather
// than summarize every message (which just reproduces the conversation at 1:1),
// the conversation is cut into a handful of BEATS — each beat spans several
// turns and gets one short narrative in the author's own voice, anchored to the
// user prompt that opens it. Summary is the same idea one level up: the beats
// are grouped into a few PHASES. Both are cached as JSON and regenerate when the
// conversation has grown enough.

const MAX_USER_ROWS = 600;
const MAX_ASSISTANT_ROWS = 1500;
// Regenerate once this many messages arrived since the cached level was built.
export const STALE_AFTER = 15;
// Concurrency for the per-beat Haiku calls.
const HAIKU_BATCH = 6;

export type Beat = {
  heading: string;
  body: string;
  anchor_prompt: string;
  anchor_message_id: string;
  anchor_timestamp: number;
};

function clip(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + "…";
}

function hasStoryText(m: { content?: string; tool_results?: unknown[] }): boolean {
  return !!m.content && m.content.trim().length > 0 && !m.tool_results?.length;
}

async function fetchRows(ctx: { db: any }, conversationId: string) {
  const byRole = (role: "user" | "assistant", cap: number) =>
    ctx.db
      .query("messages")
      .withIndex("by_conversation_role_timestamp", (q: any) =>
        q.eq("conversation_id", conversationId).eq("role", role)
      )
      .filter((q: any) => q.neq(q.field("content"), undefined))
      .take(cap);
  const [userRows, assistantRows] = await Promise.all([
    byRole("user", MAX_USER_ROWS),
    byRole("assistant", MAX_ASSISTANT_ROWS),
  ]);
  const rows = [
    ...userRows.filter((m: any) => hasStoryText(m) && !isLowSignalPrompt(m.content)),
    ...assistantRows.filter((m: any) => hasStoryText(m)),
  ].sort((a: any, b: any) => a.timestamp - b.timestamp);
  return rows.map((m: any) => ({ id: m._id as string, role: m.role as string, content: m.content as string, ts: m.timestamp as number }));
}

type Row = { id: string; role: string; content: string; ts: number };
type Turn = { promptId: string; promptTs: number; prompt: string; assistant: string[] };

// A turn = one user prompt plus all the assistant text up to the next prompt.
function buildTurns(rows: Row[]): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  for (const r of rows) {
    if (r.role === "user") {
      cur = { promptId: r.id, promptTs: r.ts, prompt: r.content, assistant: [] };
      turns.push(cur);
    } else if (r.role === "assistant") {
      if (!cur) {
        cur = { promptId: r.id, promptTs: r.ts, prompt: "", assistant: [] };
        turns.push(cur);
      }
      cur.assistant.push(r.content);
    }
  }
  return turns;
}

// Split a list into `count` contiguous, near-even groups.
function chunkInto<T>(items: T[], count: number): T[][] {
  if (items.length === 0) return [];
  const n = Math.max(1, Math.min(count, items.length));
  const per = Math.ceil(items.length / n);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += per) out.push(items.slice(i, i + per));
  return out;
}

// How many beats / phases to target for a session of this size. Sub-linear so a
// long session reads as a tight story, not a transcript.
function beatCount(turnCount: number): number {
  if (turnCount <= 6) return turnCount;
  return Math.min(16, Math.max(6, Math.round(turnCount / 2.5)));
}
function phaseCount(beatCount: number): number {
  if (beatCount <= 4) return Math.max(1, beatCount);
  return Math.min(6, Math.max(3, Math.round(beatCount / 3)));
}

async function requireAccess(ctx: any, conversationId: string) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const conv = await ctx.db.get(conversationId);
  if (!conv) return null;
  if (!(await canAccessConversation(ctx, userId, conv))) return null;
  return conv;
}

// ── Read queries ─────────────────────────────────────────────────────────────

function readLevel(row: any, level: "story" | "summary", currentCount: number) {
  const raw = row?.[level] as string | undefined;
  const builtAt = (row?.[`${level}_message_count`] as number | undefined) ?? 0;
  let items: Beat[] = [];
  if (raw) {
    try { items = JSON.parse(raw); } catch { items = []; }
  }
  return {
    items,
    generated_at: row?.generated_at ?? null,
    message_count: builtAt,
    stale: !raw || currentCount - builtAt >= STALE_AFTER,
  };
}

export const getStory = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conv = await requireAccess(ctx, args.conversation_id);
    if (!conv) return null;
    const row = await ctx.db
      .query("conversation_summaries")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id))
      .unique();
    return readLevel(row, "story", conv.message_count ?? 0);
  },
});

export const getSummary = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conv = await requireAccess(ctx, args.conversation_id);
    if (!conv) return null;
    const row = await ctx.db
      .query("conversation_summaries")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id))
      .unique();
    return readLevel(row, "summary", conv.message_count ?? 0);
  },
});

// ── Generation inputs ────────────────────────────────────────────────────────

export const getStoryInput = internalQuery({
  args: { conversation_id: v.id("conversations"), user_id: v.id("users") },
  handler: async (ctx, args) => {
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return null;
    if (!(await canAccessConversation(ctx, args.user_id, conv))) return null;
    const rows = await fetchRows(ctx, args.conversation_id);
    // Only stretches with real assistant work make a beat — a prompt with no
    // reply (rapid-fire user messages, a trailing prompt) has nothing to
    // condense and would make the model emit a refusal on an empty input.
    const turns = buildTurns(rows).filter((t) => t.assistant.length > 0);
    return { turns, message_count: conv.message_count ?? rows.length };
  },
});

export const getCachedStory = internalQuery({
  args: { conversation_id: v.id("conversations"), user_id: v.id("users") },
  handler: async (ctx, args) => {
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return null;
    if (!(await canAccessConversation(ctx, args.user_id, conv))) return null;
    const row = await ctx.db
      .query("conversation_summaries")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id))
      .unique();
    let beats: Beat[] = [];
    if (row?.story) { try { beats = JSON.parse(row.story); } catch { beats = []; } }
    // The count the beats were BUILT at, not the session's count now: a
    // summary made from these beats covers that many messages and no more.
    const builtAt = (row?.story_message_count as number | undefined) ?? 0;
    return { beats, message_count: builtAt, stale: beats.length === 0 || (conv.message_count ?? 0) - builtAt >= STALE_AFTER };
  },
});

export const writeLevel = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    level: v.union(v.literal("story"), v.literal("summary")),
    json: v.string(),
    message_count: v.number(),
    generated_at: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("conversation_summaries")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id))
      .unique();
    const patch: Record<string, unknown> = {
      [args.level]: args.json,
      [`${args.level}_message_count`]: args.message_count,
      generated_at: args.generated_at,
      model: CHEAP_MODEL,
    };
    if (existing) await ctx.db.patch(existing._id, patch);
    else await ctx.db.insert("conversation_summaries", { conversation_id: args.conversation_id, ...patch } as any);
  },
});

// ── Haiku ────────────────────────────────────────────────────────────────────

async function callHaiku(gate: VendorGate, prompt: string, maxTokens: number): Promise<string | null> {
  const reply = await callModel({ prompt, max_tokens: maxTokens, label: "storyMode Haiku", gate });
  return reply ? stripModelPreamble(reply.text) : null;
}

// Haiku sometimes prefixes a reasoning block despite instructions. Drop a
// leading <analysis>/<thinking> block; leave a genuine answer untouched.
export function stripModelPreamble(text: string): string {
  const stripped = text.replace(/^\s*<(analysis|thinking)>[\s\S]*?<\/\1>\s*/i, "");
  return stripped.trim() || text.trim();
}

// Parse a "heading line, blank line, markdown body" response. Markdown bodies
// carry their own newlines/structure, so a delimiter format is far more robust
// than JSON (no escaping of multi-paragraph markdown). The first non-empty line
// is the heading (any leading '#' stripped); everything after it is the body.
export function parseHeadingBody(text: string): { heading?: string; body?: string } | null {
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  if (i >= lines.length) return null;
  const heading = lines[i].replace(/^#+\s*/, "").replace(/^\*\*|\*\*$/g, "").trim();
  const body = lines.slice(i + 1).join("\n").trim();
  if (!body) return null;
  return { heading, body };
}

const CONDENSE_RULES = `- This is a CONDENSATION of my own words, not a summary or report about me. Keep my exact voice and the tense I wrote in — my present-tense working voice ("I'll look at…", "I'm tracing…", "Turns out…", "Now I'll…"). Do NOT rewrite into past-tense retrospect. NEVER write "I was asked to", "The user", or otherwise narrate from the outside. Just say what I'm doing, shorter.
- Be CONCISE — the tightest version that still carries the substance. Cut every redundant word; don't pad to fill space. Favor a couple of short sentences or a tight list over multiple paragraphs.
- Keep light markdown where it earns its place (a short list, inline \`code\`, **bold**), matching how I wrote — but don't manufacture structure that wasn't there.
- Keep the concrete specifics — files, decisions, findings, results. Cut only repetition and filler.`;

const OUTPUT_FORMAT = `Output exactly: a short heading line (3-6 words, no markdown), then a blank line, then the condensed markdown body. Nothing else — no preamble, no JSON, no code fences.`;

function buildBeatPrompt(group: Turn[]): string {
  // Feed my own messages across this slice, in order, lightly clipped so their
  // paragraph/bullet structure survives for the model to mirror. The opening
  // request is context only — the UI shows it separately, so the body must not
  // restate it.
  const myMessages = group
    .flatMap((t) => t.assistant)
    .map((a) => clip(a, 900))
    .join("\n\n");
  const goal = clip(group[0]?.prompt || "", 300);
  return `Below are MY OWN messages from one stretch of a coding session (I am the assistant). Rewrite them as a shorter version of themselves — my condensed notes, in my own words.

${CONDENSE_RULES}
- Aim for roughly 40-80 words: a tight paragraph, or a few short bullets. Shorter is better.

${OUTPUT_FORMAT}

${goal ? `<context>This stretch was in response to: "${goal}". This is only so you know the goal — do NOT restate or narrate it.</context>\n` : ""}<my-messages>
${myMessages}
</my-messages>`;
}

function buildPhasePrompt(beats: Beat[]): string {
  const notes = beats.map((b) => `### ${b.heading}\n${b.body}`).join("\n\n");
  return `Below are already-condensed notes from several consecutive stretches of MY coding session, in order, in my own voice. Condense them AGAIN into one higher-level note for this whole phase — still my words.

- Keep my voice and present tense ("I'm consolidating…", "I traced…"). NEVER write "I was asked to" or narrate from the outside.
- This is a condensation of already-condensed notes — go a clear level UP: the throughline and only the few moves that matter, NOT the step-by-step detail. Name the key systems/files, drop the rest.
- VERY tight: aim for roughly 30-50 words — a sentence or two, or 2-3 short bullets. Noticeably shorter than any single input note.

${OUTPUT_FORMAT}

<notes>
${notes}
</notes>`;
}

async function mapBeats<T>(
  gate: VendorGate,
  items: T[][],
  buildPrompt: (group: T[]) => string,
  anchorOf: (group: T[]) => { anchor_prompt: string; anchor_message_id: string; anchor_timestamp: number },
): Promise<Beat[]> {
  const out: Beat[] = new Array(items.length);
  for (let i = 0; i < items.length; i += HAIKU_BATCH) {
    const slice = items.slice(i, i + HAIKU_BATCH);
    await Promise.all(
      slice.map(async (group, j) => {
        const idx = i + j;
        const anchor = anchorOf(group);
        try {
          const text = await callHaiku(gate, buildPrompt(group), 700);
          const parsed = text ? parseHeadingBody(text) : null;
          out[idx] = {
            heading: parsed?.heading?.trim() || "",
            body: parsed?.body?.trim() || "",
            ...anchor,
          };
        } catch (err) {
          console.error("storyMode beat failed:", err);
          out[idx] = { heading: "", body: "", ...anchor };
        }
      })
    );
  }
  return out.filter((b) => b && b.body);
}

// ── Generation actions ───────────────────────────────────────────────────────

export const generateStory = action({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<{ ok: boolean; beats: number }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { ok: false, beats: 0 };
    if (!process.env.ANTHROPIC_API_KEY) { console.error("ANTHROPIC_API_KEY not configured"); return { ok: false, beats: 0 }; }

    const input = await ctx.runQuery(internal.storyMode.getStoryInput, { conversation_id: args.conversation_id, user_id: userId });
    if (!input || input.turns.length === 0) return { ok: false, beats: 0 };

    const turns = input.turns as Turn[];
    const groups = chunkInto(turns, beatCount(turns.length));
    const beats = await mapBeats({ ctx, scope: { conversationId: args.conversation_id } }, groups, buildBeatPrompt, (g) => ({
      anchor_prompt: g[0].prompt,
      anchor_message_id: g[0].promptId,
      anchor_timestamp: g[0].promptTs,
    }));
    if (beats.length === 0) return { ok: false, beats: 0 };

    await ctx.runMutation(internal.storyMode.writeLevel, {
      conversation_id: args.conversation_id,
      level: "story",
      json: JSON.stringify(beats),
      message_count: input.message_count,
      generated_at: Date.now(),
    });
    return { ok: true, beats: beats.length };
  },
});

export const generateSummary = action({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<{ ok: boolean; phases: number }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { ok: false, phases: 0 };
    if (!process.env.ANTHROPIC_API_KEY) { console.error("ANTHROPIC_API_KEY not configured"); return { ok: false, phases: 0 }; }

    // Summary is built FROM the story beats. Ensure they exist and cover the session as it is now.
    let cached = await ctx.runQuery(internal.storyMode.getCachedStory, { conversation_id: args.conversation_id, user_id: userId });
    if (!cached || cached.stale) {
      await ctx.runAction(internal.storyMode.generateStoryInternal, { conversation_id: args.conversation_id, user_id: userId });
      cached = await ctx.runQuery(internal.storyMode.getCachedStory, { conversation_id: args.conversation_id, user_id: userId });
    }
    if (!cached || cached.beats.length === 0) return { ok: false, phases: 0 };

    const beats = cached.beats as Beat[];
    const groups = chunkInto(beats, phaseCount(beats.length));
    const phases = await mapBeats({ ctx, scope: { conversationId: args.conversation_id } }, groups, buildPhasePrompt, (g) => ({
      anchor_prompt: g[0].anchor_prompt,
      anchor_message_id: g[0].anchor_message_id,
      anchor_timestamp: g[0].anchor_timestamp,
    }));
    if (phases.length === 0) return { ok: false, phases: 0 };

    await ctx.runMutation(internal.storyMode.writeLevel, {
      conversation_id: args.conversation_id,
      level: "summary",
      json: JSON.stringify(phases),
      message_count: cached.message_count,
      generated_at: Date.now(),
    });
    return { ok: true, phases: phases.length };
  },
});

// Internal twin of generateStory so generateSummary can ensure beats exist
// without a second auth round-trip (it already holds the verified user id).
export const generateStoryInternal = internalAction({
  args: { conversation_id: v.id("conversations"), user_id: v.id("users") },
  handler: async (ctx, args): Promise<{ ok: boolean }> => {
    if (!process.env.ANTHROPIC_API_KEY) return { ok: false };
    const input = await ctx.runQuery(internal.storyMode.getStoryInput, { conversation_id: args.conversation_id, user_id: args.user_id });
    if (!input || input.turns.length === 0) return { ok: false };
    const turns = input.turns as Turn[];
    const groups = chunkInto(turns, beatCount(turns.length));
    const beats = await mapBeats({ ctx, scope: { conversationId: args.conversation_id } }, groups, buildBeatPrompt, (g) => ({
      anchor_prompt: g[0].prompt,
      anchor_message_id: g[0].promptId,
      anchor_timestamp: g[0].promptTs,
    }));
    if (beats.length === 0) return { ok: false };
    await ctx.runMutation(internal.storyMode.writeLevel, {
      conversation_id: args.conversation_id,
      level: "story",
      json: JSON.stringify(beats),
      message_count: input.message_count,
      generated_at: Date.now(),
    });
    return { ok: true };
  },
});

// The side panel shares the session's cache and access boundary with Story.
// Its own clock keeps a Story refresh from delaying an overview update.
async function overviewState(ctx: QueryCtx, id: Id<"conversations">, user: Id<"users">) {
  const conv = await ctx.db.get(id);
  if (!conv || !await canAccessConversation(ctx, user, conv)) return null;
  const row = await ctx.db.query("conversation_summaries")
    .withIndex("by_conversation_id", q => q.eq("conversation_id", id)).unique();
  const count = conv.message_count;
  const revision = conv.transcript_revision ?? 0;
  const due = overviewDue(count, revision, row?.overview, row?.overview_attempt);
  const status = threadStateShown(conv, count) && conv.thread_state
    ? `${conv.thread_state_status ?? ""} ${threadStateCardLine(conv.thread_state)}`.trim()
    : undefined;
  return { row, count, revision, due, indexed: !!conv.nav_prompts_indexed_at, status };
}

export const getOverview = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const user = await getAuthUserId(ctx);
    const state = user && await overviewState(ctx, args.conversation_id, user);
    if (!state) return null;
    return { overview: state.row?.overview ?? null, due: state.due, writing: !!state.row?.overview_attempt?.writing, failed: !!state.row?.overview_attempt?.failed };
  },
});

type OverviewDraft = Pick<Overview, "count" | "revision" | "through"> & {
  id: Id<"conversation_summaries">;
  attempt: number;
  status: string | undefined;
  lines: Excerpt[];
};

// One atomic reservation across tabs. Keep the last good draft while writing
// its replacement. Re-read prior citations from source to avoid recursively
// condensing a paraphrase and carrying a mistake through every revision.
export const beginOverview = internalMutation({
  // `retry`: the person asked again. Only a call still running holds that back.
  args: { conversation_id: v.id("conversations"), user: v.id("users"), retry: v.optional(v.boolean()) },
  handler: async (ctx, { conversation_id, user, retry }): Promise<OverviewDraft | null> => {
    const state = await overviewState(ctx, conversation_id, user);
    const now = Date.now();
    if (!state) return null;
    const { row, count, revision, indexed } = state;
    const last = row?.overview_attempt;
    const due = retry && !last?.writing && overviewDue(count, revision, row?.overview) !== null ? now : state.due;
    if (due === null || due > now) return null;
    const { lines, through } = await gatherEvidence({
      asks: order => (indexed
        ? ctx.db.query("messages").withIndex("by_conversation_nav_prompt", q => q.eq("conversation_id", conversation_id).eq("nav_prompt", true))
        : ctx.db.query("messages").withIndex("by_conversation_role_timestamp", q => q.eq("conversation_id", conversation_id).eq("role", "user"))
      ).order(order),
      replies: (order, { before, after } = {}) => ctx.db.query("messages")
        .withIndex("by_conversation_role_timestamp", q => {
          const range = q.eq("conversation_id", conversation_id).eq("role", "assistant");
          return before !== undefined ? range.lt("timestamp", before) : after !== undefined ? range.gt("timestamp", after) : range;
        }).order(order),
    });
    const shown = new Set<string>(lines.map(l => l.id));
    let historyBytes = 0;
    for (const step of row?.overview?.steps ?? []) {
      if (historyBytes >= MESSAGE_SCAN_BYTE_LIMIT) break;
      if (shown.has(step.id)) continue;
      const source = await ctx.db.get(step.id);
      if (source) historyBytes += approxMessageBytes(source);
      const entry = source?.conversation_id === conversation_id && evidenceOf(source);
      if (entry) lines.push(entry);
    }
    const id = row?._id ?? await ctx.db.insert("conversation_summaries", { conversation_id, generated_at: now });
    // Nothing a person or an agent said yet (a session of tool rows alone): no call, and no failure.
    const writing = lines.length > 0;
    await ctx.db.patch(id, { overview_attempt: { at: now, count, revision, ...(writing ? { writing } : {}) } });
    // A call that dies (a server restart, a killed action) settles nothing itself, so its deadline does.
    if (writing) await ctx.scheduler.runAfter(ATTEMPT_LIMIT_MS, internal.storyMode.finishOverview, { id, attempt: now });
    return { id, attempt: now, count, revision, through, status: state.status, lines: lines.sort((a, b) => a.at - b.at) };
  },
});

/** Settle one attempt: the overview it wrote, or that it wrote none. A newer attempt has the row to itself, and a deadline changes nothing once the call has settled. */
export const finishOverview = internalMutation({
  args: { id: v.id("conversation_summaries"), attempt: v.number(), overview: v.optional(overviewValue) },
  handler: async (ctx, { id, attempt, overview }) => {
    const last = (await ctx.db.get(id))?.overview_attempt;
    if (last?.at !== attempt || !(overview || last.writing)) return;
    const { at, count, revision } = last;
    await ctx.db.patch(id, overview
      ? { overview, overview_attempt: { at, count, revision } }
      : { overview_attempt: { at, count, revision, failed: true } });
  },
});

export const generateOverview = action({
  args: { conversation_id: v.id("conversations"), retry: v.optional(v.boolean()) },
  handler: async (ctx, { conversation_id, retry }): Promise<void> => {
    const user = await getAuthUserId(ctx);
    if (!user) return;
    const draft = await ctx.runMutation(internal.storyMode.beginOverview, { conversation_id, user, retry });
    if (!draft?.lines.length) return;
    const { id, attempt, lines, status, ...snapshot } = draft;
    try {
      const { reply, error } = await callModelMetered({
        ...overviewRequest(lines, status, attempt),
        label: "Session overview", timeout_ms: CALL_LIMIT_MS, gate: { ctx, scope: { conversationId: conversation_id } },
      });
      if (!reply) throw new Error(error ?? "the model is not configured");
      const overview = { ...snapshot, ...readOverview(reply.text, lines), generated: Date.now() };
      await ctx.runMutation(internal.storyMode.finishOverview, { id, attempt, overview });
    } catch (error) {
      console.error("Session overview failed:", error);
      await ctx.runMutation(internal.storyMode.finishOverview, { id, attempt });
    }
  },
});
