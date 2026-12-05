import * as fs from "fs";
import * as archive from "./archive";
import { automation, MESSAGES_APP, type Readiness } from "../permissions/permissions";
import type { Attachment, Chat, ListChatsOptions, ListMessagesOptions, Message, ReactionEvent } from "./archive";
import { sendTapback, type Reaction } from "./react";
import { contactFor, contactsAvailable, findContacts, type Contact } from "./contacts";
import { sendMessage, targetFor, type SendTarget } from "./send";

// Everything a client of the Messages archive can ask for, as one async
// surface. Two implementations exist: `localBackend` answers from this
// process (it needs Full Disk Access and Automation), and the service
// client answers over a socket from a process that has them. Commands are
// written against this interface and never know which one they got.

export interface Health {
  archive: { ok: true; chats: number; messages: number; lastAt: number | null; accounts: string[] } | { ok: false; reason: string };
  /** Whether this process may drive Messages.app, read from the OS. Never probed: a probe is a prompt. */
  automation: Readiness;
  /** The bundle id or path the OS knows this process by (IMSG_CLIENT, else the executable). */
  client: string;
  contacts: boolean;
  /** Who answered: this process, or a service on the socket. */
  via: "local" | "service";
  /** Set when the answers come through a scope: only what it shows is visible, and counts are withheld. Its rules are not told. */
  scope?: { name: string; windowMs: number | null; send: boolean };
}

export interface MessagesBackend {
  health(): Promise<Health>;
  listChats(opts?: ListChatsOptions): Promise<Chat[]>;
  getChat(id: number): Promise<Chat | null>;
  chatsWithAddress(address: string): Promise<Chat[]>;
  chatsNamed(text: string): Promise<Chat[]>;
  myAddresses(): Promise<string[]>;
  listMessages(opts: ListMessagesOptions): Promise<Message[]>;
  getMessage(id: number): Promise<Message | null>;
  messageByGuid(guid: string): Promise<Message | null>;
  lastMessageId(): Promise<number>;
  contactFor(address: string): Promise<Contact | null>;
  findContacts(text: string): Promise<Contact[]>;
  /** Copy an attachment's file to `dest`: the archive's files need the same permission the archive does. */
  copyAttachment(attachment: Pick<Attachment, "path">, dest: string): Promise<void>;
  send(target: SendTarget, body: { text?: string | null; file?: string | null }): Promise<void>;
  /** Tapback rows after a watermark, oldest first. */
  reactionsAfter(afterId: number, opts?: { chatId?: number; limit?: number }): Promise<ReactionEvent[]>;
  /** Press a standard tapback on the last message of a chat. */
  react(chatId: number, reaction: Reaction): Promise<void>;
  /** Where a send to `chat` or `address` goes; decided where the archive is readable. */
  target(chat: Chat | null, address: string | null, opts?: { sms?: boolean }): Promise<SendTarget>;
}

export function localBackend(): MessagesBackend {
  const names = (a: string | null) => contactFor(a)?.name ?? a ?? "?";
  return {
    async health() {
      const read = archive.canRead();
      const client = process.env.IMSG_CLIENT || process.execPath;
      return {
        archive: read.ok ? { ok: true, ...(({ chats, messages, lastAt }) => ({ chats, messages, lastAt }))(archive.counts()), accounts: archive.myAddresses() } : { ok: false, reason: read.reason },
        automation: automation(client, MESSAGES_APP),
        client,
        contacts: contactsAvailable(),
        via: "local",
      };
    },
    async listChats(opts) {
      return archive.listChats(opts);
    },
    async getChat(id) {
      return archive.getChat(id);
    },
    async chatsWithAddress(address) {
      return archive.chatsWithAddress(address);
    },
    async chatsNamed(text) {
      return archive.chatsNamed(text);
    },
    async myAddresses() {
      return archive.myAddresses();
    },
    async listMessages(opts) {
      return archive.listMessages(opts, names);
    },
    async getMessage(id) {
      return archive.getMessage(id, names);
    },
    async messageByGuid(guid) {
      return archive.messageByGuid(guid, names);
    },
    async lastMessageId() {
      return archive.lastMessageId();
    },
    async contactFor(address) {
      return contactFor(address);
    },
    async findContacts(text) {
      return findContacts(text);
    },
    async copyAttachment(attachment, dest) {
      if (!attachment.path) throw new Error("That file was never downloaded to this Mac; open the conversation in Messages to fetch it");
      fs.copyFileSync(attachment.path, dest);
    },
    async send(target, body) {
      await sendMessage(target, body);
    },
    async reactionsAfter(afterId, opts) {
      return archive.reactionsAfter(afterId, opts);
    },
    async react(chatId, reaction) {
      const chat = archive.getChat(chatId);
      if (!chat) throw new Error(`No chat ${chatId}`);
      await sendTapback(chat, reaction);
    },
    async target(chat, address, opts) {
      return targetFor(chat, address, opts);
    },
  };
}

/** The method names, for the wire: every key of the interface that is a call. */
export const BACKEND_METHODS = [
  "health",
  "listChats",
  "getChat",
  "chatsWithAddress",
  "chatsNamed",
  "myAddresses",
  "listMessages",
  "getMessage",
  "messageByGuid",
  "lastMessageId",
  "contactFor",
  "findContacts",
  "copyAttachment",
  "send",
  "reactionsAfter",
  "react",
  "target",
] as const satisfies ReadonlyArray<keyof MessagesBackend>;
