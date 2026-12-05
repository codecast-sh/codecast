import type { Chat, Contact, MessagesBackend } from "./messages";
import { canonicalAddress } from "./messages";

// What a person means by "<who>": a chat id from `imsg ls`, an address, a
// contact's name, or a group's name. One resolver so every command reads
// the same argument the same way, and an ambiguous name is an error that
// lists the choices rather than a guess.
//
// `cli` is the command a person types ("imsg", "cast imsg"), named in the
// errors that send them to the list or to a send.

export interface Resolved {
  chat: Chat | null;
  /** Set when no chat exists yet: the address a first message would open. */
  address: string | null;
  contact: Contact | null;
}

export async function resolveTarget(b: MessagesBackend, who: string, cli = "imsg"): Promise<Resolved> {
  const text = who.trim();
  if (/^\d+$/.test(text)) {
    const chat = await b.getChat(Number(text));
    if (!chat) throw new Error(`No chat ${text}. Run "${cli} ls" for the list.`);
    return { chat, address: null, contact: null };
  }
  const address = canonicalAddress(text);
  if (address) {
    const chat = (await b.chatsWithAddress(address)).find((c) => !c.isGroup) ?? null;
    return { chat, address: chat ? null : address, contact: await b.contactFor(address) };
  }
  const contacts = await b.findContacts(text);
  if (contacts.length > 1 && !sameAddresses(contacts)) {
    throw new Error(`"${text}" matches several people: ${contacts.map((c) => `${c.name} (${c.addresses.join(", ")})`).join("; ")}. Use an address.`);
  }
  if (contacts.length >= 1) {
    const contact = contacts[0]!;
    // The direct chat with the most recent activity across any of their addresses.
    const all = await Promise.all(contact.addresses.map((a) => b.chatsWithAddress(a)));
    const chats = all.flat().filter((c) => !c.isGroup).sort((x, y) => (y.lastAt ?? 0) - (x.lastAt ?? 0));
    return { chat: chats[0] ?? null, address: chats[0] ? null : contact.addresses[0]!, contact };
  }
  const groups = await b.chatsNamed(text);
  if (groups.length > 1) {
    throw new Error(`"${text}" matches several groups: ${groups.map((g) => `${g.id} ${g.name}`).join("; ")}. Use the id.`);
  }
  if (groups.length === 1) return { chat: groups[0]!, address: null, contact: null };
  throw new Error(`Nobody called "${text}" in Contacts and no group by that name. Try a phone number, an email, or an id from "${cli} ls".`);
}

function sameAddresses(contacts: Contact[]): boolean {
  const first = new Set(contacts[0]!.addresses);
  return contacts.every((c) => c.addresses.every((a) => first.has(a)));
}

/** A chat that must already exist. */
export async function resolveChat(b: MessagesBackend, who: string, cli = "imsg"): Promise<Chat> {
  const r = await resolveTarget(b, who, cli);
  if (!r.chat) throw new Error(`No conversation with ${r.contact?.name ?? r.address} yet. "${cli} send" starts one.`);
  return r.chat;
}

/** The address behind "--from <who>": an address as typed, or a contact's first address. */
export async function senderAddress(b: MessagesBackend, who: string): Promise<string> {
  const address = canonicalAddress(who);
  if (address) return address;
  const [contact, ...rest] = await b.findContacts(who);
  if (!contact) throw new Error(`Nobody called "${who}" in Contacts`);
  if (rest.length > 0 && rest.some((c) => c.addresses.join() !== contact.addresses.join())) {
    throw new Error(`"${who}" matches several people: ${[contact, ...rest].map((c) => c.name).join(", ")}. Use an address.`);
  }
  return contact.addresses[0]!;
}
