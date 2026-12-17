import { closeReturnsOnDone, isClosedSession, settleHideFields } from "@codecast/shared/contracts";
import { resurfaceViewerClosesOnSettle } from "./lib/viewerTriage";
import { internalMutation, internalAction, internalQuery } from "./functions";
import { routeUpWaitingSession } from "./lib/roleRouteUp";
import { agentOwnerFor, routeWaitToAgentOwner } from "./lib/agentOwnerWaits";
import { escalateWait } from "./lib/inboxOwners";
import { deriveConversationVerdict } from "./lib/conversationVerdict";
import { declaredBlocked } from "@codecast/shared/contracts/inboxPlacement";
import { v } from "convex/values";
import { scheduleClearOnSettle } from "./lib/prClearSettle";
import { internal } from "./_generated/api";
import { isLowSignalPrompt } from "./lib/titleText";
import { callModel, CHEAP_MODEL, type SurfaceRequest } from "./lib/anthropic";
import { applyObserverPassCore, askObserverInputCore, claimObserverPassCore, closeOwnerSuggestionsCore, releaseObserverPassCore, type ObserverInput } from "./lib/askObserver";
import { observeAsks } from "./modelCalls";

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
export const SETTLE_VERDICTS = ["done", "needs_input", "machine_wait"] as const;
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

export const setIdleSummary = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    idle_summary: v.optional(v.string()),
    settle_verdict: v.optional(v.union(...SETTLE_VERDICTS.map((s) => v.literal(s)))),
  },
  handler: (ctx, args) => performSetIdleSummary(ctx, args),
});

async function placedNeedsInput(ctx: any, conv: any): Promise<boolean> {
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  return (await deriveConversationVerdict(ctx, conv, session, Date.now())).state === "needs_input";
}

export async function performSetIdleSummary(ctx: any, args: { conversation_id: any; idle_summary?: string; settle_verdict?: SettleVerdict }): Promise<void> {
  {
    const patch: Record<string, unknown> = {};
    if (args.idle_summary !== undefined) patch.idle_summary = args.idle_summary;
    // Stamped now, after the settle it describes, so isSettleVerdictCurrent
    // holds until the next turn bumps updated_at past it.
    if (args.settle_verdict !== undefined) {
      patch.settle_verdict = args.settle_verdict;
      patch.settle_verdict_at = Date.now();
    }
    if (Object.keys(patch).length) await ctx.db.patch(args.conversation_id, patch);
    // A session its pull request already ended for, now read as finished, may leave the inbox (prSessionClear.ts).
    if (args.settle_verdict === "done") await scheduleClearOnSettle(ctx, args.conversation_id);
    // A session under a role that ended a turn asking something in prose tells
    // its role now that the verdict says so (org-staffing.md S28); stalls and
    // declared blocks were routed at settle time (notifications).
    // A machine_wait with no wake the system sees files needs_input
    // (classifyWorkState), so its role and its people hear it the same way.
    const conv = args.settle_verdict === "needs_input" || args.settle_verdict === "machine_wait" ? await ctx.db.get(args.conversation_id) : null;
    if (conv && (args.settle_verdict === "needs_input" || (await placedNeedsInput(ctx, conv)))) {
      // The turn asked the person something: a closed session a machine woke
      // comes back, a role's, anchor's or standing trigger's home included
      // (settleHideFields; an ordinary one came back at the settle).
      if (conv && !conv.inbox_killed_at) {
        const settle = { returnsOnDone: closeReturnsOnDone(conv), asked: true };
        const back = settleHideFields(conv, settle);
        if (back) await ctx.db.patch(conv._id, back);
        await resurfaceViewerClosesOnSettle(ctx, conv, settle);
      }
      // Under the owners model the reader is its agent owner, a parent
      // session included (lib/agentOwnerWaits); one that cannot be told sends
      // the wait to its people.
      const model = conv ? await agentOwnerFor(ctx, conv) : null;
      if (conv && model) {
        if (model.agent && !model.reachedPeople && !declaredBlocked(conv)) {
          const routed = await routeWaitToAgentOwner(ctx, conv, model.agent, { why: "waiting", since: conv.updated_at ?? Date.now() });
          // Found unreachable only now (it heard at settle time): the wait
          // goes to its people, and the needs-input check rings them.
          if (routed === "unreachable") {
            await escalateWait(ctx, conv);
            await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
          }
        }
      } else if (conv && (conv.org_role_id || conv.standing_role_id) && !declaredBlocked(conv)) {
        await routeUpWaitingSession(ctx, conv, { why: "waiting", since: conv.updated_at ?? Date.now() });
      }
      // A done claim this verdict refutes had no push check at its settle
      // (managedSessions schedules none for "done"): the row needs its person now.
      if (conv && args.settle_verdict === "needs_input" && !conv.inbox_killed_at) {
        const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
        if (session?.agent_status === "done") await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
      }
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
  return shaped;
}

export const getMessagesForSummary = internalQuery({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args): Promise<{ messages: SettleTailMessage[]; doneClaim: boolean }> => {
    // 30, not 10: agentic tails are mostly tool-result carriers, and a window
    // that filters down to nothing produces no summary at all.
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .order("desc")
      .take(SETTLE_TAIL_MESSAGES);
    // The daemon reports "done" while the agent's done pin answers its latest
    // turn: the settle then checks that claim (classifySettle's gate).
    const session = await ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id))
      .first();
    return { messages: shapeSettleTail(messages as any[]), doneClaim: session?.agent_status === "done" };
  },
});

// On a settle the agent did not declare, doubt goes to the person. On a done
// claim (the daemon reports the agent's done pin) the check only refutes: an
// ask the delivered work still depends on refutes it, a choice about what
// comes next does not, and doubt leaves the claim standing. Without the frame
// and its examples the cheap model filed optional "your call" endings as asks
// on every replay (ct-113546, the settle eval's claimed-done freezes).
const UNDECLARED_DOUBT = "When in doubt whether the work asked for is finished, choose needs_input: misfiling a blocked agent as done stalls its work silently, while misfiling a finished one as needs_input only costs the human a glance.";
const DONE_CLAIM_FRAME = `The agent declared this work done. You are checking that claim, so the verdict is done or needs_input. First find the request the work answers (the person's message, or the task it was given), then ask one question: does the FINAL MESSAGE deliver it? If it does, the verdict is done, even when the message goes on to hand the person a decision, a "your call", a question or an offer about what to do NEXT (whether to build more, change a setting, run another check, file something): those are follow-ups the person picks up at leisure, however the message labels them. The verdict is needs_input only when the requested work itself is not delivered, or cannot finish, without something from the person (an answer it needs, an item only they can do, a block), or when the message says an earlier ask of the person is still open.
The line, by example. Follow-ups (done): "Decision for you: do you want me to also build the report page?"; "If you want the gate back sooner, that's your call; otherwise nothing is needed from you"; "Want me to run that count next?"; "Two calls are yours: raise the cap, delete the leftovers"; "Would a wider range change what you do? If not, a single number may serve better." Still the person's (needs_input): "One gap is left: nothing resets it after Monday, so for now snooze it yourself each week"; "Step one needs you: book the appointment"; "Until the tracker ships, write the number in your notes daily"; "The two questions from before are still open: may I ship it?"; "The team meeting decides which option we build" (about the work asked for); a yes/no the work waits on, wherever it sits in the message.`;
const DONE_CLAIM_DOUBT = "When in doubt, the claim stands: done.";

// The classifier prompt, pure so the settle eval grades the exact prod text.
export function buildSettlePrompt(messages: SettleTailMessage[], opts: { doneClaim?: boolean } = {}): string {
  const messageText = messages
    .map((m) => {
      if (m.role === "note") return `Note: ${m.content}`;
      const who = m.role === "assistant" ? "Assistant" : "User";
      return m.isFinal ? `${who} [FINAL MESSAGE — the settle]: ${m.content}` : `${who}: ${m.content}`;
    })
    .join("\n\n");

  return `An agent session just went quiet after its FINAL MESSAGE below. Decide who acts next, then describe the moment in one sentence.
${opts.doneClaim ? `\n${DONE_CLAIM_FRAME}\n` : ""}
Reply with exactly two lines:
VERDICT: <needs_input | done | machine_wait>
SUMMARY: <one sentence>

How to decide — read the FINAL MESSAGE first and let it decide; earlier messages are context only (a wait or a plan mentioned earlier is superseded by whatever the final message says):
- needs_input: the work the human asked for is not finished and needs a person to go on. The final message asks the human anything about that work, offers options or a recommendation to choose from for it, defers a decision on it to a person or a meeting ("standup decides", "your call", "let me know"), hands the human an item it needs — even as a plain statement, no question mark ("Yours: verify the domain", "what ships it: you commit and push", "on your side: sign in") — reports being blocked (missing access, credentials, a failing step it cannot resolve), or says it is waiting on a person (a wait only on a machine is machine_wait, below). Any request, open question or assigned item the asked-for work still depends on = needs_input, however small, wherever it sits in the message.
- done: the final message reports the work asked for FINISHED — the change built and verified, the question answered, the deliverable produced — and that work needs nothing more from anyone. Whatever comes after the delivery and goes beyond the ask leaves it done: suggested or recommended follow-ups, an offer of more work as a question or an aside ("I could also file X", "tell me if you want either"), calls about what to do next with the findings, even when it says they are the human's ("two calls are yours: whether to drop the old cache, whether to open signups"), a closing "next steps" list the AGENT will do itself, a courtesy ("shout if you want changes"). The human picks those up at leisure. The deliverable can be as small as the request: when the human asked only for a reply, giving it is the finished work.
- machine_wait: the work asked for is not finished yet, and all that is left is a machine the agent started or scheduled (CI, a ship, deploy or workflow run, a worker, a check it armed); the message hands the human nothing. Delivered work with the agent's own follow-ups after it is done.
- A plan is not a delivery: a final message that lays out an approach, proposal, design, diagnosis or estimate for work NOT yet executed ("here's how I'd fix it", a spec awaiting implementation, a proposed migration) is the start of the work, not its end — proceeding is the human's call, so needs_input even when it asks nothing.
- A final message that stops mid-plan — it announces what it is about to do ("Now the native build:", "Let me check the logs") and a Note says the agent then halted mid-work — is NOT a delivery: the agent stopped with work unfinished, so needs_input (a human has to look).
Findings are not asks: an audit or report that lists problems it found, gaps or risks is a delivery (done) — the human reads it, along with any fixes it recommends or offers. It is needs_input only when the report itself cannot finish without the human ("confirm X before I continue", "which scope do you want me to audit").
The test is whether the thing ASKED FOR is finished. An audit asked for as an audit is finished when the report lands (done). A fix, feature or change is finished only when it is built — a root cause found, a plan written, an approach proposed on the way to it leaves the work ahead (needs_input).
A machine message after the final message that acknowledges or harvests it (a teammate shutdown_request, "report received") means the delivery landed: done.
${opts.doneClaim ? DONE_CLAIM_DOUBT : UNDECLARED_DOUBT}

SUMMARY rules — for needs_input write the imperative action the human should take, starting with a verb ("Confirm the exact UI change needed", "Choose between the two proposed approaches"); for machine_wait say what it waits on, starting with "Waiting on" ("Waiting on the scheduled check to confirm both deploys"); for done summarize what was last completed, starting with a verb ("Deployed auth fix and verified tests pass"). Never use "please", "the user", or "you". Be specific. One sentence. No quotes or JSON.

Conversation:
${messageText}`;
}

/** The settle classifier request prod posts for a shaped tail; `doneClaim` when it checks the agent's done pin. */
export function settleRequest(tail: SettleTailMessage[], opts: { doneClaim?: boolean } = {}): SurfaceRequest {
  return { model: CHEAP_MODEL, max_tokens: 200, prompt: buildSettlePrompt(tail, opts) };
}

async function classifySettledTail(ctx: any, conversationId: any): Promise<void> {
  const { messages, doneClaim }: { messages: SettleTailMessage[]; doneClaim: boolean } = await ctx.runQuery(internal.idleSummary.getMessagesForSummary, {
    conversation_id: conversationId,
  });

  if (messages.length === 0) return;

  try {
    const reply = await callModel({ ...settleRequest(messages, { doneClaim }), label: "Idle summary", gate: { ctx, scope: { conversationId } } });
    if (!reply) return;
    const { verdict, summary } = parseSettleReply(reply.text);
    const usableSummary = summary && isUsableIdleSummary(summary) ? summary : undefined;

    // The verdict is written even when the summary line fails the prose
    // guards — the two are independent claims about the same settle. A
    // missing verdict writes nothing, so the row keeps its needs-input default.
    if (usableSummary || verdict) {
      await ctx.runMutation(internal.idleSummary.setIdleSummary, {
        conversation_id: conversationId,
        idle_summary: usableSummary,
        settle_verdict: verdict ?? undefined,
      });
    }
    if (usableSummary) {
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
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args): Promise<void> => {
    if (!process.env.ANTHROPIC_API_KEY) return;

    await classifySettledTail(ctx, args.conversation_id);
    // The opt-in observer reads earlier turns once the settle classifier is
    // done with the final one, whether or not it had anything to say.
    try {
      await observeAsks(ctx, args.conversation_id);
    } catch (error) {
      console.error("Ask observer failed:", error);
    }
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
export const classifySettle = internalMutation({
  args: { conversation_id: v.id("conversations"), status_ts: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || !conv.message_count) return { scheduled: false, reason: "no_content" };
    // A nested row speaks through its lead; one adopted into the inbox stands
    // as its own card, so it needs a verdict of its own (ct-113549).
    if ((conv.is_subagent || conv.is_workflow_sub) && !conv.inbox_adopted_at) return { scheduled: false, reason: "subagent" };
    if (conv.inbox_killed_at) return { scheduled: false, reason: "killed" };
    if (isClosedSession(conv)) return { scheduled: false, reason: "closed" };
    const session = await ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", args.conversation_id))
      .first();
    // Scheduled off a specific status change: a newer change has its own run.
    if (args.status_ts !== undefined && session?.agent_status_updated_at !== args.status_ts) {
      return { scheduled: false, reason: "superseded" };
    }
    // A declared park outranks the classifier; don't spend the call. A done
    // claim is checked: final words that ask, offer or hand the person an item
    // need them whatever the pin says (shared doneClaimRefuted).
    const st = session?.agent_status;
    if (st === "dormant" || st === "waiting") return { scheduled: false, reason: "declared" };
    if (st && st !== "idle" && st !== "done") return { scheduled: false, reason: `status_${st}` };
    if (conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at) return { scheduled: false, reason: "current" };
    await ctx.scheduler.runAfter(0, internal.idleSummary.generateIdleSummary, { conversation_id: conv._id });
    return { scheduled: true };
  },
});

// The observer's data, claim and write stay beside the settle trigger.
// modelCalls.ts owns its metered call.
export const askObserverInput = internalQuery({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<ObserverInput | null> => askObserverInputCore(ctx, args.conversation_id, isSummarizableMessage, Date.now()),
});

// The claim stamp, or null. A settle inside the interval leaves one trailing
// run behind, booked here so it is written with the stamp that dedupes it.
export const claimAskObserver = internalMutation({
  args: { conversation_id: v.id("conversations"), last_text_at: v.number() },
  handler: async (ctx, args): Promise<number | null> => {
    const claim = await claimObserverPassCore(ctx, args, Date.now());
    if (!claim) return null;
    if ("claimed_at" in claim) return claim.claimed_at;
    await ctx.scheduler.runAfter(claim.retry_in, internal.modelCalls.observeAsksTrailing, { conversation_id: args.conversation_id });
    return null;
  },
});

export const closeAskObserverSuggestions = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args): Promise<void> => {
    if (await closeOwnerSuggestionsCore(ctx, args.user_id, Date.now())) await ctx.scheduler.runAfter(0, internal.idleSummary.closeAskObserverSuggestions, args);
  },
});

export const releaseAskObserver = internalMutation({
  args: { conversation_id: v.id("conversations"), claimed_at: v.number() },
  handler: (ctx, args): Promise<void> => releaseObserverPassCore(ctx, args),
});

export const applyAskObserver = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    last_text_at: v.number(),
    suggestions: v.array(v.object({ question: v.string(), evidence: v.array(v.string()) })),
    handled: v.array(v.string()),
  },
  handler: (ctx, args) => applyObserverPassCore(ctx, args, Date.now()),
});
