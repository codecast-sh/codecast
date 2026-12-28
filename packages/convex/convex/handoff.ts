// `cast handoff --to <agent>` / the web's "Hand off to…": continue a session's
// work in a NEW session on another agent or model, linked both ways.
//
// One action does the whole thing, so the CLI (/cli/handoff) and the web (an
// ordinary authenticated action call) share it:
//   1. read the source: its facts, pinned state, bound task/plan, transcript
//   2. ask Haiku for a brief (goal, decisions, verification, questions, steps)
//   3. compose the new session's first prompt (shared composeHandoffPrompt)
//   4. spawn through createSessionFromCli with handoff_from_session, which
//      births the child linked, patches the source, binds the task/plan and
//      pins the source's state as done — all in that one mutation
//
// The brief is a best effort: when the model key is missing or the call fails,
// the prompt still ships with a fallback brief built from the pinned state and
// the last assistant message, and the response says so (brief_source).

import { action, internalAction, internalMutation, internalQuery } from "./functions";
import { claimTaskOwnership } from "./lib/taskOwner";
import { v } from "convex/values";
import { internal, api } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { isSummarizableMessage } from "./idleSummary";
import { addConversationToWorkItem } from "./conversationLinks";
import { enqueueKillAndResume } from "./conversations";
import { performSetThreadState } from "./lib/threadStateWrite";
import { briefingFor } from "./anchors";
import { queuedTurnsOf, reseatRole, standingConversationOf } from "./orgRoles";
import { isFencedPendingMessage } from "./executionBindings";
import { enqueuePendingMessage } from "./pendingMessages";
import { enqueueStartSession, launchModelKeyOf } from "./lib/startQueue";
import { claudeProfileRestartRefusal, shownProfileRefusal } from "./sessionLaunch";
import { isBannerTurn } from "./inboxFilters";
import { withoutKeptNote } from "./lib/blockedWorkers";
import { callModel, CHEAP_MODEL, type SurfaceRequest } from "./lib/anthropic";
import type { VendorGate } from "./lib/vendorGuard";
import {
  composeHandoffPrompt,
  composeContextRecoveryPrompt,
  composeContextRebuildPrompt,
  isCompactionSummaryMessage,
  isContextRecoveryPrompt,
  CONTEXT_RECOVERY_COOLDOWN_MS,
  describeAgentRun,
  fromConvexAgentType,
  normalizeThreadState,
  type RecoveryMessage,
} from "@codecast/shared/contracts";

export const HANDOFF_MODEL = CHEAP_MODEL;
// Transcript budget for the brief: the opening (goal) and the tail (latest
// work) of the SUMMARIZABLE turns, each capped, the final message kept longer
// because that is where the current ask usually sits.
export const HANDOFF_HEAD_MESSAGES = 8;
export const HANDOFF_TAIL_MESSAGES = 40;
export const HANDOFF_MESSAGE_CHARS = 1800;
export const HANDOFF_FINAL_CHARS = 6000;
export const HANDOFF_SCAN_LIMIT = 400;

export type HandoffTranscriptMessage = { role: "user" | "assistant"; content: string };

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}\n[… ${t.length - max} more chars]`;
}

export interface TranscriptBudget { head: number; tail: number; messageChars: number; finalChars: number }
const HANDOFF_BUDGET: TranscriptBudget = {
  head: HANDOFF_HEAD_MESSAGES, tail: HANDOFF_TAIL_MESSAGES, messageChars: HANDOFF_MESSAGE_CHARS, finalChars: HANDOFF_FINAL_CHARS,
};
// A recovery's brief replaces the whole history of a session that keeps
// going, so it reads about three times as much of it (~60k tokens at most).
export const RECOVERY_BUDGET: TranscriptBudget = { head: 10, tail: 90, messageChars: 2400, finalChars: 8000 };

/** Head + tail of the human-readable turns, oldest first. Pure. */
export function shapeHandoffTranscript(
  rowsNewestFirst: Array<{ role?: string; content?: string | null; tool_results?: unknown[] | null }>,
  budget: TranscriptBudget = HANDOFF_BUDGET,
): HandoffTranscriptMessage[] {
  const readable = rowsNewestFirst.filter(isSummarizableMessage).reverse() as Array<{ role: "user" | "assistant"; content: string }>;
  const picked: typeof readable =
    readable.length <= budget.head + budget.tail
      ? readable
      : [...readable.slice(0, budget.head), ...readable.slice(-budget.tail)];
  return picked.map((m, i) => ({
    role: m.role,
    content: clip(m.content, i === picked.length - 1 && m.role === "assistant" ? budget.finalChars : budget.messageChars),
  }));
}

export interface HandoffBriefInput {
  /** A context recovery: the same session continues in a fresh context, so the
   *  brief is longer and keeps the current turn's exact state. */
  recovery?: boolean;
  title: string;
  agent: string;
  thread_state: string | null;
  task_short_id: string | null;
  plan_short_id: string | null;
  messages: HandoffTranscriptMessage[];
}

/** The Haiku prompt. Pure so a test and an eval read the exact prod text. */
export function buildHandoffBriefPrompt(input: HandoffBriefInput): string {
  const facts: string[] = [`Title: ${input.title}`, `Agent: ${input.agent}`];
  if (input.task_short_id) facts.push(`Bound task: ${input.task_short_id}`);
  if (input.plan_short_id) facts.push(`Bound plan: ${input.plan_short_id}`);
  if (input.thread_state) facts.push(`Pinned state (the agent's own last word on where things stand):\n${input.thread_state}`);
  const transcript = input.messages
    .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`)
    .join("\n\n");
  const intro = input.recovery
    ? `An agent session's context window filled up and could not be compacted. The same session now continues in a fresh context with none of this history: same role, same work, same people. Write the brief it starts from. It replaces the whole history, so be thorough: carry every decision, constraint, file, command, id and promise the work still depends on, and say exactly where the current turn stopped (what was being done, what was half done, what the person is waiting for).`
    : `An agent session is being handed to a NEW session on another agent or model. The new session has none of this history. Write the brief it starts from.`;
  return `${intro}

Write markdown with exactly these sections, in this order, and leave a section out only when there is truly nothing for it:

## Goal
One or two sentences: what the work is for and what "done" looks like.

## Decisions
Each decision taken and WHY, one bullet each. Include alternatives that were rejected and the reason.

## Verified
What is proven to work and HOW (the exact command, test, screenshot or check), and what is explicitly NOT yet verified.

## Open questions
Unresolved questions and what would resolve each.

## Next steps
An ordered list. The FIRST step must be concrete enough to start cold: name the file, command or check.

Rules: state facts from the transcript, never invent. Prefer exact names (files, commands, ids, flags) over descriptions. Your reply is the brief itself: its first line is "## Goal" and its last line is the last next step. No preamble, no quoting of the transcript, no closing line, no mention of this instruction. Do not address the reader. Keep it under ${input.recovery ? 1500 : 500} words.

Session facts:
${facts.join("\n")}

Transcript (oldest first; the middle may be omitted):
${transcript}`;
}

/** The brief's input from the source's facts and its shaped transcript. */
export function handoffBriefInput(
  source: Pick<HandoffSourceFacts, "title" | "agent_type" | "model" | "thread_state" | "task_short_id" | "plan_short_id">,
  messages: HandoffTranscriptMessage[],
): HandoffBriefInput {
  return {
    title: source.title ?? "Untitled session",
    agent: describeAgentRun(source.agent_type, source.model),
    thread_state: source.thread_state,
    task_short_id: source.task_short_id,
    plan_short_id: source.plan_short_id,
    messages,
  };
}

/** The brief request prod posts, and the evals replay. Haiku 5.5 writes the
 *  longest briefs in about 1,800 tokens (2026-10-07), so the cap leaves room. */
export function handoffBriefRequest(input: HandoffBriefInput): SurfaceRequest {
  return { model: HANDOFF_MODEL, max_tokens: input.recovery ? 6000 : 2400, prompt: buildHandoffBriefPrompt(input) };
}

/** The brief used when the model is unavailable: state plus the last word. */
export function fallbackHandoffBrief(input: HandoffBriefInput): string {
  const parts: string[] = ["_No model brief was available; this is assembled from the source's own records._", ""];
  if (input.thread_state) parts.push("## Pinned state", "", input.thread_state, "");
  const lastAssistant = [...input.messages].reverse().find((m) => m.role === "assistant");
  if (lastAssistant) parts.push("## Last message from the source agent", "", lastAssistant.content, "");
  const firstUser = input.messages.find((m) => m.role === "user");
  if (firstUser) parts.push("## Opening request", "", firstUser.content, "");
  parts.push("## Next steps", "", "1. Read the tail of the source transcript with the commands below and continue from its last step.");
  return parts.join("\n");
}

// The one access rule for handing a session off: you run it or you own it —
// the same rule `cast state` uses, since the handoff pins the source's state.
async function callerId(ctx: any, apiToken?: string): Promise<Id<"users">> {
  const sessionUserId = ctx.auth ? await getAuthUserId(ctx) : null;
  if (sessionUserId) return sessionUserId;
  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) return result.userId as Id<"users">;
  }
  throw new Error("Not authenticated");
}

export async function findHandoffSource(ctx: any, userId: Id<"users">, ref: string) {
  const conv = await findConversationByAnyRefWhere(ctx, ref, (c: any) =>
    c.user_id?.toString() === userId.toString() || c.owner_user_id?.toString() === userId.toString(),
  );
  if (!conv) throw new Error(`No session found for "${ref}" (you can only hand off sessions you run or own)`);
  return conv;
}

export interface HandoffSourceFacts {
  conversation_id: Id<"conversations">;
  short_id: string;
  title: string | null;
  agent_type: string | null;
  model: string | null;
  message_count: number;
  project_path: string | null;
  git_root: string | null;
  task_short_id: string | null;
  plan_short_id: string | null;
  thread_state: string | null;
  handed_off_to_conversation_id: string | null;
}

export interface HandoffBriefPayload {
  source: HandoffSourceFacts;
  messages: HandoffTranscriptMessage[];
}

export interface HandoffStartResult {
  source: Omit<HandoffSourceFacts, "git_root" | "thread_state" | "handed_off_to_conversation_id">;
  prompt: string;
  brief: string;
  brief_source: "model" | "fallback";
  session: {
    conversation_id: Id<"conversations">;
    short_id: string;
    agent_type: string;
    model: string | null;
    effort: string | null;
    project_path: string | null;
  } | null;
}

// Explicit return types on both functions: the action reads the query through
// the generated api types and the query's module also holds the action, so
// without them tsc sees each initializer inside the other (TS7022).
export const briefInput = internalQuery({
  args: { api_token: v.optional(v.string()), conversation_id: v.string() },
  handler: async (ctx, args): Promise<HandoffBriefPayload> => {
    const userId = await callerId(ctx, args.api_token);
    const conv: any = await findHandoffSource(ctx, userId, args.conversation_id);
    const rows = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
      .order("desc")
      .take(HANDOFF_SCAN_LIMIT);
    const task: any = conv.active_task_id ? await ctx.db.get(conv.active_task_id) : null;
    const plan: any = conv.active_plan_id ? await ctx.db.get(conv.active_plan_id) : null;
    const short_id = conv.short_id ?? conv._id.toString().slice(0, 7);
    return {
      source: {
        conversation_id: conv._id as Id<"conversations">,
        short_id,
        title: (conv.title as string | undefined) ?? null,
        agent_type: (conv.agent_type as string | undefined) ?? null,
        model: (conv.model as string | undefined) ?? null,
        message_count: (conv.message_count as number | undefined) ?? 0,
        project_path: (conv.project_path as string | undefined) ?? null,
        git_root: (conv.git_root as string | undefined) ?? null,
        task_short_id: (task?.short_id as string | undefined) ?? null,
        plan_short_id: (plan?.short_id as string | undefined) ?? null,
        thread_state: (conv.thread_state as string | undefined) ?? null,
        handed_off_to_conversation_id: (conv.handed_off_to_conversation_id as string | undefined) ?? null,
      },
      messages: shapeHandoffTranscript(rows as any[]),
    };
  },
});

/** A recovery's brief reads up to 60k tokens and may run to 6,000. */
const BRIEF_MS = 90_000;

async function askForBrief(gate: VendorGate, input: HandoffBriefInput): Promise<string | null> {
  const reply = await callModel({ ...handoffBriefRequest(input), label: "Handoff brief", timeout_ms: BRIEF_MS, gate });
  return reply?.text ?? null;
}

const AGENT_TYPES = ["claude_code", "codex", "cursor", "gemini", "opencode", "pi", "grok", "muse", "antigravity"] as const;

// handoff.start — the whole handoff. Callable from the web as a signed-in
// action (conversation_id + agent_type/model/effort/direction) and from the
// CLI over /cli/handoff with api_token. Absent agent_type = the source's own
// agent. dry_run composes and returns the prompt without starting anything.
export const start = action({
  args: {
    api_token: v.optional(v.string()),
    /** Any ref to one of the caller's sessions: convex id, short id, or session uuid. */
    conversation_id: v.string(),
    agent_type: v.optional(v.union(...AGENT_TYPES.map((t) => v.literal(t)))),
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    cc_account: v.optional(v.string()),
    device: v.optional(v.string()),
    direction: v.optional(v.string()),
    dry_run: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<HandoffStartResult> => {
    const { source, messages }: HandoffBriefPayload = await ctx.runQuery(internal.handoff.briefInput, {
      api_token: args.api_token,
      conversation_id: args.conversation_id,
    });
    const agentType = args.agent_type ?? (source.agent_type as (typeof AGENT_TYPES)[number] | null) ?? "claude_code";
    const briefInputs = handoffBriefInput(source, messages);
    const modelBrief = messages.length ? await askForBrief({ ctx, scope: { conversationId: source.conversation_id as Id<"conversations">, apiToken: args.api_token } }, briefInputs) : null;
    const brief = modelBrief ?? fallbackHandoffBrief(briefInputs);
    const prompt = composeHandoffPrompt({ source, brief, direction: args.direction });

    const sourceOut: HandoffStartResult["source"] = {
      conversation_id: source.conversation_id,
      short_id: source.short_id,
      title: source.title,
      agent_type: source.agent_type,
      model: source.model,
      message_count: source.message_count,
      task_short_id: source.task_short_id,
      plan_short_id: source.plan_short_id,
      project_path: source.project_path,
    };
    if (args.dry_run) {
      return { source: sourceOut, prompt, brief, brief_source: modelBrief ? ("model" as const) : ("fallback" as const), session: null };
    }

    const created: { conversation_id: Id<"conversations">; short_id: string } = await ctx.runMutation(
      (api as any).spawn.createSessionFromCli,
      {
        api_token: args.api_token,
        prompt,
        project_path: source.project_path ?? undefined,
        git_root: source.git_root ?? undefined,
        agent_type: agentType,
        model: args.model,
        effort: args.effort,
        cc_account: args.cc_account,
        device: args.device,
        spawner_session: String(source.conversation_id),
        handoff_from_session: String(source.conversation_id),
      },
    );
    return {
      source: sourceOut,
      prompt,
      brief,
      brief_source: modelBrief ? ("model" as const) : ("fallback" as const),
      session: {
        conversation_id: created.conversation_id,
        short_id: created.short_id,
        agent_type: agentType,
        model: args.model ?? null,
        effort: args.effort ?? null,
        project_path: source.project_path,
      },
    };
  },
});

// ── The link, applied inside createSessionFromCli ───────────────────────────
//
// Runs in the SAME mutation that inserted the child, so the pair of pointers,
// the task/plan binding and the source's pinned state land or fail together.
// The child row was born with handed_off_from_conversation_id (see
// spawnSessionCore's handoffFrom); this writes everything that hangs off it.

/** The fields the child inherits at insert: the pointer and the work binding. */
export function handoffChildFields(source: any): Record<string, unknown> {
  return {
    handed_off_from_conversation_id: source._id,
    ...(source.active_task_id ? { active_task_id: source.active_task_id } : {}),
    ...(source.active_plan_id ? { active_plan_id: source.active_plan_id } : {}),
    ...(source.plan_ids?.length ? { plan_ids: source.plan_ids } : {}),
  };
}

export function handoffStateLine(childShortId: string, agentType: string | null | undefined, model?: string | null): string {
  return normalizeThreadState(`Handed off to ${childShortId} on ${describeAgentRun(agentType, model)}`);
}

export async function applyHandoffLink(
  ctx: any,
  userId: Id<"users">,
  source: any,
  child: { _id: Id<"conversations">; short_id: string; agent_type?: string | null; model?: string | null },
): Promise<void> {
  await ctx.db.patch(source._id, { handed_off_to_conversation_id: child._id });

  // The board follows the work: the child joins the task's and the plan's
  // session lists the way `cast task start` / `cast plan bind` add a session.
  if (source.active_task_id) {
    const task = await ctx.db.get(source.active_task_id);
    if (task) {
      await addConversationToWorkItem(ctx, userId, "task", task, child._id);
      // Ownership travels with the work: the child owns the task, the source lets go.
      const childRow = await ctx.db.get(child._id);
      if (childRow) await claimTaskOwnership(ctx, childRow, { ...task, conversation_ids: [...(task.conversation_ids ?? []), source._id] }, { take: true });
    }
  }
  if (source.active_plan_id) {
    const plan = await ctx.db.get(source.active_plan_id);
    if (plan) {
      await addConversationToWorkItem(ctx, userId, "plan", plan, child._id, { current_session_id: child._id, updated_at: Date.now() });
    }
  }

  // The source is finished: its pinned state names the successor, filed as
  // done so it leaves Needs You. The source agent ends its turn after this.
  await performSetThreadState(ctx, source, handoffStateLine(child.short_id, child.agent_type, child.model), "done");

  // A role's standing session hands the role on with its work: the child
  // becomes the seat, and the source retires as a fresh restart retires one.
  await moveSeatToContinuation(ctx, userId, await ctx.db.get(source._id), child._id);
}

// ── Context recovery: the same session, a fresh context ─────────────────────
//
// A session whose context fills and cannot be compacted parks on kind
// "context" and waits for someone to type /compact or /clear. Neither helps
// once compaction itself fails, so codecast heals it in the SAME conversation,
// which keeps its id, role, task, plan and inbox place, and shows one divider.
// Two rungs, scheduled by onFreshApiErrorPark:
//
// 1. "rebuild": kill the agent and resume it on its transcript rebuilt from
//    codecast's copy, which starts at the session's own latest compaction
//    summary and keeps the newest messages verbatim within the window (cli
//    jsonlGenerator.applyImportTailTrim). Nothing is paraphrased, so the
//    session carries on as if it had compacted. This is also what heals a
//    transcript a machine move rebuilt too large.
// 2. "brief": if the session overflows again inside the cooldown after a
//    rebuild (an agent that cannot rebuild, or a daemon whose rebuild still
//    overflows), start a fresh agent seeded with a brief, the role's opening,
//    the last compaction summary and the latest messages verbatim.
//
// A second overflow inside the cooldown after a brief stays parked for a
// person instead of looping.

const RECOVERABLE_AGENTS = new Set(["claude_code", "codex"]);
// Agents whose daemon rebuild trims from the latest compaction summary.
const REBUILDABLE_AGENTS = new Set(["claude_code"]);
/** The newest turns quoted verbatim, and the cap on each one's length. */
export const RECOVERY_LATEST_USER = 3;
export const RECOVERY_QUOTE_CHARS = 12_000;

export type ContextRecoveryMode = "rebuild" | "brief";

/** Which rung a recovery takes now: a rebuild first, a brief after a rebuild
 *  that overflowed again inside the cooldown. Pure; read with the blocker. */
export function contextRecoveryMode(conv: any, now: number): ContextRecoveryMode {
  const recent = !!conv?.context_recovered_at && now - conv.context_recovered_at < CONTEXT_RECOVERY_COOLDOWN_MS;
  if (recent || !REBUILDABLE_AGENTS.has(conv?.agent_type ?? "claude_code")) return "brief";
  return "rebuild";
}

/** Why this conversation is not recovered now, or null when it should be. Pure. */
export function contextRecoveryBlocker(conv: any, now: number): string | null {
  if (!conv) return "no conversation";
  if (conv.pending_api_error !== true || conv.pending_api_error_kind !== "context") return "not parked on a full context";
  if (conv.status === "completed") return "session is finished";
  if (!RECOVERABLE_AGENTS.has(conv.agent_type ?? "claude_code")) return `codecast cannot restart a ${conv.agent_type} session`;
  if (conv.execution_protocol_state) return "runtime is owned by the execution coordinator";
  if (!(conv.project_path || conv.git_root)) return "no project folder to start in";
  if (conv.context_recovered_at && now - conv.context_recovered_at < CONTEXT_RECOVERY_COOLDOWN_MS && conv.context_recovery_mode !== "rebuild") {
    return "recovered recently";
  }
  return null;
}

// Rows that say nothing about the work: the overflow banners themselves,
// slash commands and their output, compaction summaries, and an earlier
// recovery's own prompt.
function isRecoveryNoise(m: { role?: string; content?: string | null; subtype?: string | null }): boolean {
  const t = (m.content ?? "").trimStart();
  if (m.subtype) return true;
  if (m.role === "assistant") return isBannerTurn(m as any);
  return t.startsWith("<command-name>") || t.startsWith("<local-command") || /^\/[a-z][\w-]*(\s|$)/i.test(t) ||
    isCompactionSummaryMessage(t) || isContextRecoveryPrompt(t);
}

/** The newest exchange to quote exactly, oldest first: everything readable
 *  from the RECOVERY_LATEST_USER-th newest user message on. Pure. */
export function pickLatestMessages(
  rowsNewestFirst: Array<{ role?: string; content?: string | null; tool_results?: unknown[] | null; subtype?: string | null; timestamp?: number }>,
): RecoveryMessage[] {
  const picked: RecoveryMessage[] = [];
  let users = 0;
  for (const m of rowsNewestFirst) {
    if (!isSummarizableMessage(m) || isRecoveryNoise(m)) continue;
    picked.push({ role: m.role as "user" | "assistant", content: clip(m.content!, RECOVERY_QUOTE_CHARS), timestamp: m.timestamp ?? 0 });
    if (m.role === "user" && ++users >= RECOVERY_LATEST_USER) break;
  }
  return picked.reverse();
}

export interface ContextRecoveryInput extends HandoffBriefPayload {
  mode: ContextRecoveryMode;
  latest: RecoveryMessage[];
  role_brief: string | null;
  /** The newest compaction summary in the scanned rows, quoted by a brief. */
  last_summary: string | null;
  parked_at: number | null;
}

export const recoveryInput = internalQuery({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<ContextRecoveryInput | null> => {
    const conv: any = await ctx.db.get(args.conversation_id);
    const now = Date.now();
    const blocked = contextRecoveryBlocker(conv, now);
    if (blocked) {
      console.log(`[context recovery] ${args.conversation_id}: skipped, ${blocked}`);
      return null;
    }
    const rows = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
      .order("desc")
      .take(HANDOFF_SCAN_LIMIT);
    const task: any = conv.active_task_id ? await ctx.db.get(conv.active_task_id) : null;
    const plan: any = conv.active_plan_id ? await ctx.db.get(conv.active_plan_id) : null;
    const anchor: any = conv.anchor_id ? await ctx.db.get(conv.anchor_id) : null;
    const readable = (rows as any[]).filter((m) => !isRecoveryNoise(m));
    const summary = (rows as any[]).find((m) => m.role === "user" && isCompactionSummaryMessage(m.content));
    return {
      mode: contextRecoveryMode(conv, now),
      source: {
        conversation_id: conv._id,
        short_id: conv.short_id ?? conv._id.toString().slice(0, 7),
        title: conv.title ?? null,
        agent_type: conv.agent_type ?? null,
        model: conv.model ?? null,
        message_count: conv.message_count ?? 0,
        project_path: conv.project_path ?? null,
        git_root: conv.git_root ?? null,
        task_short_id: task?.short_id ?? null,
        plan_short_id: plan?.short_id ?? null,
        thread_state: conv.thread_state ?? null,
        handed_off_to_conversation_id: null,
      },
      messages: shapeHandoffTranscript(readable, RECOVERY_BUDGET),
      latest: pickLatestMessages(rows as any[]),
      role_brief: anchor && anchor.status !== "decommissioned" ? await briefingFor(ctx, anchor) : null,
      last_summary: summary?.content ?? null,
      parked_at: conv.pending_api_error_at ?? null,
    };
  },
});

export const recoverContext = internalAction({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<void> => {
    const input: ContextRecoveryInput | null = await ctx.runQuery(internal.handoff.recoveryInput, args);
    if (!input) return;
    let prompt: string;
    if (input.mode === "rebuild") {
      prompt = composeContextRebuildPrompt({ source: input.source, roleBrief: input.role_brief });
    } else {
      const briefInputs: HandoffBriefInput = { ...handoffBriefInput(input.source, input.messages), recovery: true };
      const modelBrief = input.messages.length ? await askForBrief({ ctx, scope: { conversationId: args.conversation_id } }, briefInputs) : null;
      prompt = composeContextRecoveryPrompt({
        source: input.source,
        brief: modelBrief ?? fallbackHandoffBrief(briefInputs),
        roleBrief: input.role_brief,
        latest: input.latest,
        lastSummary: input.last_summary,
      });
    }
    await ctx.runMutation(internal.handoff.applyContextRecovery, {
      conversation_id: args.conversation_id,
      prompt,
      mode: input.mode,
      parked_at: input.parked_at ?? undefined,
    });
  },
});

// The restart itself, in one transaction: re-check the park the prompt was
// written for (a /compact typed meanwhile, or a person's own restart, wins),
// lift it, queue the prompt, and restart the agent in this conversation. A
// rebuild kills the pane and resumes on the transcript rebuilt from the
// server copy, and the daemon redelivers the queued prompt to the new pane;
// a brief's start_session tears the old pane down first and carries the
// prompt as the fresh agent's launch argument.
export const applyContextRecovery = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    prompt: v.string(),
    mode: v.optional(v.union(v.literal("rebuild"), v.literal("brief"))),
    parked_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const conv: any = await ctx.db.get(args.conversation_id);
    const now = Date.now();
    const blocked = contextRecoveryBlocker(conv, now);
    const mode = args.mode ?? "brief";
    const stale = blocked ?? ((conv.pending_api_error_at ?? undefined) !== args.parked_at ? "a newer park replaced the one briefed"
      : contextRecoveryMode(conv, now) !== mode ? "the rung changed since the prompt was written" : null);
    if (stale) {
      console.log(`[context recovery] ${args.conversation_id}: not applied, ${stale}`);
      return { recovered: false };
    }
    // A profile this machine cannot start would leave the park lifted and a prompt queued for nothing.
    const profileRefusal = await claudeProfileRestartRefusal(ctx, conv);
    if (profileRefusal) {
      await ctx.db.patch(conv._id, { session_error: shownProfileRefusal(conv, profileRefusal), updated_at: now });
      console.log(`[context recovery] ${args.conversation_id}: not applied, ${profileRefusal}`);
      return { recovered: false };
    }
    await ctx.db.patch(conv._id, {
      context_recovered_at: now,
      context_recovery_mode: mode,
      pending_api_error: false,
      pending_api_error_kind: undefined,
      pending_api_error_at: undefined,
      limit_resets: undefined,
      session_limit: undefined,
      ...withoutKeptNote(conv),
      updated_at: now,
    });
    await enqueuePendingMessage(ctx, conv, conv.user_id, {
      content: args.prompt,
      client_id: `context-recovery:${conv._id}:${args.parked_at ?? now}`,
    });
    if (mode === "rebuild") {
      await enqueueKillAndResume(ctx, conv.user_id, conv, { forceReconstitute: true, cause: "context-recovery" });
      console.log(`[context recovery] ${args.conversation_id}: rebuilding the transcript from the server copy`);
      return { recovered: true, mode };
    }
    const agentType = fromConvexAgentType(conv.agent_type);
    const model = launchModelKeyOf(conv.agent_type, conv.model);
    await enqueueStartSession(ctx, conv.user_id, {
      conversationId: conv._id,
      agentType,
      projectPath: conv.project_path || conv.git_root,
      gitRoot: conv.git_root,
      ...(model ? { model } : {}),
      ...(conv.effort ? { effort: conv.effort } : {}),
      ...(conv.cc_account ? { ccAccount: conv.cc_account, ccAccountAuto: conv.cc_account_auto === true } : {}),
    });
    console.log(`[context recovery] ${args.conversation_id}: restarted in a fresh context`);
    return { recovered: true, mode };
  },
});

// The live role whose current seat `source` is, or null (a stale pointer on a
// retired role's old seat names none).
export async function liveSeatRole(ctx: any, source: any): Promise<any> {
  if (!source?.standing_role_id) return null;
  const role = await ctx.db.get(source.standing_role_id);
  if (!role || role.status === "retired") return null;
  const seat = await standingConversationOf(ctx, role);
  return seat && String(seat._id) === String(source._id) ? role : null;
}

// A role's standing session handed off to a continuation (handoff.start, in
// the mutation that created it): the role moves there. The caller already
// runs or owns the seat (findHandoffSource), which is what lets it hand the
// seat on, so no role admin check stands between a seat and its successor.
// A handoff never fails on the seat: when a fresh restart would refuse (a
// paused role, a message fenced to the old seat), the role stays where it is
// and the continuation is told how to take it once that clears.
export async function moveSeatToContinuation(ctx: any, userId: Id<"users">, source: any, childId: Id<"conversations">): Promise<void> {
  const role = await liveSeatRole(ctx, source);
  if (!role) return;
  const child = await ctx.db.get(childId);
  const held = role.status === "paused" ? `@${role.handle} is paused (resume it first)`
    : (await queuedTurnsOf(ctx, source._id)).some(isFencedPendingMessage) ? `@${role.handle}'s old seat has an undelivered message that cannot move (let it deliver or cancel it first)` : null;
  if (held) {
    await enqueuePendingMessage(ctx, child, userId, {
      content: `${held}, so the role stays on ${source.short_id ?? source._id} for now. Then run \`cast role adopt @${role.handle} ${child.short_id}\` to move it here.`,
      client_id: `seat-held:${role._id}:${childId}`,
    });
    return;
  }
  await reseatRole(ctx, userId, role, source, { adopt: child, via: "handoff" });
}
