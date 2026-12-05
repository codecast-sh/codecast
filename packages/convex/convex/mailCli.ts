// `cast mail`: the person's mail, served to every session from the server
// through Whisk (docs/proposals/personal-integrations.md, section 2). The
// routes call Whisk with the CALLER's own sealed app token (whiskAccessFor),
// so a session on a cloud host or another of the person's machines reads the
// same mailbox as one on the laptop, with no local login.
//
// Two rules hold on every verb, both in personalCli.ts, which `cast imsg`
// shares:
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

import type { HttpRouter } from "convex/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { checkCaller, fenced, requireApproval } from "./personalCli";
import { whiskAccessFor, type WhiskAccess } from "./whisk";
import { whiskWebUrl, type MailAbilities } from "./lib/whisk";
import { registerCliRoute } from "./lib/cliRoute";
import { whiskMailbox } from "@platform/assistant/whisk-engine";
import { SEARCH_MAX_THREADS, type Mailbox, type OutgoingMail } from "@platform/assistant/mail";


export const MAIL_VERBS = ["ls", "search", "read", "draft", "send", "reply", "archive"] as const;
export type MailVerb = (typeof MAIL_VERBS)[number];

/** Where the person connects mail, named in every refusal that needs it. */
export const MAIL_SETTINGS = "Settings > Integrations > Mail";

// ── Connection ──────────────────────────────────────────────────────────────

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
  return [
    `**To:** ${mail.to.join(", ")}`,
    ...(mail.cc?.length ? [`**Cc:** ${mail.cc.join(", ")}`] : []),
    `**Subject:** ${mail.subject}`,
    ...(mail.thread ? [`**In thread:** ${mail.thread}`] : []),
    "",
    fenced(mail.body),
  ].join("\n");
}

export function approvalQuestion(verb: "send" | "reply", mail: Outgoing): string {
  const to = mail.to.length > 2 ? `${mail.to.slice(0, 2).join(", ")} and ${mail.to.length - 2} more` : mail.to.join(", ");
  return verb === "reply" ? `Send this reply to ${to}?` : `Send this email to ${to}?`;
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
  const who = await checkCaller(ctx, internal, body, "Mail");
  if ("error" in who) return who;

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
      const approval = await requireApproval(ctx, internal, who, expected, text(body.approval)?.trim(), "send it from Whisk");
      if (!("approved" in approval)) return approval;
      const { approved: row, ref } = approval;
      const sent = await mailbox.send({ ...message.mail, key: await keyFor(`send:${row._id}`) });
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
