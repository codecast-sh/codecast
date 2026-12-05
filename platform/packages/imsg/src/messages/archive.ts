import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Database } from "bun:sqlite";
import { canonicalAddress } from "./addresses";

export { canonicalAddress };
import { decodeAttributedBody } from "./typedstream";

// The Messages archive is one SQLite file, ~/Library/Messages/chat.db, that
// Messages.app owns and every process with Full Disk Access may read. This
// module is the only place that knows its schema: chats, the handles in
// them, messages joined to chats, tapbacks joined to messages, and the
// files on disk that attachments point at. Everything is read only.

/** Read when asked, so IMSG_MESSAGES_DIR set after import (tests) still counts. */
export const messagesDir = () => process.env.IMSG_MESSAGES_DIR || path.join(os.homedir(), "Library", "Messages");
export const chatDbPath = () => path.join(messagesDir(), "chat.db");

/** Apple stores dates as nanoseconds since 2001-01-01 (older rows: seconds). */
const APPLE_EPOCH_MS = 978_307_200_000;
export function appleToMs(v: number | bigint | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (n === 0) return null;
  return n > 1e11 ? Math.round(n / 1e6) + APPLE_EPOCH_MS : n * 1000 + APPLE_EPOCH_MS;
}
/** A value that goes into SQL text must be a number: the socket hands over whatever a client sent. */
function int(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} must be a whole number`);
  return n;
}

export function msToApple(ms: number): number {
  return (ms - APPLE_EPOCH_MS) * 1e6;
}

export class NoAccess extends Error {
  constructor(detail: string) {
    super(
      `Cannot read ${chatDbPath()} (${detail}).\n` +
        `The process running imsg needs Full Disk Access: System Settings > Privacy & Security > Full Disk Access, ` +
        `add your terminal (and tmux, if you run inside it). Run "imsg doctor" to check.`,
    );
  }
}

let handle: { path: string; db: Database } | null = null;

/** The archive, read only. Opened once per path. */
export function db(): Database {
  const file = chatDbPath();
  if (handle?.path === file) return handle.db;
  if (!fs.existsSync(file)) throw new NoAccess("file not found");
  try {
    fs.accessSync(file, fs.constants.R_OK);
    const opened = new Database(file, { readonly: true });
    opened.query("select 1 from message limit 1").get();
    handle = { path: file, db: opened };
    return opened;
  } catch (error) {
    throw new NoAccess(error instanceof Error ? error.message.replace(/\s+/g, " ") : String(error));
  }
}

export function canRead(): { ok: true } | { ok: false; reason: string } {
  try {
    db();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
  }
}

// Shapes
// ---------------------------------------------------------------------------

export type Service = "iMessage" | "SMS" | "RCS" | string;

export interface Handle {
  id: number;
  /** The address as Messages stores it: E.164 phone or lowercase email. */
  address: string;
  service: Service;
}

export interface Chat {
  id: number;
  guid: string;
  identifier: string;
  service: Service;
  isGroup: boolean;
  /** The group's name when someone set one. */
  name: string | null;
  handles: Handle[];
  lastAt: number | null;
  unread: number;
  /** The account that owns this chat on this Mac: "P:+1…" or "E:me@…". */
  account: string | null;
  /** The last message's text, when the caller asked for it. */
  snippet?: string | null;
}

export interface Attachment {
  id: number;
  guid: string;
  /** Absolute path on this Mac, or null when the file was never downloaded. */
  path: string | null;
  name: string;
  mime: string | null;
  bytes: number;
  isSticker: boolean;
}

export type TapbackKind = "love" | "like" | "dislike" | "laugh" | "emphasize" | "question" | "emoji";

export interface Tapback {
  kind: TapbackKind;
  /** The emoji for a custom tapback, else the standard glyph. */
  emoji: string;
  fromMe: boolean;
  from: string | null;
  at: number | null;
}

export interface Message {
  id: number;
  guid: string;
  chatId: number;
  fromMe: boolean;
  /** Sender address for incoming messages; null when from me. */
  from: string | null;
  text: string | null;
  at: number;
  service: Service;
  isRead: boolean;
  readAt: number | null;
  deliveredAt: number | null;
  /** Edited or unsent (retracted) in place. */
  editedAt: number | null;
  retractedAt: number | null;
  /** The message this one was sent as a threaded reply to. */
  replyToGuid: string | null;
  attachments: Attachment[];
  tapbacks: Tapback[];
  /** A group event rather than a message: someone joined, left, renamed. */
  event: string | null;
  isAudio: boolean;
  error: number;
}

// Chats
// ---------------------------------------------------------------------------

type ChatRow = {
  ROWID: number;
  guid: string;
  chat_identifier: string;
  service_name: string;
  style: number;
  display_name: string | null;
  account_login: string | null;
  last_at: number | null;
};

const CHAT_SELECT = `
  select c.ROWID, c.guid, c.chat_identifier, c.service_name, c.style, c.display_name, c.account_login,
         (select max(message_date) from chat_message_join j where j.chat_id = c.ROWID) as last_at
  from chat c`;

function handlesFor(chatIds: number[]): Map<number, Handle[]> {
  const out = new Map<number, Handle[]>();
  if (chatIds.length === 0) return out;
  const rows = db()
    .query<{ chat_id: number; ROWID: number; id: string; service: string }, []>(
      `select j.chat_id, h.ROWID, h.id, h.service from chat_handle_join j join handle h on h.ROWID = j.handle_id
       where j.chat_id in (${chatIds.join(",")}) order by h.ROWID`,
    )
    .all();
  for (const r of rows) {
    const list = out.get(r.chat_id) ?? [];
    list.push({ id: r.ROWID, address: r.id, service: r.service });
    out.set(r.chat_id, list);
  }
  return out;
}

function unreadFor(chatIds: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (chatIds.length === 0) return out;
  const rows = db()
    .query<{ chat_id: number; n: number }, []>(
      `select j.chat_id, count(*) as n from chat_message_join j join message m on m.ROWID = j.message_id
       where j.chat_id in (${chatIds.join(",")}) and m.is_from_me = 0 and m.is_read = 0 and m.item_type = 0
         and m.associated_message_type = 0
       group by j.chat_id`,
    )
    .all();
  for (const r of rows) out.set(r.chat_id, r.n);
  return out;
}

function toChats(rows: ChatRow[]): Chat[] {
  const ids = rows.map((r) => r.ROWID);
  const handles = handlesFor(ids);
  const unread = unreadFor(ids);
  return rows.map((r) => ({
    id: r.ROWID,
    guid: r.guid,
    identifier: r.chat_identifier,
    service: r.service_name,
    isGroup: r.style === 43,
    name: r.display_name || null,
    handles: handles.get(r.ROWID) ?? [],
    lastAt: appleToMs(r.last_at),
    unread: unread.get(r.ROWID) ?? 0,
    account: r.account_login,
  }));
}

export interface ListChatsOptions {
  limit?: number;
  sinceMs?: number | null;
  unreadOnly?: boolean;
  kind?: "group" | "direct" | null;
}

/** Chats by last activity, newest first. Empty chats are left out. */
export function listChats(opts: ListChatsOptions = {}): Chat[] {
  const where = ["last_at is not null"];
  if (opts.sinceMs) where.push(`last_at >= ${msToApple(int(opts.sinceMs, "sinceMs"))}`);
  if (opts.kind === "group") where.push("c.style = 43");
  if (opts.kind === "direct") where.push("c.style = 45");
  const rows = db()
    .query<ChatRow, []>(`${CHAT_SELECT} where ${where.join(" and ")} order by last_at desc limit ${opts.unreadOnly ? 2000 : Math.max(1, int(opts.limit ?? 25, "limit"))}`)
    .all();
  let chats = toChats(rows);
  if (opts.unreadOnly) chats = chats.filter((c) => c.unread > 0).slice(0, Math.max(1, int(opts.limit ?? 25, "limit")));
  return chats;
}

export function getChat(id: number): Chat | null {
  const row = db().query<ChatRow, [number]>(`${CHAT_SELECT} where c.ROWID = ?`).get(id);
  return row ? toChats([row])[0]! : null;
}

/** Every chat one address takes part in, direct chats first. */
export function chatsWithAddress(address: string): Chat[] {
  const rows = db()
    .query<ChatRow, [string]>(
      `${CHAT_SELECT} where c.ROWID in (select j.chat_id from chat_handle_join j join handle h on h.ROWID = j.handle_id where h.id = ?)
       order by c.style desc, last_at desc`,
    )
    .all(address);
  return toChats(rows);
}

/** Group chats whose name contains the words. */
export function chatsNamed(text: string): Chat[] {
  const rows = db()
    .query<ChatRow, [string]>(`${CHAT_SELECT} where c.display_name like ? order by last_at desc`)
    .all(`%${text}%`);
  return toChats(rows);
}

/** Every address this Mac is signed in as, from the chats it owns. */
export function myAddresses(): string[] {
  const rows = db()
    .query<{ account_login: string }, []>("select distinct account_login from chat where account_login is not null and account_login != ''")
    .all();
  return [...new Set(rows.map((r) => r.account_login.replace(/^[PE]:/, "")))];
}

// Messages
// ---------------------------------------------------------------------------

type MessageRow = {
  ROWID: number;
  guid: string;
  chat_id: number;
  is_from_me: number;
  sender: string | null;
  text: string | null;
  attributedBody: Uint8Array | null;
  date: number;
  date_read: number | null;
  date_delivered: number | null;
  date_edited: number | null;
  date_retracted: number | null;
  is_read: number;
  service: string;
  item_type: number;
  group_title: string | null;
  group_action_type: number;
  associated_message_guid: string | null;
  associated_message_type: number;
  reply_to_guid: string | null;
  thread_originator_guid: string | null;
  is_audio_message: number;
  error: number;
  cache_has_attachments: number;
};

const MESSAGE_SELECT = `
  select m.ROWID, m.guid, j.chat_id, m.is_from_me, h.id as sender, m.text, m.attributedBody, m.date, m.date_read,
         m.date_delivered, m.date_edited, m.date_retracted, m.is_read, m.service, m.item_type, m.group_title,
         m.group_action_type, m.associated_message_guid, m.associated_message_type, m.reply_to_guid,
         m.thread_originator_guid, m.is_audio_message, m.error, m.cache_has_attachments
  from message m
  join chat_message_join j on j.message_id = m.ROWID
  left join handle h on h.ROWID = m.handle_id`;

const TAPBACKS: Record<number, { kind: TapbackKind; emoji: string }> = {
  2000: { kind: "love", emoji: "❤️" },
  2001: { kind: "like", emoji: "👍" },
  2002: { kind: "dislike", emoji: "👎" },
  2003: { kind: "laugh", emoji: "😂" },
  2004: { kind: "emphasize", emoji: "‼️" },
  2005: { kind: "question", emoji: "❓" },
  2006: { kind: "emoji", emoji: "" },
};

function isTapback(type: number): boolean {
  return (type >= 2000 && type <= 2006) || (type >= 3000 && type <= 3006);
}

/** "p:0/GUID" and "bp:GUID" both point at the message GUID. */
function targetGuid(assoc: string | null): string | null {
  if (!assoc) return null;
  const m = assoc.match(/^(?:p:\d+\/|bp:)?(.+)$/);
  return m ? m[1]! : assoc;
}

export function messageText(row: { text: string | null; attributedBody: Uint8Array | null }): string | null {
  if (row.text && row.text.length > 0) return row.text;
  const decoded = decodeAttributedBody(row.attributedBody);
  return decoded && decoded.length > 0 ? decoded : null;
}

function eventText(row: MessageRow, names: (a: string | null) => string): string | null {
  if (row.item_type === 0) return null;
  const who = row.is_from_me ? "You" : names(row.sender);
  if (row.item_type === 1) return row.group_action_type === 1 ? `${who} removed someone` : `${who} added someone`;
  if (row.item_type === 2) return `${who} named the group "${row.group_title ?? ""}"`;
  if (row.item_type === 3) return `${who} left the group`;
  if (row.item_type === 4) return `${who} shared a location`;
  if (row.item_type === 5) return `${who} started an audio call`;
  if (row.item_type === 6) return `${who} started a video call`;
  return `${who}: event ${row.item_type}`;
}

function attachmentsFor(messageIds: number[]): Map<number, Attachment[]> {
  const out = new Map<number, Attachment[]>();
  if (messageIds.length === 0) return out;
  const rows = db()
    .query<
      { message_id: number; ROWID: number; guid: string; filename: string | null; transfer_name: string | null; mime_type: string | null; total_bytes: number; is_sticker: number },
      []
    >(
      `select j.message_id, a.ROWID, a.guid, a.filename, a.transfer_name, a.mime_type, a.total_bytes, a.is_sticker
       from message_attachment_join j join attachment a on a.ROWID = j.attachment_id
       where j.message_id in (${messageIds.join(",")}) and coalesce(a.hide_attachment, 0) = 0 order by a.ROWID`,
    )
    .all();
  for (const r of rows) {
    const list = out.get(r.message_id) ?? [];
    const file = r.filename ? r.filename.replace(/^~/, os.homedir()) : null;
    list.push({
      id: r.ROWID,
      guid: r.guid,
      path: file && fs.existsSync(file) ? file : null,
      name: r.transfer_name || (file ? path.basename(file) : `attachment-${r.ROWID}`),
      mime: r.mime_type,
      bytes: r.total_bytes ?? 0,
      isSticker: r.is_sticker === 1,
    });
    out.set(r.message_id, list);
  }
  return out;
}

/** Tapbacks on a set of messages, keyed by the target message guid. Removals cancel adds. */
function tapbacksFor(guids: string[]): Map<string, Tapback[]> {
  const out = new Map<string, Tapback[]>();
  if (guids.length === 0) return out;
  const placeholders = guids.map(() => "?").join(",");
  const rows = db()
    .query<TapbackRow, string[]>(
      `select m.associated_message_guid, m.associated_message_type, m.is_from_me, h.id as sender, m.date, m.text, m.attributedBody
       from message m left join handle h on h.ROWID = m.handle_id
       where m.associated_message_type between 2000 and 3006
         and (m.associated_message_guid in (${placeholders}) or m.associated_message_guid in (${guids.map(() => "'p:0/' || ?").join(",")}) or m.associated_message_guid in (${guids.map(() => "'bp:' || ?").join(",")}))
       order by m.date`,
    )
    .all(...guids, ...guids, ...guids);
  for (const r of rows) {
    const t = tapbackOf(r);
    if (!t) continue;
    const list = out.get(t.targetGuid) ?? [];
    const who = r.is_from_me ? "me" : r.sender;
    const idx = list.findIndex((x) => x.kind === t.kind && (x.fromMe ? "me" : x.from) === who);
    if (idx >= 0) list.splice(idx, 1);
    if (t.added) list.push({ kind: t.kind, emoji: t.emoji, fromMe: t.fromMe, from: t.from, at: t.at });
    out.set(t.targetGuid, list);
  }
  return out;
}

type TapbackRow = { associated_message_guid: string | null; associated_message_type: number; is_from_me: number; sender: string | null; date: number; text: string | null; attributedBody: Uint8Array | null };

/** One tapback row read: what it was on, which kind, and whether it adds or removes. Null for anything else. */
function tapbackOf(r: TapbackRow): (Tapback & { targetGuid: string; added: boolean }) | null {
  const target = targetGuid(r.associated_message_guid);
  const type = r.associated_message_type;
  const spec = TAPBACKS[type >= 3000 ? type - 1000 : type];
  if (!target || !spec) return null;
  const emoji = spec.kind === "emoji" ? (messageText(r) ?? "").replace(/^(Reacted|Reagiu|Réagi)[^"]*"|"[^"]*$/g, "").trim() || "❔" : spec.emoji;
  return { targetGuid: target, kind: spec.kind, emoji, added: type < 3000, fromMe: r.is_from_me === 1, from: r.is_from_me ? null : r.sender, at: appleToMs(r.date) };
}

/** A tapback added or removed, as its own event: what `watch --reactions` streams. */
export interface ReactionEvent extends Tapback {
  /** The tapback's own row id; it shares the sequence with messages. */
  id: number;
  chatId: number;
  /** The guid of the message reacted to. */
  targetGuid: string;
  added: boolean;
}

/** Tapback rows after a watermark, oldest first. */
export function reactionsAfter(afterId: number, opts: { chatId?: number; limit?: number } = {}): ReactionEvent[] {
  const rows = db()
    .query<TapbackRow & { ROWID: number; chat_id: number }, []>(
      `select m.ROWID, j.chat_id, m.associated_message_guid, m.associated_message_type, m.is_from_me, h.id as sender, m.date, m.text, m.attributedBody
       from message m join chat_message_join j on j.message_id = m.ROWID left join handle h on h.ROWID = m.handle_id
       where m.ROWID > ${int(afterId, "afterId")} and m.associated_message_type between 2000 and 3006${opts.chatId !== undefined ? ` and j.chat_id = ${int(opts.chatId, "chatId")}` : ""}
       order by m.ROWID asc limit ${Math.max(1, int(opts.limit ?? 200, "limit"))}`,
    )
    .all();
  const out: ReactionEvent[] = [];
  for (const r of rows) {
    const t = tapbackOf(r);
    if (t) out.push({ ...t, id: r.ROWID, chatId: r.chat_id });
  }
  return out;
}

function toMessages(rows: MessageRow[], names: (a: string | null) => string): Message[] {
  const attachments = attachmentsFor(rows.filter((r) => r.cache_has_attachments).map((r) => r.ROWID));
  const tapbacks = tapbacksFor(rows.map((r) => r.guid));
  return rows.map((r) => ({
    id: r.ROWID,
    guid: r.guid,
    chatId: r.chat_id,
    fromMe: r.is_from_me === 1,
    from: r.is_from_me ? null : r.sender,
    text: r.item_type === 0 ? messageText(r) : null,
    at: appleToMs(r.date) ?? 0,
    service: r.service,
    isRead: r.is_read === 1,
    readAt: appleToMs(r.date_read),
    deliveredAt: appleToMs(r.date_delivered),
    editedAt: appleToMs(r.date_edited),
    retractedAt: appleToMs(r.date_retracted),
    replyToGuid: r.thread_originator_guid ?? r.reply_to_guid,
    attachments: attachments.get(r.ROWID) ?? [],
    tapbacks: tapbacks.get(r.guid) ?? [],
    event: eventText(r, names),
    isAudio: r.is_audio_message === 1,
    error: r.error,
  }));
}

export interface ListMessagesOptions {
  chatId?: number;
  limit?: number;
  sinceMs?: number | null;
  /** Only messages sent before this time. */
  beforeMs?: number | null;
  /** Rows after this message ROWID, oldest first: the shape a poller wants. */
  afterId?: number;
  /** Substring of the text (case insensitive). Decoded bodies are searched too, so this scans. */
  query?: string;
  from?: string;
  unreadOnly?: boolean;
  fromMe?: boolean;
  withAttachments?: boolean;
}

/**
 * Messages, newest first unless `afterId` is set. Tapbacks are folded into
 * the message they answer rather than listed as messages of their own.
 */
export function listMessages(opts: ListMessagesOptions, names: (a: string | null) => string = (a) => a ?? "?"): Message[] {
  const where = ["m.associated_message_type not between 2000 and 3006"];
  const params: (string | number)[] = [];
  if (opts.chatId !== undefined) where.push(`j.chat_id = ${int(opts.chatId, "chatId")}`);
  if (opts.sinceMs) where.push(`m.date >= ${msToApple(int(opts.sinceMs, "sinceMs"))}`);
  if (opts.beforeMs) where.push(`m.date < ${msToApple(int(opts.beforeMs, "beforeMs"))}`);
  if (opts.afterId !== undefined) where.push(`m.ROWID > ${int(opts.afterId, "afterId")}`);
  if (opts.unreadOnly) where.push("m.is_from_me = 0 and m.is_read = 0 and m.item_type = 0");
  if (opts.fromMe !== undefined) where.push(`m.is_from_me = ${opts.fromMe ? 1 : 0}`);
  if (opts.withAttachments) where.push("m.cache_has_attachments = 1");
  if (opts.from) {
    where.push("h.id = ?");
    params.push(opts.from);
  }
  const limit = Math.max(1, int(opts.limit ?? 30, "limit"));
  const order = opts.afterId !== undefined ? "m.ROWID asc" : "m.date desc";
  if (!opts.query) {
    const rows = db().query<MessageRow, (string | number)[]>(`${MESSAGE_SELECT} where ${where.join(" and ")} order by ${order} limit ${limit}`).all(...params);
    return toMessages(rows, names);
  }
  // Text search: `text` is indexed by nothing and most bodies are archived,
  // so walk newest first in pages and decode until the page is full.
  const needle = opts.query.toLowerCase();
  const out: MessageRow[] = [];
  const page = 2000;
  let offset = 0;
  while (out.length < limit) {
    const rows = db()
      .query<MessageRow, (string | number)[]>(`${MESSAGE_SELECT} where ${where.join(" and ")} order by ${order} limit ${page} offset ${offset}`)
      .all(...params);
    if (rows.length === 0) break;
    for (const r of rows) {
      const text = messageText(r);
      if (text && text.toLowerCase().includes(needle)) out.push(r);
      if (out.length >= limit) break;
    }
    offset += page;
  }
  return toMessages(out, names);
}

export function getMessage(id: number, names?: (a: string | null) => string): Message | null {
  const row = db().query<MessageRow, [number]>(`${MESSAGE_SELECT} where m.ROWID = ?`).get(id);
  return row ? toMessages([row], names ?? ((a) => a ?? "?"))[0]! : null;
}

export function messageByGuid(guid: string, names?: (a: string | null) => string): Message | null {
  const row = db().query<MessageRow, [string]>(`${MESSAGE_SELECT} where m.guid = ?`).get(guid);
  return row ? toMessages([row], names ?? ((a) => a ?? "?"))[0]! : null;
}

export function lastMessageId(): number {
  return db().query<{ id: number | null }, []>("select max(ROWID) as id from message").get()?.id ?? 0;
}

export function counts(): { chats: number; messages: number; handles: number; lastAt: number | null } {
  const c = db().query<{ n: number }, []>("select count(*) as n from chat").get()!.n;
  const m = db().query<{ n: number }, []>("select count(*) as n from message").get()!.n;
  const h = db().query<{ n: number }, []>("select count(*) as n from handle").get()!.n;
  const last = db().query<{ d: number | null }, []>("select max(date) as d from message").get()!.d;
  return { chats: c, messages: m, handles: h, lastAt: appleToMs(last) };
}
