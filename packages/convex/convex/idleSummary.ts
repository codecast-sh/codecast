import { recoverQuietTurn } from "./lib/recoverQuietTurn";
import { isParkedStatus, scheduleParkCheck } from "./lib/parkCheck";
import { closeReturnsOnDone, isClosedSession, isSettleVerdictCurrent, settleHideFields, type WorkState } from "@codecast/shared/contracts";
import { resurfaceViewerClosesOnSettle } from "./lib/viewerTriage";
import { internalMutation, internalAction, internalQuery } from "./functions";
import { routeUpWaitingSession, type RoutedWait } from "./lib/roleRouteUp";
import { agentOwnerFor, routeWaitToAgentOwner } from "./lib/agentOwnerWaits";
import { escalateWait } from "./lib/inboxOwners";
import { deriveConversationVerdict } from "./lib/conversationVerdict";
import { declaredBlocked, rowPinPredatesTurn } from "@codecast/shared/contracts/inboxPlacement";
import { v } from "convex/values";
import { scheduleClearOnSettle } from "./lib/prClearSettle";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { isLowSignalPrompt } from "./lib/titleText";
import { callModelMetered, cheapModelCost, CHEAP_MODEL, estimatedUsage, type SurfaceRequest } from "./lib/anthropic";

// Which rows carry human-readable conversation: real user/assistant text, not
// tool-result carriers or machine noise (task notifications, interruption
// markers, bare image sends). Mirrors titleGeneration's filtering — without
// it, an agentic session's tail can be 100% plumbing, and asking the model to
// summarize a conversation containing none stores its refusal prose
// ("I don't see a recent conversation to analyze…") as the idle_summary.
export function isSummarizableMessage(m: {
  role?: string;
  content?: string | null;
  tool_results?: unknown[] | null;
}): boolean {
  return (
    (m.role === "user" || m.role === "assistant") &&
    !!m.content?.trim() &&
    !m.tool_results?.length &&
    !isLowSignalPrompt(m.content)
  );
}

// The prompt states hard rules — start with a verb, one sentence, never
// "please"/"the user" — but never enforced them, so rule-breaking output
// (in practice always refusal/meta prose) sailed into storage. First-person
// openers are the refusal signature; a verb-first summary never needs one.
export function isUsableIdleSummary(text: string): boolean {
  const t = text.trim();
  if (!t || t.length >= 300) return false;
  if (/^i['\s]/i.test(t)) return false;
  if (/\b(please|the user)\b/i.test(t)) return false;
  return true;
}

// The settle verdicts the classifier may return — the who-acts-next answer for
// a settle the agent did not declare itself, and the check on one it declared
// done (shared doneClaimRefuted). Anything else the model says maps
// to null (no verdict written), so the row falls to needs-input, the safe side
// of the asymmetry: a blocked session misfiled as done stalls work silently,
// while a finished one misfiled as needs-input is merely today's noise.
//
// "dormant" is deliberately NOT a classifier verdict. Dormancy needs a wake the
// system can verify — a declaration, an open background task, an armed trigger,
// the user's own gesture. A model reading prose cannot verify one, and its first
// live misfire was exactly the fine line this feature must not cross: an agent
// ending on "the standup decides between A and B" was filed as dormant because
// "standup" read like a wake, when it was a human's decision. So the model only
// says done or needs_input; a stale stored "dormant" (pre-rule rows) is ignored.
//
// "machine_wait" is the model's claim that the turn's only open item is a
// machine (a check it scheduled, CI, a ship run, a worker), never a person. It
// parks nothing by itself: placement files it dormant only while the system
// sees a wake (classifyWorkState, verifiedWake), else needs_input, so a bare
// "CI is running, I'll check back" with nothing armed still reaches a human.
//
// "stalled" is unfinished work the agent can go on with by itself. It is never
// stored: the session is continued once per human request, and one that cannot
// be is stored as what is left to wait for (storedVerdict).
export const SETTLE_VERDICTS = ["done", "needs_input", "machine_wait", "stalled"] as const;
export type SettleVerdict = (typeof SETTLE_VERDICTS)[number];

export function parseSettleVerdict(raw: string | null | undefined): SettleVerdict | null {
  const word = (raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (SETTLE_VERDICTS as readonly string[]).includes(word) ? (word as SettleVerdict) : null;
}

// Split the classifier's two-line reply. Tolerates a missing VERDICT line (older
// prompt shape, or a model that skipped it) by returning the whole text as the
// summary with no verdict.
export function parseSettleReply(raw: string): { verdict: SettleVerdict | null; summary: string } {
  const text = raw.replace(/^```(?:\w+)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let verdict: SettleVerdict | null = null;
  const summaryLines: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*verdict\s*:\s*(.+)$/i);
    if (m && verdict === null) {
      verdict = parseSettleVerdict(m[1]);
      continue;
    }
    summaryLines.push(line.replace(/^\s*summary\s*:\s*/i, ""));
  }
  const summary = summaryLines
    .join("\n")
    .trim()
    .replace(/\s*\.{3,}\s*$/, "")
    .replace(/\s+to\s*$/, "")
    .trim();
  return { verdict, summary };
}

function revisionOf(conv: {
  updated_at: number; message_count: number; thread_state_at?: number;
  transcript_revision?: number; last_turn_at?: number;
}) {
  return JSON.stringify([conv.updated_at, conv.message_count, conv.thread_state_at,
    conv.transcript_revision, conv.last_turn_at]);
}

export const setIdleSummary = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    revision: v.optional(v.string()),
    status_ts: v.optional(v.number()),
    idle_summary: v.optional(v.string()),
    settle_verdict: v.optional(v.union(...SETTLE_VERDICTS.map((s) => v.literal(s)))),
    // Correct the row and tell nobody (modelOutageBackfill).
    silent: v.optional(v.boolean()),
  },
  handler: (ctx, args) => performSetIdleSummary(ctx, args),
});

async function placedState(ctx: any, conv: any): Promise<WorkState> {
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  return (await deriveConversationVerdict(ctx, conv, session, Date.now())).state;
}

export async function placedNeedsInput(ctx: any, conv: any): Promise<boolean> {
  return (await placedState(ctx, conv)) === "needs_input";
}

/** Something other than its person moves the row next: a wake, a worker still producing, a queued message. */
const heldByMachine = (state: WorkState): boolean => state === "dormant" || state === "working";

/** The verdict a row keeps. A stall the session was continued for, or that a machine holds, waits on a
 *  machine. Any other is its person's to move: a done claim over it is refuted and whoever answers for it is told. */
async function storedVerdict(ctx: any, conv: any, verdict: SettleVerdict, continued: boolean): Promise<Exclude<SettleVerdict, "stalled">> {
  if (verdict !== "stalled") return verdict;
  if (continued) return "machine_wait";
  const waits = await placedState(ctx, { ...conv, settle_verdict: "machine_wait", settle_verdict_at: Date.now() });
  return heldByMachine(waits) ? "machine_wait" : "needs_input";
}

/** A turn that settled on an ask goes to the agent that reads the session first: under the owners model its agent
 *  owner, a parent session included (lib/agentOwnerWaits), else its role. True when that agent cannot be told, so
 *  the wait is its people's. A stall or a declared block was routed at settle time (notifications). */
export async function routeSettledAsk(ctx: any, conv: any, reach?: RoutedWait["reach"]): Promise<boolean> {
  if (declaredBlocked(conv)) return false;
  const wait: RoutedWait = { why: "waiting", since: conv.updated_at ?? Date.now(), reach };
  const model = await agentOwnerFor(ctx, conv);
  if (model) return !!model.agent && !model.reachedPeople && (await routeWaitToAgentOwner(ctx, conv, model.agent, wait)) === "unreachable";
  if (!conv.org_role_id && !conv.standing_role_id) return false;
  const routed = await routeUpWaitingSession(ctx, conv, wait);
  // Off the model a live settle's own needs-input check already took this
  // answer to its people; only a wait told about later still needs it.
  return !!reach && routed === "unreachable";
}

/** A done claim the verdict refutes had no push check at its settle (managedSessions schedules none for "done"), so its person was not told. */
export async function refutedDone(ctx: any, conv: any): Promise<boolean> {
  if (conv.settle_verdict !== "needs_input" || conv.inbox_killed_at) return false;
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  return session?.agent_status === "done";
}

export async function performSetIdleSummary(ctx: any, args: { conversation_id: any; revision?: string; status_ts?: number; idle_summary?: string; settle_verdict?: SettleVerdict; silent?: boolean }): Promise<void> {
  {
    let continued = false;
    if (args.revision) {
      const current = await ctx.db.get(args.conversation_id);
      if (!current || revisionOf(current) !== args.revision || current.inbox_killed_at || isClosedSession(current)) return;
      // Only a live status transition owns a wake. Summary refreshes and
      // historical backfills must never restart old conversations.
      if (args.status_ts !== undefined && !args.silent && (args.settle_verdict === "stalled" || args.settle_verdict === "machine_wait")) {
        continued = await recoverQuietTurn(ctx, current, args.status_ts, args.settle_verdict);
      }
    }
    const verdict = args.settle_verdict && (await storedVerdict(ctx, await ctx.db.get(args.conversation_id), args.settle_verdict, continued));
    const patch: Record<string, unknown> = {};
    if (args.idle_summary !== undefined) patch.idle_summary = args.idle_summary;
    // Stamped now, after the settle it describes, so isSettleVerdictCurrent
    // holds until the next turn bumps updated_at past it.
    if (verdict !== undefined) {
      patch.settle_verdict = verdict;
      patch.settle_verdict_at = Date.now();
    }
    if (Object.keys(patch).length) await ctx.db.patch(args.conversation_id, patch);
    // A session its pull request already ended for, now read as finished, may leave the inbox (prSessionClear.ts).
    // A silent correction only changes how the row files, so it can be undone.
    if (verdict === "done" && !args.silent) await scheduleClearOnSettle(ctx, args.conversation_id);
    // A session under a role that ended a turn asking something in prose tells
    // its role now that the verdict says so (org-staffing.md S28); stalls and
    // declared blocks were routed at settle time (notifications).
    // A machine_wait with no wake the system sees files needs_input
    // (classifyWorkState), so its role and its people hear it the same way.
    const conv = verdict === "needs_input" || verdict === "machine_wait" ? await ctx.db.get(args.conversation_id) : null;
    if (conv && (verdict === "needs_input" || (await placedNeedsInput(ctx, conv)))) {
      // The turn asked the person something: a closed session a machine woke
      // comes back, a role's, anchor's or standing trigger's home included
      // (settleHideFields; an ordinary one came back at the settle).
      if (conv && !conv.inbox_killed_at) {
        const settle = { returnsOnDone: closeReturnsOnDone(conv), asked: true };
        const back = settleHideFields(conv, settle);
        if (back) await ctx.db.patch(conv._id, back);
        await resurfaceViewerClosesOnSettle(ctx, conv, settle);
      }
      if (args.silent) return;
      // Found unreachable only now (it heard at settle time): the wait goes
      // to its people, and the needs-input check rings them.
      const unreachable = await routeSettledAsk(ctx, conv);
      if (unreachable) await escalateWait(ctx, conv);
      if (unreachable || (await refutedDone(ctx, conv))) await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
    }
  }
}

// The tail the classifier reads: a handful of earlier turns for context, and
// the FINAL assistant message nearly whole. The verdict lives at the END of
// that message — "so the open question is…", "let me know which…" — and the
// first cut of this fed the model 500 chars of every message: it saw the
// opening of a long closing report and none of its ask, plus an earlier turn's
// "I'll be re-invoked when it completes", and filed a decision as dormant.
export const SETTLE_TAIL_MESSAGES = 30;
export const SETTLE_FINAL_HEAD_CHARS = 900;
export const SETTLE_FINAL_TAIL_CHARS = 3200;
export const SETTLE_CONTEXT_CHARS = 350;

export type SettleTailMessage = { role: string; content: string; isFinal: boolean };

// Rendered pages, canvases and long code blocks carry no verdict signal and
// swamp the window; keep a marker so the model knows a report was delivered.
function stripBulkyBlocks(text: string): string {
  return text
    .replace(/```cast-canvas[\s\S]*?```/g, "[canvas report]")
    .replace(/```(?:html|svg)[\s\S]*?```/g, "[rendered block]")
    .replace(/```[\w-]*\n([\s\S]{600,}?)```/g, (m) => `[code block, ${m.length} chars]`);
}

// Keep the END of a long final message (that is where the ask is), with a
// short head so the model still knows what the message opened with.
export function shapeFinalMessage(text: string): string {
  const t = stripBulkyBlocks(text);
  if (t.length <= SETTLE_FINAL_HEAD_CHARS + SETTLE_FINAL_TAIL_CHARS) return t;
  return `${t.slice(0, SETTLE_FINAL_HEAD_CHARS)}\n[… ${t.length - SETTLE_FINAL_HEAD_CHARS - SETTLE_FINAL_TAIL_CHARS} chars omitted …]\n${t.slice(-SETTLE_FINAL_TAIL_CHARS)}`;
}

// Pure shaping over the newest-first raw rows, shared by the query below and
// the settle eval (packages/evals/src/surfaces/settle) so what the model is
// graded on is what it sees in prod.
export function shapeSettleTail(
  newestFirst: Array<{ role?: string; content?: string | null; tool_results?: unknown[] | null; tool_calls?: unknown[] | null }>,
  /** What the agent pinned on this turn (`cast state`): it can name a wait, or a step that is the person's, that no message says. */
  pin?: string | null,
): SettleTailMessage[] {
  const kept = newestFirst.filter(isSummarizableMessage).reverse();
  const lastAssistant = [...kept].reverse().find((m) => m.role === "assistant");
  const shaped: SettleTailMessage[] = kept.map((m) => {
    const isFinal = m === lastAssistant;
    const raw = m.content || "";
    return {
      role: m.role || "user",
      isFinal,
      content: isFinal ? shapeFinalMessage(raw) : stripBulkyBlocks(raw).slice(0, SETTLE_CONTEXT_CHARS),
    };
  });
  // The transcript's very last entry is a tool CALL that never got its result:
  // the agent halted mid-work (died, was killed, lost its process) with no
  // closing message. Said out loud, because the last TEXT it wrote ("OTA is
  // live. Now the native build:") reads like a delivery when nothing after it
  // finished. Deliberately NOT triggered by a trailing tool RESULT — an agent
  // that writes its report, then runs `cast state` / a task comment as its
  // last action, ends on a result and settled on purpose.
  // …and not when a user-side TEXT message (a teammate's shutdown request, a
  // human's note) arrived after the final text: the stop then answered
  // something external, and the halted call is a wrap-up, not the work.
  const newest = newestFirst[0];
  const finalIdx = lastAssistant ? newestFirst.indexOf(lastAssistant as any) : -1;
  const textArrivedAfterFinal = finalIdx > 0 && newestFirst.slice(0, finalIdx).some(
    (m) => m.role === "user" && !!(m.content || "").trim() && !m.tool_results?.length,
  );
  const haltedMidCall =
    !!newest && newest.role === "assistant" && !!newest.tool_calls?.length && !(newest.content || "").trim() && !textArrivedAfterFinal;
  if (haltedMidCall && shaped.length) {
    shaped.push({ role: "note", isFinal: false, content: "After the final message the agent issued a tool call and stopped before it returned — it halted mid-work with no closing message." });
  }
  if (pin && shaped.length) shaped.push({ role: "note", isFinal: false, content: `Agent status: ${pin}` });
  return shaped;
}

export const getMessagesForSummary = internalQuery({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    // 30, not 10: agentic tails are mostly tool-result carriers, and a window
    // that filters down to nothing produces no summary at all.
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .order("desc")
      .take(SETTLE_TAIL_MESSAGES);
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return null;
    const tail = shapeSettleTail(messages as any[], rowPinPredatesTurn(conv) ? null : conv.thread_state);
    return { tail, revision: revisionOf(conv) };
  },
});

// The classifier prompt, pure so the settle eval grades the exact prod text.
export function buildSettlePrompt(messages: SettleTailMessage[]): string {
  const messageText = messages
    .map((m) => {
      if (m.role === "note") return `Note: ${m.content}`;
      const who = m.role === "assistant" ? "Assistant" : "User";
      return m.isFinal ? `${who} [FINAL MESSAGE — the settle]: ${m.content}` : `${who}: ${m.content}`;
    })
    .join("\n\n");

  return `An agent session just went quiet after its FINAL MESSAGE below: its turn is over and it is doing nothing now. Decide who acts next, then describe the moment in one sentence.

Reply with exactly two lines:
VERDICT: <needs_input | done | machine_wait | stalled>
SUMMARY: <one sentence>

How to decide — read the FINAL MESSAGE first and let it decide; earlier messages are context only (a wait or a plan mentioned earlier is superseded by whatever the final message says). A Note with the agent's status is what it pinned for this moment: read it with the final message, since it can name a wait or a person's step the message leaves out.
- needs_input: the work the human asked for is not finished and needs a person to go on. The final message asks the human anything about that work, offers options or a recommendation to choose from for it, defers a decision on it to a person or a meeting ("standup decides", "your call", "let me know"), hands the human an item it needs — even as a plain statement, no question mark ("Yours: verify the domain", "what ships it: you commit and push", "on your side: sign in") — reports being blocked (missing access, credentials, a failing step only a person can clear), or says it is waiting on a person (a wait only on a machine is machine_wait, below). Any request, open question or assigned item the asked-for work still depends on = needs_input, however small, wherever it sits in the message.
- done: the final message reports the work asked for FINISHED — the change built and verified, the question answered, the deliverable produced — and that work needs nothing more from anyone. Whatever comes after the delivery and goes beyond the ask leaves it done: suggested or recommended follow-ups, an offer of more work as a question or an aside ("I could also file X", "tell me if you want either"), calls about what to do next with the findings, even when it says they are the human's ("two calls are yours: whether to drop the old cache, whether to open signups"), a closing "next steps" list the AGENT will do itself, a courtesy ("shout if you want changes"). The human picks those up at leisure. The deliverable can be as small as the request: when the human asked only for a reply, giving it is the finished work.
- machine_wait: the work asked for is not finished yet, and all that is left is a machine the agent started or scheduled (CI, a ship, deploy or workflow run, a worker, a check it armed); the message hands the human nothing. A step the agent only announced is not such a machine: it has stopped. Delivered work with the agent's own follow-ups after it is done.
- stalled: the work asked for is not finished, no person has to act and no machine is running, so the agent can simply go on. The human told the agent to do that work, has not told it to stop or wait since, and the agent stopped partway: it announced a step and never took it ("Now the native build:", or a Note says it halted mid-work), it delivered part of the request, it wrote the plan or design for something it was asked to build, or it reports a failure it has not solved yet and names nothing it needs from anyone.
- A plan is not a delivery: a final message that lays out an approach, proposal, diagnosis or fix NOT yet carried out ("here's how I'd fix it", "nothing is changed yet") is the start of the work, not its end. Look at what the human asked for. Asked to look into a problem ("figure out what's going on", "why is this slow"), they have not asked for a change yet, so going ahead is their call: needs_input, even when the message asks nothing. Asked outright to build, add or fix the thing, they already gave the go-ahead: stalled.
Findings are not asks: an audit or report that lists problems it found, gaps or risks is a delivery (done) — the human reads it, along with any fixes it recommends or offers. It is needs_input only when the report itself cannot finish without the human ("confirm X before I continue", "which scope do you want me to audit").
The test is whether the thing ASKED FOR is finished. An audit asked for as an audit is finished when the report lands (done). A fix, feature or change is finished only when it is built — a root cause found, a plan written, an approach proposed on the way to it leaves the work ahead. A problem the human asked about is finished only when it is fixed or they have decided on the fix.
A machine message after the final message that acknowledges or harvests it (a teammate shutdown_request, "report received") means the delivery landed: done.
When in doubt whether the work asked for is finished, it is not. When in doubt whether the agent may go on without a person, choose needs_input: a needless question costs the human a glance, while an agent sent on wrongly does work nobody asked for.

SUMMARY rules — for needs_input write the imperative action the human should take, starting with a verb ("Confirm the exact UI change needed", "Choose between the two proposed approaches"); for machine_wait say what it waits on, starting with "Waiting on" ("Waiting on the scheduled check to confirm both deploys"); for stalled say what the agent should do next, starting with a verb ("Run the native build and report the result"); for done summarize what was last completed, starting with a verb ("Deployed auth fix and verified tests pass"). Never use "please", "the user", or "you". Be specific. One sentence. No quotes or JSON.

Conversation:
${messageText}`;
}

/** The settle classifier request prod posts for a shaped tail. */
export function settleRequest(tail: SettleTailMessage[]): SurfaceRequest {
  return { model: CHEAP_MODEL, max_tokens: 200, prompt: buildSettlePrompt(tail) };
}

/** What one settle check cost and said. `answered` is null when there was nothing to ask. */
export type SettlePass = { cost_usd: number; answered: boolean | null; verdict?: SettleVerdict; summary?: string };

async function askSettle(ctx: any, conversationId: any, messages: SettleTailMessage[], timeout_ms?: number): Promise<SettlePass> {
  if (messages.length === 0) return { cost_usd: 0, answered: null };
  const request = settleRequest(messages);
  const { reply, usage, transient } = await callModelMetered({ ...request, label: "Idle summary", timeout_ms, gate: { ctx, scope: { conversationId } } });
  // A call that timed out may still have been billed: count its prompt.
  const billed = usage ?? (transient ? estimatedUsage(request.system, request.prompt) : null);
  const pass: SettlePass = { cost_usd: billed ? cheapModelCost(billed) : 0, answered: !!reply };
  if (!reply) return pass;
  const { verdict, summary } = parseSettleReply(reply.text);
  return { ...pass, verdict: verdict ?? undefined, summary: summary && isUsableIdleSummary(summary) ? summary : undefined };
}

async function classifySettledTail(ctx: any, conversationId: any, opts: { status_ts?: number; silent?: boolean }): Promise<void> {
  const snapshot = await ctx.runQuery(internal.idleSummary.getMessagesForSummary, {
    conversation_id: conversationId,
  });
  if (!snapshot) return;

  try {
    const { verdict, summary } = await askSettle(ctx, conversationId, snapshot.tail);

    // The verdict is written even when the summary line fails the prose
    // guards — the two are independent claims about the same settle. A
    // missing verdict writes nothing, so the row keeps its needs-input default.
    if (summary || verdict) {
      await ctx.runMutation(internal.idleSummary.setIdleSummary, {
        conversation_id: conversationId,
        revision: snapshot.revision,
        status_ts: opts.status_ts,
        idle_summary: summary,
        settle_verdict: verdict,
        ...(opts.silent ? { silent: true } : {}),
      });
    }
    if (summary && !opts.silent) {
      await ctx.runAction(internal.sessionInsights.generateSessionInsight, {
        conversation_id: conversationId,
        reason: "idle",
      });
    }
  } catch (error) {
    console.error("Failed to generate idle summary:", error);
  }
}

export const generateIdleSummary = internalAction({
  args: {
    status_ts: v.optional(v.number()),
    conversation_id: v.id("conversations"),
    silent: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<void> => {
    if (!process.env.ANTHROPIC_API_KEY) return;

    await classifySettledTail(ctx, args.conversation_id, { status_ts: args.status_ts, silent: args.silent });
  },
});

// ── Scheduling: the classifier's own entry point ──────────────────────────────
//
// The settle classifier used to be scheduled from inside the needs-input PUSH
// check, behind that check's etiquette filters (pinned, agent-spawned fleets,
// schedule runs, subagents never chime). Those filters are about who gets a
// notification, not about what a settled row IS — so whole populations (every
// `cast spawn` audit, every pinned thread) could never be classified and sat
// in Needs You forever. This is the classifier's own gate: it runs for any
// top-level settled row with content whose agent declared no park (a done
// claim is checked, not trusted) and whose verdict does not already cover
// this settle.
/** Well past the live check's delay (NEEDS_INPUT_IDLE_CHECK_DELAY_MS) and its model call. */
const LIVE_CHECK_MS = 5 * 60_000;

/** Why the settle check does not run for a session now, or null when it does. */
export async function settleCheckRefusal(ctx: any, conv: any, args: { status_ts?: number; silent?: boolean }): Promise<{ scheduled: false; reason: string } | null> {
  if (!conv || !conv.message_count) return { scheduled: false, reason: "no_content" };
  // A nested row speaks through its lead; one adopted into the inbox stands
  // as its own card, so it needs a verdict of its own (ct-113549).
  if ((conv.is_subagent || conv.is_workflow_sub) && !conv.inbox_adopted_at) return { scheduled: false, reason: "subagent" };
  if (conv.inbox_killed_at) return { scheduled: false, reason: "killed" };
  if (isClosedSession(conv)) return { scheduled: false, reason: "closed" };
  const session = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id))
    .first();
  // Scheduled off a specific status change: a newer change has its own run.
  if (args.status_ts !== undefined && session?.agent_status_updated_at !== args.status_ts) return { scheduled: false, reason: "superseded" };
  // A declared park outranks the classifier; don't spend the call. A done
  // claim is checked: final words that ask, offer or hand the person an item
  // need them whatever the pin says (shared doneClaimRefuted).
  const st = session?.agent_status;
  // The live check revisits an expired wait even when a verdict predates the
  // loss of its wake; a live wake or a finished hibernated turn needs no call.
  // An ask it already read stands until the person answers it.
  if (!args.silent && isParkedStatus(st)) {
    if (conv.settle_verdict === "needs_input" && isSettleVerdictCurrent(conv)) return { scheduled: false, reason: "current" };
    return (await placedNeedsInput(ctx, conv)) ? null : { scheduled: false, reason: st === "hibernated" ? "status_hibernated" : "declared" };
  }
  if (st === "dormant" || st === "waiting") return { scheduled: false, reason: "declared" };
  // The daemon parks a quiet session hours after its settle; its last words
  // still stand, so a silent check that comes that late reads them.
  const parkedSince = !!args.silent && st === "hibernated";
  if (st && st !== "idle" && st !== "done" && !parkedSince) return { scheduled: false, reason: `status_${st}` };
  // A turn that just ended has its live check on the way, which tells; a
  // silent verdict written first would read as current and swallow it.
  if (args.silent && Date.now() - (session?.agent_status_updated_at ?? 0) < LIVE_CHECK_MS) return { scheduled: false, reason: "live_check_due" };
  if (conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at) return { scheduled: false, reason: "current" };
  // A verdict can put a row that is not waiting under Needs You, and an open
  // app chimes for a wait no agent answers (shared agentAnswersRow; one passed
  // up to its people is theirs): that is not silent.
  const owner = args.silent && !(await placedNeedsInput(ctx, conv)) ? await agentOwnerFor(ctx, conv) : undefined;
  if (owner !== undefined && (!owner?.agent || owner.reachedPeople)) return { scheduled: false, reason: "would_chime" };
  return null;
}

export const classifySettle = internalMutation({
  args: { conversation_id: v.id("conversations"), status_ts: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const conv = await ctx.db.get(args.conversation_id);
    const refusal = await settleCheckRefusal(ctx, conv, args);
    if (refusal) {
      // Still held: the wake or the worker that holds it can be lost later.
      if (args.status_ts !== undefined && (refusal.reason === "declared" || refusal.reason === "status_hibernated") && heldByMachine(await placedState(ctx, conv))) {
        await scheduleParkCheck(ctx, args.conversation_id, "dormant", args.status_ts);
      }
      return refusal;
    }
    await ctx.scheduler.runAfter(0, internal.idleSummary.generateIdleSummary, { conversation_id: args.conversation_id, status_ts: args.status_ts });
    return { scheduled: true };
  },
});

// ── Correcting a missed check in silence (modelOutageBackfill `checks`) ───────

type SilentCheck = { refusal: string | null; updated_at: number; waiting: boolean; owner: Id<"users"> | null };

/** Whether a silent check would ask about a session now, and where it files today. */
export const silentCheck = internalQuery({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }): Promise<SilentCheck> => {
    const conv = await ctx.db.get(conversation_id);
    const refusal = await settleCheckRefusal(ctx, conv, { silent: true });
    return { refusal: refusal?.reason ?? null, updated_at: conv?.updated_at ?? 0, waiting: !!conv && (await placedNeedsInput(ctx, conv)), owner: conv?.user_id ?? null };
  },
});

const SILENT_TIMEOUT_MS = 60_000;

export type SilentSettle = SettlePass & { left?: string; waiting: boolean; owner: Id<"users"> | null };

/** Ask about one session. With `run` the answer is written, told to nobody, beside a record that undoes it; without, it is only returned. */
export const settleSilently = internalAction({
  args: { conversation_id: v.id("conversations"), run: v.optional(v.number()) },
  handler: async (ctx, { conversation_id, run }): Promise<SilentSettle> => {
    const { refusal, updated_at, waiting, owner }: SilentCheck = await ctx.runQuery(internal.idleSummary.silentCheck, { conversation_id });
    if (refusal) return { cost_usd: 0, answered: null, left: refusal, waiting, owner };
    const snapshot = await ctx.runQuery(internal.idleSummary.getMessagesForSummary, { conversation_id });
    const pass = await askSettle(ctx, conversation_id, snapshot?.tail ?? [], SILENT_TIMEOUT_MS);
    if (run === undefined || !pass.verdict) return { ...pass, waiting, owner };
    try {
      const left: string | null = await ctx.runMutation(internal.idleSummary.correctSettle, { conversation_id, run, updated_at, idle_summary: pass.summary, settle_verdict: pass.verdict });
      return { ...pass, ...(left ? { left } : {}), waiting, owner };
    } catch (error) {
      // The call is paid for either way.
      console.error("settleSilently: the write failed:", error);
      return { ...pass, left: "write_failed", waiting, owner };
    }
  },
});

/** The conversation fields performSetIdleSummary writes. */
const SETTLE_FIELDS = ["idle_summary", "settle_verdict", "settle_verdict_at", "inbox_stashed_at", "inbox_stash_hidden"] as const;
const VIEWER_FIELDS = ["inbox_stashed_at", "inbox_stash_hidden", "updated_at"] as const;

/** Those of `fields` that differ between two reads of a row, as [before, after]; null stands for absent. */
function changed(fields: readonly string[], before: any, after: any): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const f of fields) if (before[f] !== after[f]) out[f] = [before[f] ?? null, after[f] ?? null];
  return out;
}

const viewerRows = (ctx: any, id: any): Promise<any[]> =>
  ctx.db.query("session_viewer_triage").withIndex("by_conversation", (q: any) => q.eq("conversation_id", id)).collect();

/** Write one silent verdict and, in the same transaction, what it replaced. Returns why it wrote nothing, or null. */
export const correctSettle = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    run: v.number(),
    /** The row's updated_at when its messages were read: a verdict on a turn that is no longer the last would read as current. */
    updated_at: v.number(),
    idle_summary: v.optional(v.string()),
    settle_verdict: v.union(...SETTLE_VERDICTS.map((s) => v.literal(s))),
  },
  handler: async (ctx, { conversation_id, run, updated_at, idle_summary, settle_verdict }): Promise<string | null> => {
    const conv = await ctx.db.get(conversation_id);
    if (!conv || conv.updated_at !== updated_at) return "moved_on";
    const refusal = await settleCheckRefusal(ctx, conv, { silent: true });
    if (refusal) return refusal.reason;
    const viewers = await viewerRows(ctx, conversation_id);
    const was_waiting = await placedNeedsInput(ctx, conv);
    await performSetIdleSummary(ctx, { conversation_id, idle_summary, settle_verdict, silent: true });
    const after = (await ctx.db.get(conversation_id))!;
    const changes = [];
    for (const viewer of viewers) {
      const fields = changed(VIEWER_FIELDS, viewer, await ctx.db.get(viewer._id));
      if (Object.keys(fields).length) changes.push({ id: viewer._id, fields });
    }
    await ctx.db.insert("settle_corrections", {
      conversation_id,
      run,
      updated_at,
      fields: changed(SETTLE_FIELDS, conv, after),
      viewers: changes,
      was_waiting,
      now_waiting: await placedNeedsInput(ctx, after),
    });
    return null;
  },
});

/** The patch that takes `fields` back, or null when the row no longer holds what was written. */
function takeBack(row: any, fields: Record<string, unknown[]>): Record<string, unknown> | null {
  if (!row || Object.entries(fields).some(([f, [, after]]) => (row[f] ?? null) !== after)) return null;
  return Object.fromEntries(Object.entries(fields).map(([f, [before]]) => [f, before ?? undefined]));
}

/** Put one correction back as it was. A session that has moved on, or that someone has changed since, keeps what it has. */
export async function undoCorrection(ctx: any, record: Doc<"settle_corrections">, dryRun: boolean): Promise<"undone" | "moved_on"> {
  const conv = await ctx.db.get(record.conversation_id);
  const back = conv?.updated_at === record.updated_at ? takeBack(conv, record.fields) : null;
  if (!back) return "moved_on";
  if (dryRun) return "undone";
  await ctx.db.patch(conv._id, back);
  for (const { id, fields } of record.viewers) {
    const theirs = takeBack(await ctx.db.get(id), fields);
    if (theirs) await ctx.db.patch(id, theirs);
  }
  await ctx.db.delete(record._id);
  return "undone";
}
