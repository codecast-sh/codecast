// New mail from Whisk, server to server (docs/proposals/personal-integrations.md
// section 2, "Mail is an event"). Whisk posts an envelope for each new
// incoming message on a connected person's mailboxes to POST /whisk/events;
// codecast turns it into the `mail` trigger event.
//
// The wire contract is Whisk's (its convex/lib/appEvents.ts):
//
//   X-Whisk-Timestamp: <unix seconds>
//   X-Whisk-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>" under WHISK_APP_SECRET_CODECAST>
//   body: the envelope below, JSON. Never the message body.
//
// This module is the pure half: the signature check, the envelope, what a
// trigger's mail narrowings admit, and the words a run is woken with.

import { signedUnder } from "./hmac";

export const WHISK_MAIL_EVENT = "mail.received";

/** How far a timestamp may sit from now before the event is refused as a replay. */
export const WHISK_EVENT_SKEW_MS = 5 * 60_000;

export type WhiskMailEnvelope = {
  type: typeof WHISK_MAIL_EVENT;
  /** Whisk's id for the app login (the code exchange's connection_id). */
  app_session: string;
  whisk_user_id: string;
  account_email: string;
  thread_id: string;
  message_id: string;
  from: { email: string; name?: string };
  subject: string;
  received_at: number;
  lane?: string;
};

/** Whether `signature` signs `body` at `timestamp` under `secret` (or
 *  `previous`, while the secret is being replaced), and the timestamp is recent. Fails closed on anything missing or malformed. */
export async function verifyWhiskSignature(
  secret: string | null | undefined,
  timestamp: string | null | undefined,
  signature: string | null | undefined,
  body: string,
  nowMs: number,
  previous?: string | null,
): Promise<boolean> {
  if (!secret || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs - Number(timestamp) * 1000) > WHISK_EVENT_SKEW_MS) return false;
  const presented = signature.trim().toLowerCase().replace(/^sha256=/, "");
  return signedUnder(`${timestamp}.${body}`, presented, secret, previous);
}

// Gmail ids are hex; Whisk ids are Convex ids. Anything else is refused, so
// an id can be put in a command line without quoting.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const str = (x: unknown, max: number): string | undefined => (typeof x === "string" && x.length <= max ? x : undefined);

/** The envelope, or null when the body is not one. */
export function parseWhiskMailEnvelope(raw: unknown): WhiskMailEnvelope | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const from = b.from && typeof b.from === "object" ? (b.from as Record<string, unknown>) : null;
  const app_session = str(b.app_session, 128);
  const whisk_user_id = str(b.whisk_user_id, 128);
  const thread_id = str(b.thread_id, 128);
  const message_id = str(b.message_id, 128);
  const fromEmail = str(from?.email, 320);
  const account_email = str(b.account_email, 320);
  if (b.type !== WHISK_MAIL_EVENT || !app_session || !whisk_user_id || !account_email || !fromEmail) return null;
  if (!thread_id || !ID.test(thread_id) || !message_id || !ID.test(message_id)) return null;
  if (typeof b.received_at !== "number" || !Number.isFinite(b.received_at)) return null;
  const name = str(from?.name, 320);
  const lane = str(b.lane, 64);
  return {
    type: WHISK_MAIL_EVENT,
    app_session,
    whisk_user_id,
    account_email,
    thread_id,
    message_id,
    from: { email: fromEmail, ...(name ? { name } : {}) },
    subject: str(b.subject, 2000) ?? "",
    received_at: b.received_at,
    ...(lane ? { lane } : {}),
  };
}

/** What a mail event carries for matching. */
export type MailMatch = { from_email: string; from_name?: string; thread_id: string; lane?: string };

/**
 * Whether a trigger's mail narrowings admit a message. `from` is an address
 * (exact), "@domain" (the address ends with it), or a word found in the
 * sender's address or name; `thread` is a Gmail thread id; `lane` a Whisk
 * lane name. A narrowing the trigger does not set admits everything.
 */
export function mailFilterAdmits(filter: { from?: string; thread?: string; lane?: string }, mail: MailMatch): boolean {
  const from = filter.from?.trim().toLowerCase();
  if (from) {
    const email = mail.from_email.toLowerCase();
    const name = (mail.from_name ?? "").toLowerCase();
    const ok = from.startsWith("@") ? email.endsWith(from) : from.includes("@") ? email === from : email.includes(from) || name.includes(from);
    if (!ok) return false;
  }
  if (filter.thread?.trim() && filter.thread.trim() !== mail.thread_id) return false;
  if (filter.lane?.trim() && filter.lane.trim().toLowerCase() !== (mail.lane ?? "").toLowerCase()) return false;
  return true;
}

/** The command a woken run reads the thread with. */
export function mailReadCommand(threadId: string): string {
  return `whisk read ${threadId}`;
}

/** What a run whose session is private to the mail's owner is told: who
 *  wrote, the subject, and how to read the thread. Never the body. */
export function mailEventRef(envelope: WhiskMailEnvelope): { title: string; read: string } {
  const who = envelope.from.name ? `${envelope.from.name} <${envelope.from.email}>` : envelope.from.email;
  const lane = envelope.lane ? ` [${envelope.lane}]` : "";
  return {
    title: `Mail to ${envelope.account_email} from ${who}: ${envelope.subject || "(no subject)"}${lane} (thread ${envelope.thread_id})`,
    read: mailReadCommand(envelope.thread_id),
  };
}

/** What any other run is told (decision sd-5121): that mail matched, and
 *  nothing about it, since its session can be read by someone else. */
export const REDACTED_MAIL_REF = {
  title: "New mail matched your trigger. This session is not private to you, so who sent it and what it says stay out of it: read it from a session only you can see.",
};
