/**
 * The `cast imsg` verbs, run on the Mac that holds the person's Messages
 * (docs/proposals/personal-integrations.md, section 3). The same function
 * answers a session on this Mac and a session on a cloud host whose request
 * arrived over the laptop link (imsg/remote.ts), so the rules live once:
 *
 *   - Before every read and send, the gate asks the server whether the
 *     calling session may hold the person's texts (/cli/imsg/access, the
 *     privacy rule `cast mail` runs). Nothing is read before it says yes.
 *   - A send needs the person's approval on a decision card showing exactly
 *     the recipient and the text (/cli/imsg/send). The server hands back one
 *     key per approved card, and this Mac sends each key once (sentLedger).
 *
 * The archive is read through the Messages service the computer helper runs
 * (@platform/imsg), never directly: only the helper holds Full Disk Access.
 */

import type { Chat, Message, MessagesBackend } from "@platform/imsg/messages";
import { resolveChat, resolveTarget } from "@platform/imsg/resolve";

export const IMSG_VERBS = ["ls", "read", "search", "unread", "send"] as const;
export type ImsgVerb = (typeof IMSG_VERBS)[number];

/** The command a person types, named in resolver errors. */
const CLI = "cast imsg";

export class ImsgRefusal extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export type SendApproval = { approved: string; key: string } | { needs_approval: string; message: string };

/** The server's two checks, for one calling session. */
export interface ImsgGate {
  /** Throws ImsgRefusal when the calling session may not hold the person's texts. */
  access(): Promise<void>;
  approveSend(message: { to: string; members?: string[]; text: string; approval?: string }): Promise<SendApproval>;
}

/** Which approved sends this Mac already made, by key. */
export interface SentLedger {
  /**
   * Take the key for one send, atomically: false when it was taken before,
   * by an earlier send or a concurrent one. A taken key is never given back,
   * since a send that failed may still have reached Messages.
   */
  claim(key: string): boolean;
}

export interface ImsgArgs {
  who?: string;
  query?: string;
  text?: string;
  limit?: number;
  since?: string;
  chat?: string;
  approval?: string;
  unread?: boolean;
}

export interface ChatRow {
  id: number;
  name: string;
  group: boolean;
  handles: string[];
  unread: number;
  at: string | null;
}

export interface MessageRow {
  id: number;
  chat: number;
  at: string;
  from: string;
  fromMe: boolean;
  text: string;
  attachments?: string[];
}

const iso = (ms: number | null | undefined): string | null => (ms ? new Date(ms).toISOString() : null);

const clamp = (n: unknown, fallback: number, max: number): number => {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.min(Math.max(v, 1), max);
};

/** "2d", "3h", "1w" or a date to epoch ms. */
export function sinceMs(since: string | undefined, now = Date.now()): number | undefined {
  const s = since?.trim();
  if (!s) return undefined;
  const span = /^(\d+)\s*([hdw])$/i.exec(s);
  if (span) return now - Number(span[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[span[2]!.toLowerCase() as "h" | "d" | "w"];
  const date = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00`) : NaN;
  if (Number.isFinite(date)) return date;
  throw new ImsgRefusal(`--since takes a span such as 2d or 1w, or a date such as 2026-12-01, not "${s}"`, "INVALID");
}

async function chatName(b: MessagesBackend, chat: Chat): Promise<string> {
  if (chat.name) return chat.name;
  if (chat.isGroup) return chat.handles.map((h) => h.address).join(", ") || chat.identifier;
  const address = chat.handles[0]?.address ?? chat.identifier;
  const contact = await b.contactFor(address);
  return contact ? `${contact.name} (${address})` : address;
}

async function chatRow(b: MessagesBackend, chat: Chat): Promise<ChatRow> {
  return { id: chat.id, name: await chatName(b, chat), group: chat.isGroup, handles: chat.handles.map((h) => h.address), unread: chat.unread, at: iso(chat.lastAt) };
}

function messageRow(m: Message): MessageRow {
  const text = m.text ?? (m.event ? `(${m.event})` : m.isAudio ? "(audio message)" : "");
  return {
    id: m.id,
    chat: m.chatId,
    at: iso(m.at)!,
    from: m.fromMe ? "me" : (m.from ?? "?"),
    fromMe: m.fromMe,
    text,
    ...(m.attachments.length ? { attachments: m.attachments.map((a) => a.name) } : {}),
  };
}

/** One verb, from its arguments to the answer the CLI prints. */
export async function runImsgVerb(verb: ImsgVerb, args: ImsgArgs, deps: { backend: () => Promise<MessagesBackend>; gate: ImsgGate; ledger: SentLedger }): Promise<any> {
  if (!IMSG_VERBS.includes(verb)) throw new ImsgRefusal(`unknown verb ${verb}`, "INVALID");
  // The server says yes before anything is read.
  await deps.gate.access();
  const b = await deps.backend();
  switch (verb) {
    case "ls": {
      const chats = await b.listChats({ limit: clamp(args.limit, 25, 100), unreadOnly: !!args.unread, sinceMs: sinceMs(args.since) });
      return { chats: await Promise.all(chats.map((c) => chatRow(b, c))) };
    }
    case "read": {
      if (!args.who?.trim()) throw new ImsgRefusal("read needs who: a chat id from `cast imsg ls`, a phone number, an email, or a name", "INVALID");
      const chat = await chatFor(b, args.who!);
      const messages = await b.listMessages({ chatId: chat.id, limit: clamp(args.limit, 30, 200), sinceMs: sinceMs(args.since) });
      return { chat: await chatRow(b, chat), messages: messages.map(messageRow).sort((x, y) => x.at.localeCompare(y.at)) };
    }
    case "search": {
      const query = args.query?.trim();
      if (!query) throw new ImsgRefusal("search needs the text to look for", "INVALID");
      const chat = args.chat?.trim() ? await chatFor(b, args.chat) : null;
      const messages = await b.listMessages({ query, limit: clamp(args.limit, 20, 100), sinceMs: sinceMs(args.since), ...(chat ? { chatId: chat.id } : {}) });
      return { query, messages: messages.map(messageRow) };
    }
    case "unread": {
      const messages = await b.listMessages({ unreadOnly: true, limit: clamp(args.limit, 50, 200), sinceMs: sinceMs(args.since) });
      return { messages: messages.map(messageRow).sort((x, y) => x.at.localeCompare(y.at)) };
    }
    case "send":
      return send(b, args, deps);
  }
}

async function send(b: MessagesBackend, args: ImsgArgs, deps: { gate: ImsgGate; ledger: SentLedger }): Promise<any> {
  if (!args.who?.trim()) throw new ImsgRefusal("send needs who: a chat id, a phone number, an email, or a name", "INVALID");
  const text = args.text ?? "";
  if (!text.trim()) throw new ImsgRefusal("send needs the message text", "INVALID");
  const resolved = await asRefusal(() => resolveTarget(b, args.who!, CLI));
  const target = await asRefusal(() => b.target(resolved.chat, resolved.address));
  const to = resolved.chat
    ? await chatName(b, resolved.chat)
    : resolved.contact ? `${resolved.contact.name} (${resolved.address})` : resolved.address!;
  const members = resolved.chat?.isGroup ? resolved.chat.handles.map((h) => h.address) : undefined;
  const approval = await deps.gate.approveSend({ to, ...(members ? { members } : {}), text, ...(args.approval ? { approval: args.approval.trim() } : {}) });
  if ("needs_approval" in approval) return approval;
  if (!deps.ledger.claim(approval.key)) {
    throw new ImsgRefusal(`${approval.approved} was already used to send from this Mac. One approval sends one message; run without --approval to ask again.`, "ALREADY_SENT");
  }
  try {
    await b.send(target, { text });
  } catch (err) {
    // The key stays used: Messages may have taken the text before the error.
    throw new ImsgRefusal(`The send under ${approval.approved} failed and may or may not have reached Messages: ${err instanceof Error ? err.message : String(err)}. Check Messages, then ask for a new approval if it did not go.`, "SEND_FAILED");
  }
  return { sent: true, to, approval: approval.approved };
}

/** A chat guid as Messages writes it ("iMessage;+;chat123"), the id a trigger names: the same on every Mac. */
const CHAT_GUID = /^(iMessage|SMS|RCS|any);[-+];\S+$/;

/** `<who>` as a chat: a chat guid, else the resolver's chat id, address, contact or group name. */
async function chatFor(b: MessagesBackend, who: string): Promise<Chat> {
  const text = who.trim();
  if (CHAT_GUID.test(text)) {
    const chat = (await b.listChats({ limit: 5000 })).find((c) => c.guid === text);
    if (!chat) throw new ImsgRefusal(`No chat ${text} on this Mac. Run "${CLI} ls" for the list.`, "NOT_FOUND");
    return chat;
  }
  return asRefusal(() => resolveChat(b, text, CLI));
}

async function asRefusal<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ImsgRefusal) throw err;
    throw new ImsgRefusal(err instanceof Error ? err.message : String(err), "NOT_FOUND");
  }
}
