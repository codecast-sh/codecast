// `cast mail`: the person's mail, served to every session from the server
// through Whisk (docs/proposals/personal-integrations.md, section 2). The
// routes call Whisk with the CALLER's own sealed app token (whiskAccessFor),
// so a session on a cloud host or another of the person's machines reads the
// same mailbox as one on the laptop, with no local login.
//
// Two rules hold on every verb:
//
//   - Privacy (decision sd-5121, lib/personalData.ts). Whatever an agent
//     reads lands in its transcript, so a verb runs only from a session that
//     nobody but the caller can read. The calling session comes from the
//     request's session_id; a call with none is a plain terminal, the person
//     themselves. A session that is not private is refused with the reason
//     and told to do this step from a private session.
//   - Sending is the person's. send and reply file a decision card on the
//     calling session showing the recipients, subject and body, and send only
//     when the request names that card answered Send. The card's text is the
//     message, rendered the same way each time, so an approval holds for
//     exactly the message it showed. The Whisk send is keyed by the card, and
//     Whisk lands a repeated key once, so one approval sends one message.
//     Drafts need no card.
//
// Every Whisk call goes through @platform/assistant's whiskMailbox, the same
// Mailbox the hosted assistant's mail tools use.

import { v } from "convex/values";
import type { HttpRouter } from "convex/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./functions";
import { getAuthenticatedUserId } from "./pendingMessages";
import { personalDataAccess, PERSONAL_DATA_BLOCK_WORDS, type PersonalDataBlock } from "./lib/personalData";
import { askCore } from "./sessionDecisions";
import { whiskAccessFor, type WhiskAccess } from "./whisk";
import { whiskWebUrl, type MailAbilities } from "./lib/whisk";
import { registerCliRoute } from "./lib/cliRoute";
import { whiskMailbox } from "@platform/assistant/whisk-engine";
import { SEARCH_MAX_THREADS, type Mailbox, type OutgoingMail } from "@platform/assistant/mail";

// mailCli enters the generated api only after the next push's codegen.
const internalApi = internal as any;

export const MAIL_VERBS = ["ls", "search", "read", "draft", "send", "reply", "archive"] as const;
export type MailVerb = (typeof MAIL_VERBS)[number];

/** Where the person connects mail, named in every refusal that needs it. */
export const MAIL_SETTINGS = "Settings > Integrations > Mail";

export const SEND_OPTION = "Send";
export const DONT_SEND_OPTION = "Don't send";

// ── Who is calling, from where ──────────────────────────────────────────────

export type MailCaller =
  | { error: string; code: string }
  | { user_id: Id<"users">; conversation_id?: Id<"conversations">; session_id?: string; blocked?: PersonalDataBlock };

/** The caller, and whether the session they call from may hold their mail. */
export const caller = internalQuery({
  args: { api_token: v.string(), session_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<MailCaller> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized: run `cast auth` to sign in again.", code: "UNAUTHORIZED" };
    if (!args.session_id) return { user_id: userId };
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

/** The refusal a session that is not private gets, in the person's words. */
export function privacyRefusal(reason: PersonalDataBlock): string {
  return `${PERSONAL_DATA_BLOCK_WORDS[reason]} Mail may enter only a session nobody but you can read, so a private session must do this step: fork one (cast fork) or make this one private.`;
}

/** The refusal for a connection that cannot reach Whisk, or null when it can. */
export function connectionRefusal(access: WhiskAccess): string | null {
  switch (access.state) {
    case "connected":
      return null;
    case "not_configured":
      return "This codecast server has no mail connection set up (Whisk is not configured).";
    case "not_connected":
      return `Mail is not connected. Connect it in ${MAIL_SETTINGS}.`;
    case "reconnect":
      return `Whisk no longer accepts your mail connection${access.email ? ` for ${access.email}` : ""}. Reconnect it in ${MAIL_SETTINGS}.`;
  }
}

const NEEDS: Record<MailVerb, { ability: keyof MailAbilities; what: string }> = {
  ls: { ability: "read_mail", what: "reading mail" },
  search: { ability: "read_mail", what: "reading mail" },
  read: { ability: "read_mail", what: "reading mail" },
  draft: { ability: "modify_mail", what: "drafting" },
  archive: { ability: "modify_mail", what: "archiving" },
  send: { ability: "send_mail", what: "sending" },
  reply: { ability: "send_mail", what: "sending" },
};

// ── Listing ─────────────────────────────────────────────────────────────────

export type ListArgs = { all?: boolean; unread?: boolean; since?: string; from?: string };

/** `ls` as a Gmail search: the inbox unless --all, then each filter. --since
 *  takes a span (2d, 3m, 1y; hours and weeks round up to days) or a date. */
export function listQuery(args: ListArgs): string | { error: string } {
  const parts: string[] = [];
  if (!args.all) parts.push("in:inbox");
  if (args.unread) parts.push("is:unread");
  const since = args.since?.trim();
  if (since) {
    const span = /^(\d+)\s*([hdwmy])$/i.exec(since);
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
    if (span) {
      const n = Number(span[1]);
      const unit = span[2].toLowerCase();
      if (unit === "h") parts.push(`newer_than:${Math.max(1, Math.ceil(n / 24))}d`);
      else if (unit === "w") parts.push(`newer_than:${n * 7}d`);
      else parts.push(`newer_than:${n}${unit}`);
    } else if (date) parts.push(`after:${date[1]}/${date[2]}/${date[3]}`);
    else return { error: `--since takes a span such as 2d or 1w, or a date such as 2026-12-01, not "${since}"` };
  }
  const from = args.from?.trim();
  if (from) parts.push(/\s/.test(from) ? `from:"${from.replace(/"/g, "")}"` : `from:${from}`);
  // Gmail matches nothing for an empty query, so --all alone means recent mail.
  return parts.length ? parts.join(" ") : "newer_than:7d";
}

// ── Approval ────────────────────────────────────────────────────────────────

export type Outgoing = { to: string[]; cc?: string[]; subject: string; body: string; thread?: string };

/** The card's text: exactly the message, so an approval holds for it alone. */
export function approvalContext(mail: Outgoing): string {
  const fence = "`".repeat(Math.max(3, ...[...mail.body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return [
    `**To:** ${mail.to.join(", ")}`,
    ...(mail.cc?.length ? [`**Cc:** ${mail.cc.join(", ")}`] : []),
    `**Subject:** ${mail.subject}`,
    ...(mail.thread ? [`**In thread:** ${mail.thread}`] : []),
    "",
    `${fence}text`,
    mail.body,
    fence,
  ].join("\n");
}

export function approvalQuestion(verb: "send" | "reply", mail: Outgoing): string {
  const to = mail.to.length > 2 ? `${mail.to.slice(0, 2).join(", ")} and ${mail.to.length - 2} more` : mail.to.join(", ");
  return verb === "reply" ? `Send this reply to ${to}?` : `Send this email to ${to}?`;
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
    const same = open.find((d: any) => d.question === args.question && d.context_md === args.context_md);
    if (same?.short_id) return { short_id: same.short_id };
    const asked = await askCore(ctx as any, { userId: args.user_id }, {
      session_id: conversation.session_id,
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

async function keyFor(seed: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`codecast-mail:${seed}`));
  return `cm${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40)}`;
}

// ── The verbs ───────────────────────────────────────────────────────────────

type Ctx = { runQuery: (ref: any, args: any) => Promise<any>; runMutation: (ref: any, args: any) => Promise<any> };

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === "string" ? [value] : []).map((s) => String(s).trim()).filter(Boolean);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const refuse = (error: string, code = "REFUSED") => ({ error, code });
const clampMax = (value: unknown, fallback: number) => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(n, 1), SEARCH_MAX_THREADS);
};

/** One `cast mail` verb, from the request body to the answer the CLI prints. */
export async function mailVerb(ctx: Ctx, verb: MailVerb, body: any, fetchImpl?: typeof fetch): Promise<any> {
  if (typeof body?.api_token !== "string") return refuse("Missing api_token", "UNAUTHORIZED");
  const who: MailCaller = await ctx.runQuery(internalApi.mailCli.caller, {
    api_token: body.api_token,
    ...(text(body.session_id) ? { session_id: body.session_id } : {}),
  });
  if ("error" in who) return refuse(who.error, who.code);
  if (who.blocked) return refuse(privacyRefusal(who.blocked), "NOT_PRIVATE");

  const access = await whiskAccessFor(ctx, who.user_id, fetchImpl);
  const refusal = connectionRefusal(access);
  if (refusal || access.state !== "connected") return refuse(refusal ?? "Mail is not connected.", "NOT_CONNECTED");
  const need = NEEDS[verb];
  if (!access.can[need.ability]) {
    return refuse(`Your mail connection does not allow ${need.what}. Reconnect in ${MAIL_SETTINGS} and grant it.`, "NOT_GRANTED");
  }
  const mailbox = whiskMailbox(access.call, whiskWebUrl());
  try {
    return await runVerb(ctx, verb, body, mailbox, who);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error), "WHISK");
  }
}

async function runVerb(
  ctx: Ctx,
  verb: MailVerb,
  body: any,
  mailbox: Mailbox,
  who: { user_id: Id<"users">; conversation_id?: Id<"conversations"> },
): Promise<any> {
  switch (verb) {
    case "ls": {
      const query = listQuery({ all: !!body.all, unread: !!body.unread, since: text(body.since), from: text(body.from) });
      if (typeof query !== "string") return refuse(query.error, "INVALID");
      return { query, threads: await mailbox.search(query, clampMax(body.max, 20)) };
    }
    case "search": {
      const query = text(body.query);
      if (!query) return refuse("search needs a Gmail query, such as \"from:ana is:unread\"", "INVALID");
      return { query, threads: await mailbox.search(query, clampMax(body.max, 10)) };
    }
    case "read": {
      const thread = text(body.thread);
      if (!thread) return refuse("read needs a thread id", "INVALID");
      return { thread: await mailbox.thread(thread) };
    }
    case "archive": {
      const threads = strings(body.threads);
      if (!threads.length) return refuse("archive needs at least one thread id", "INVALID");
      await mailbox.archive(threads);
      return { archived: threads };
    }
    case "draft": {
      const message = await outgoingFor(mailbox, body, "draft");
      if ("error" in message) return message;
      const saved = await mailbox.saveDraft({ ...message.mail, key: await keyFor(`draft:${crypto.randomUUID()}`) });
      return { draft: saved.draftId, to: message.mail.to, cc: message.mail.cc ?? [], subject: message.mail.subject };
    }
    case "send":
    case "reply": {
      const message = await outgoingFor(mailbox, body, verb);
      if ("error" in message) return message;
      const shown: Outgoing = { to: [...message.mail.to], cc: [...(message.mail.cc ?? [])], subject: message.mail.subject, body: message.mail.body, thread: message.mail.threadId };
      const expected = { question: approvalQuestion(verb, shown), context_md: approvalContext(shown) };
      const ref = text(body.approval)?.trim();
      if (!ref) {
        if (!who.conversation_id) {
          return refuse("Sending needs the person's approval on a decision card, and this call comes from no session to hold one. Run it from your private codecast session, or send it from Whisk.", "NEEDS_SESSION");
        }
        const asked = await ctx.runMutation(internalApi.mailCli.askApproval, { user_id: who.user_id, conversation_id: who.conversation_id, ...expected });
        if ("error" in asked) return refuse(`Could not ask for approval: ${asked.error}`);
        return {
          needs_approval: asked.short_id,
          message: `Sending needs the person's approval in ${asked.short_id}. End your turn dormant naming ${asked.short_id}; when they answer Send, run the same command again with --approval ${asked.short_id}.`,
        };
      }
      const row: ApprovalRow | null = await ctx.runQuery(internalApi.mailCli.approvalRow, { ref });
      const problem = approvalProblem(row, ref, { user_id: String(who.user_id), conversation_id: who.conversation_id ? String(who.conversation_id) : undefined }, expected);
      if (problem) return refuse(problem, "NOT_APPROVED");
      const sent = await mailbox.send({ ...message.mail, key: await keyFor(`send:${row!._id}`) });
      return { sent: sent.messageId, thread: sent.threadId, to: shown.to, cc: shown.cc, subject: shown.subject, approval: ref };
    }
  }
}

/** The message a draft, send or reply carries. A reply (and a draft on a
 *  thread with no --to) is addressed the way the thread's last message asks
 *  (Mailbox.replyEnvelope); a new message names its own recipients. */
async function outgoingFor(mailbox: Mailbox, body: any, verb: "draft" | "send" | "reply"): Promise<{ mail: Omit<OutgoingMail, "key"> } | { error: string; code: string }> {
  const content = typeof body.body === "string" ? body.body : "";
  if (!content.trim()) return refuse(`${verb} needs a body (--body or --body-file)`, "INVALID");
  const thread = text(body.thread)?.trim();
  const to = strings(body.to);
  const cc = strings(body.cc);
  if (verb === "reply" || (thread && !to.length)) {
    if (!thread) return refuse("reply needs a thread id", "INVALID");
    const envelope = await mailbox.replyEnvelope(thread, !!body.all);
    return { mail: { to: envelope.to, cc: envelope.cc, subject: envelope.subject, body: content, threadId: thread, answers: envelope.answers } };
  }
  if (!to.length) return refuse(`${verb} needs at least one recipient (--to)`, "INVALID");
  const subject = text(body.subject)?.trim();
  if (!subject) return refuse(`${verb} needs a subject (--subject)`, "INVALID");
  return { mail: { to, ...(cc.length ? { cc } : {}), subject, body: content, ...(thread ? { threadId: thread } : {}) } };
}

/** /cli/mail/<verb> on the CLI router (http.ts). */
export function registerMailRoutes(http: HttpRouter): void {
  for (const verb of MAIL_VERBS) registerCliRoute(http, `/cli/mail/${verb}`, (ctx, body) => mailVerb(ctx, verb, body));
}
