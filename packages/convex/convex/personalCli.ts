// What every personal-data CLI route shares (`cast mail`, `cast imsg`;
// docs/proposals/personal-integrations.md): who is calling and whether the
// session they call from may hold the person's own data, and the decision
// card that approves one outgoing message.
//
//   - Privacy (decision sd-5121, lib/personalData.ts). Whatever an agent
//     reads lands in its transcript, so a verb runs only from a session that
//     nobody but the caller can read. The calling session comes from the
//     request's session_id, and a call with none is refused: an agent that
//     clears its session env would otherwise pass as the person at a
//     terminal. A session that is not private is refused with the reason and
//     told to do this step from a private session.
//   - Sending is the person's. A send files a decision card on the calling
//     session whose text is exactly the message, rendered the same way each
//     time, and goes ahead only when the request names that card answered
//     Send and still showing that message. Each channel keys its send by the
//     card so one approval sends one message.

import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./functions";
import { getAuthenticatedUserId } from "./pendingMessages";
import { personalDataAccess, PERSONAL_DATA_BLOCK_WORDS, type PersonalDataBlock } from "./lib/personalData";
import { askCore } from "./sessionDecisions";
import { isPriorityCard } from "./lib/priorityCardAccess";

// personalCli enters the generated api only after the next push's codegen.
export const personalInternalApi = (internal: unknown) => (internal as any).personalCli;

export const SEND_OPTION = "Send";
export const DONT_SEND_OPTION = "Don't send";

// ── Who is calling, from where ──────────────────────────────────────────────

export type PersonalCaller =
  | { error: string; code: string }
  | { user_id: Id<"users">; conversation_id?: Id<"conversations">; session_id?: string; blocked?: PersonalDataBlock };

/** The caller, and whether the session they call from may hold their own data. */
export const caller = internalQuery({
  args: { api_token: v.string(), session_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<PersonalCaller> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized: run `cast auth` to sign in again.", code: "UNAUTHORIZED" };
    if (!args.session_id) return { error: NO_SESSION_REFUSAL, code: "NEEDS_SESSION" };
    const conversation = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q: any) => q.eq("session_id", args.session_id))
      .first();
    // A session the server has not seen yet may still sync as a shared one,
    // so it is refused until it can be checked.
    if (!conversation) {
      return { error: "This session has not reached codecast yet, so its privacy cannot be checked. Try again in a moment.", code: "SESSION_UNKNOWN" };
    }
    const access = await personalDataAccess(ctx, conversation, userId);
    return {
      user_id: userId,
      conversation_id: conversation._id,
      session_id: args.session_id,
      ...(access.ok ? {} : { blocked: access.reason }),
    };
  },
});

/** The refusal for a call from outside any codecast session: its privacy cannot be checked. */
export const NO_SESSION_REFUSAL =
  "This runs only inside a codecast session that nobody but you can read, so its privacy can be checked, and this call names no session. Run it from your private codecast session.";

/** The refusal a session that is not private gets, in the person's words. `what` is "Mail", "Messages", … */
export function privacyRefusal(reason: PersonalDataBlock, what: string): string {
  return `${PERSONAL_DATA_BLOCK_WORDS[reason]} ${what} may enter only a session nobody but you can read, so a private session must do this step: fork one (cast fork) or make this one private.`;
}

type RunQuery = { runQuery: (ref: any, args: any) => Promise<any> };

/** The caller of a request body, or the refusal to answer with. */
export async function checkCaller(
  ctx: RunQuery,
  internal: unknown,
  body: any,
  what: string,
): Promise<{ user_id: Id<"users">; conversation_id: Id<"conversations"> } | { error: string; code: string }> {
  if (typeof body?.api_token !== "string") return { error: "Missing api_token", code: "UNAUTHORIZED" };
  const sessionId = typeof body.session_id === "string" && body.session_id.trim() ? body.session_id : undefined;
  const who: PersonalCaller = await ctx.runQuery(personalInternalApi(internal).caller, {
    api_token: body.api_token,
    ...(sessionId ? { session_id: sessionId } : {}),
  });
  if ("error" in who) return who;
  if (who.blocked) return { error: privacyRefusal(who.blocked, what), code: "NOT_PRIVATE" };
  if (!who.conversation_id) return { error: NO_SESSION_REFUSAL, code: "NEEDS_SESSION" };
  return { user_id: who.user_id, conversation_id: who.conversation_id };
}

// ── Approval ────────────────────────────────────────────────────────────────

/** A fenced block that holds `body` whatever backticks it carries. */
export function fenced(body: string, lang = "text"): string {
  const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}${lang}\n${body}\n${fence}`;
}

/** File the card on the calling session, or reuse the open one asking the same. */
export const askApproval = internalMutation({
  args: { user_id: v.id("users"), conversation_id: v.id("conversations"), question: v.string(), context_md: v.string() },
  handler: async (ctx, args): Promise<{ short_id: string } | { error: string }> => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation?.session_id) return { error: "This session cannot hold a decision card." };
    const open = await ctx.db
      .query("session_decisions")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", args.conversation_id).eq("status", "pending"))
      .collect();
    // A priority card is never reused as a send approval.
    const same = open.find((d: any) => !isPriorityCard(d) && d.question === args.question && d.context_md === args.context_md);
    if (same?.short_id) return { short_id: same.short_id };
    const asked = await askCore(ctx as any, { userId: args.user_id }, {
      session_id: String(conversation._id),
      question: args.question,
      options: [{ label: SEND_OPTION }, { label: DONT_SEND_OPTION }],
      context_md: args.context_md,
      category: "external",
      blocking: true,
    });
    if (asked?.error) return { error: String(asked.error) };
    const row: any = await ctx.db.get(asked.id);
    return { short_id: row?.short_id ?? String(asked.id) };
  },
});

export type ApprovalRow = {
  _id: string;
  short_id?: string;
  user_id: string;
  conversation_id: string;
  question: string;
  context_md?: string;
  status: string;
  answer_index?: number;
  options: { label: string }[];
};

/** A decision by its sd-N, for the approval check. */
export const approvalRow = internalQuery({
  args: { ref: v.string() },
  handler: async (ctx, args): Promise<ApprovalRow | null> => {
    const ref = args.ref.trim();
    const row: any = await ctx.db
      .query("session_decisions")
      .withIndex("by_short_id", (q: any) => q.eq("short_id", ref))
      .first();
    if (!row) return null;
    return {
      _id: String(row._id),
      short_id: row.short_id,
      user_id: String(row.user_id),
      conversation_id: String(row.conversation_id),
      question: row.question,
      context_md: row.context_md,
      status: row.status,
      answer_index: row.answer_index,
      options: row.options.map((o: any) => ({ label: o.label })),
    };
  },
});

/** Whether a decision approves this exact message for this caller: theirs,
 *  asked from this session (any of theirs from a plain terminal), answered
 *  Send, and showing this message. Null when it holds, else why not. */
export function approvalProblem(
  row: ApprovalRow | null,
  ref: string,
  who: { user_id: string; conversation_id?: string },
  expected: { question: string; context_md: string },
): string | null {
  if (!row || row.user_id !== who.user_id) return `No approval ${ref} of yours.`;
  if (who.conversation_id && row.conversation_id !== who.conversation_id) return `${ref} was asked from another session.`;
  if (row.status === "pending") return `${ref} is not answered yet. End your turn dormant naming ${ref}; the answer wakes you.`;
  const answered = row.status === "answered" && row.answer_index !== undefined ? row.options[row.answer_index]?.label : undefined;
  if (answered !== SEND_OPTION) return `The person did not approve sending in ${ref}.`;
  if (row.question !== expected.question || row.context_md !== expected.context_md) {
    return `${ref} approved a different message. Run the command without --approval to ask for this one.`;
  }
  return null;
}

type Ctx = RunQuery & { runMutation: (ref: any, args: any) => Promise<any> };

export type ApprovalOutcome =
  | { approved: ApprovalRow; ref: string }
  | { needs_approval: string; message: string }
  | { error: string; code: string };

/**
 * The approval step of a send: with no `ref`, file (or reuse) the card and
 * say how to continue; with one, check it approves exactly `expected`.
 */
export async function requireApproval(
  ctx: Ctx,
  internal: unknown,
  who: { user_id: Id<"users">; conversation_id: Id<"conversations"> },
  expected: { question: string; context_md: string },
  ref: string | undefined,
): Promise<ApprovalOutcome> {
  const api = personalInternalApi(internal);
  if (!ref) {
    const asked = await ctx.runMutation(api.askApproval, { user_id: who.user_id, conversation_id: who.conversation_id, ...expected });
    if ("error" in asked) return { error: `Could not ask for approval: ${asked.error}`, code: "REFUSED" };
    return {
      needs_approval: asked.short_id,
      message: `Sending needs the person's approval in ${asked.short_id}. End your turn dormant naming ${asked.short_id}; when they answer Send, run the same command again with --approval ${asked.short_id}.`,
    };
  }
  const row: ApprovalRow | null = await ctx.runQuery(api.approvalRow, { ref });
  const problem = approvalProblem(row, ref, { user_id: String(who.user_id), conversation_id: String(who.conversation_id) }, expected);
  if (problem) return { error: problem, code: "NOT_APPROVED" };
  return { approved: row!, ref };
}
