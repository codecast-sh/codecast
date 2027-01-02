import type { Doc, Id } from "./_generated/dataModel";
import { COMPOSER_KEEPS, cleanFrameLabel, decisionAnswerLabel, formatDecisionAnswer, formatUserMessage, neutralizeFrameTags, parseDecisionAnswer, restoreFrameTags } from "@codecast/shared/contracts";
import { formatJointMessage, parseJointMessage } from "@codecast/shared/contracts/jointMessage";
import { unconfirmedNote } from "@codecast/shared/contracts/decisionForm";
import { PLAN_ANSWER_ONLY_FROM_PLAN } from "@codecast/shared/contracts/planReview";
import type { AccessLevel } from "./privacy";
import { NEUTRAL_TEAMMATE, personNamer, publicPersonName, type Namer } from "./lib/personNaming";

/**
 * A direct send may carry a joint turn ("send together"): the sender's words
 * and the live drafts of others in the session's composer, each part named.
 * The wrapper is the attribution, so it goes out as written only when every
 * part someone else is named on matches that person's draft in the shared
 * composer right now; otherwise the whole body is the sender's, wrapped in
 * their name like any direct send. Returns the body to send (the sender's own
 * parts signed with the name the server calls them), or null when it is not one.
 */
export async function jointTurnBody(ctx: { db: any }, conversationId: Id<"conversations">, sender: Named, body: string): Promise<string | null> {
  const parts = parseJointMessage(body);
  if (!parts) return null;
  const fresh = await freshComposerDrafts(ctx, conversationId);
  const own = ownSignatures(sender);
  if (!parts.every((part) => partVouched(fresh, own, part))) return null;
  return resignedBody(parts, body, own, publicPersonName(sender) ?? NEUTRAL_TEAMMATE);
}

/** What a composer signs a person's own part with. A tab that is already open signs a person with no name by the part
 *  before the @ of their address, so that word is accepted for matching and never written down. */
function ownSignatures(user: Named): Set<string> {
  const out = new Set<string>();
  if (!user) return out;
  for (const s of [publicPersonName(user), user.name?.trim(), user.github_username, user.email?.split("@")[0]]) if (s) out.add(s);
  return out;
}

/** The parts with the sender's own signed by `label`; the body untouched when nothing differs. */
function resignedBody(parts: Array<{ from: string; body: string }>, body: string, own: Set<string>, label: string): string {
  if (!parts.some((p) => own.has(p.from) && p.from !== label)) return body;
  return formatJointMessage(parts.map((p) => (own.has(p.from) ? { ...p, from: label } : p)));
}

async function freshComposerDrafts(ctx: { db: any }, conversationId: Id<"conversations">): Promise<any[]> {
  const drafts = await ctx.db
    .query("doc_presence")
    .withIndex("by_doc", (q: any) => q.eq("doc_id", `compose:${conversationId}`))
    .collect();
  const live = drafts.filter((p: any) => p.updated_at > Date.now() - 30_000);
  return Promise.all(live.map(async (p: any) => ({ ...p, public_name: publicPersonLabel(await ctx.db.get(p.user_id)) })));
}

// A part names its author the way the composer showed them. A share-link
// guest's presence row reads as their public label (docSync.listPresence), so
// that label (public_name) vouches as well as the name stored on the row; the
// draft text must match either way.
const partVouched = (fresh: any[], own: Set<string>, part: { from: string; body: string }): boolean =>
  own.has(part.from)
    || fresh.some((p: any) => (p.user_name === part.from || p.public_name === part.from) && (p.draft_text ?? "").trim() === part.body);

const USER_PART_RE = /<user-message\s+from="([^"]*)"[^>]*>([\s\S]*?)<\/user-message>/g;

/** One line for the session a decision's answer reaches: pages that were open until this decision took them up
 *  (lib/cardPageClose.ts) and are closed still, or null. */
export async function closedPagesNote(ctx: { db: any }, row: Pick<Doc<"session_decisions">, "closed_pages">): Promise<string | null> {
  let closed = 0;
  for (const { slug } of row.closed_pages ?? []) {
    const page = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    if (page?.card_gate) closed++;
  }
  if (!closed) return null;
  return closed === 1
    ? "This decision's page was open to anyone with its link before and is closed now; if it is meant for someone outside, open it now (Open up, in the page's own settings)."
    : `${closed} of this decision's pages were open to anyone with their link before and are closed now; if one is meant for someone outside, open it now (Open up, in the page's own settings).`;
}

/** What goes under a decision's answer, whichever path sends it: the fields to confirm and the pages closed. `row` holds the answer. */
export async function answerNotes(ctx: { db: any }, row: Parameters<typeof unconfirmedNote>[0] & Pick<Doc<"session_decisions">, "closed_pages">): Promise<string[]> {
  return [unconfirmedNote(row), await closedPagesNote(ctx, row)].filter((note): note is string => !!note);
}

/** An app's send of a decision's answer (formatDecisionAnswer) with the notes under it; any other message as it came.
 *  Here, on the shared rules alone, because every entry that shows a message loads this file (entryClosure.test.ts). */
async function withAnswerNotes(ctx: { db: any }, conversationId: Id<"conversations">, content: string): Promise<string> {
  const said = parseDecisionAnswer(content);
  const id = said?.id ? ctx.db.normalizeId("session_decisions", said.id) : null;
  const row: Doc<"session_decisions"> | null = id ? await ctx.db.get(id) : null;
  // A plan review's card is answered by answerPlanReview alone, which names the round and brings the notes. A message that
  // answers it (an older app's, or any send) would tell the agent "approved" with neither, and from a person nobody asked.
  if (row?.plan_review && String(row.conversation_id) === String(conversationId)) throw new Error(PLAN_ANSWER_ONLY_FROM_PLAN);
  if (!row || String(row.conversation_id) !== String(conversationId)) return content;
  const current = said!.answer === decisionAnswerLabel(row, row)?.trim();
  return [content, ...(await answerNotes(ctx, current ? row : { ...row, answer_unconfirmed: undefined }))].join("\n\n");
}

/**
 * What a person's composer send may carry into the session's queue. The
 * composer is the one rail where the text arrives with no wrapper of ours, so
 * it must not bring a frame of its own: a <session-message> or reminder in it
 * would read to the agent as another sender. A <user-message> part stays only
 * when it is a joint turn or a taken suggestion the server can vouch for (it
 * names the sender, or matches that person's live draft in this composer, as
 * jointTurnBody rules); every other frame tag is neutralized, which reads
 * the same in the transcript. An app sends a decision's answer here too, and a
 * form answer it could not vouch for first gains the fields to confirm.
 */
export async function composerSendContent(ctx: { db: any }, conversationId: Id<"conversations">, senderUserId: Id<"users">, content: string): Promise<string> {
  content = await withAnswerNotes(ctx, conversationId, content);
  const plain = (text: string) => neutralizeFrameTags(text, COMPOSER_KEEPS);
  if (plain(content) === content) return content;
  const sender: any = await ctx.db.get(senderUserId);
  const own = ownSignatures(sender);
  const label = sender ? publicPersonName(sender) ?? NEUTRAL_TEAMMATE : undefined;
  const fresh = await freshComposerDrafts(ctx, conversationId);
  let out = "";
  let at = 0;
  for (const m of content.matchAll(USER_PART_RE)) {
    const part = { from: restoreFrameTags(m[1].trim()), body: restoreFrameTags(m[2].trim()) };
    const from = label && own.has(part.from) ? label : part.from;
    out += plain(content.slice(at, m.index)) + (partVouched(fresh, own, part) ? formatUserMessage(from, part.body) : plain(m[0]));
    at = m.index! + m[0].length;
  }
  return out + plain(content.slice(at));
}

/** Whether `content` is the answer this session's own decision already holds: the server vouches for it, whoever pressed. */
export async function isSettledAnswer(ctx: { db: any }, conversationId: Id<"conversations">, content: string): Promise<boolean> {
  const said = parseDecisionAnswer(content);
  const id = said?.id ? ctx.db.normalizeId("session_decisions", said.id) : null;
  const row: Doc<"session_decisions"> | null = id ? await ctx.db.get(id) : null;
  const answer = row?.status === "answered" && String(row.conversation_id) === String(conversationId) ? decisionAnswerLabel(row, row) : undefined;
  // Letter for letter what the app writes for it, so nothing rides along.
  return !!answer && content.trim() === formatDecisionAnswer({ id: said!.id, question: row!.question, answer }).trim();
}

type Named = { name?: string | null; email?: string | null; github_username?: string | null } | null | undefined;

export { publicPersonName };

// A name written down as free text (a log entry's author, a transcript wrapper's
// sender) was the writer's team name at the time, which falls back to the full
// address. A stranger reads it with the address taken out.
const ADDRESS = /[^\s@]+@[^\s@]+/;

/** A stored author string as a stranger may read it: an address becomes the neutral label. */
export function publicStoredAuthor(author: string | undefined | null): string | undefined {
  if (author === undefined || author === null) return undefined;
  return ADDRESS.test(author) ? NEUTRAL_PERSON : author;
}

/** The neutral word a public view uses for a person who has shown no name. */
export const NEUTRAL_PERSON = "A teammate";

/** The system's own name on a <session-message> it sends (a role's line, a reminder): not a person, so a
 *  share-link viewer reads it as written. */
export const SYSTEM_SENDER = "codecast";

/** publicPersonName, with the neutral word when there is none. */
export function publicPersonLabel(user: Named): string {
  return publicPersonName(user) ?? NEUTRAL_PERSON;
}

/** A person's name as a reader of this access level sees it. Owner and team access are on the
 *  conversation, not on the person: the namer proves whether this reader shares a team with them. */
export async function personNameForAccess(user: Named, access: AccessLevel | undefined, namer: Namer): Promise<string> {
  if (access !== "owner" && access !== "team") return publicPersonLabel(user);
  const shown = user?.name?.trim() || user?.github_username;
  if (shown) return shown;
  // As before for a teammate with no name: the part before the @ of an address this reader may read, else the neutral word.
  const address = await namer.address(user);
  return address ? address.split("@")[0] : namer.name(user);
}

// Who sent each message waiting in a session's queue, named for the reader's
// access level: the team reads the name they know, a share-link viewer reads a
// name the person chose to show and never any part of the address.
export async function pendingAuthors(
  ctx: { db: { get: (id: Id<"users">) => Promise<any> } },
  rows: Array<{ from_user_id: Id<"users"> }>,
  level: AccessLevel | undefined,
  viewerId?: unknown,
): Promise<Map<string, { name: string; image?: string }>> {
  const authors = new Map<string, { name: string; image?: string }>();
  const namer = personNamer(ctx, viewerId);
  for (const m of rows) {
    const key = m.from_user_id.toString();
    if (authors.has(key)) continue;
    const u = await ctx.db.get(m.from_user_id);
    const name = await personNameForAccess(u, level, namer);
    authors.set(key, { name, image: u?.image || u?.github_avatar_url || undefined });
  }
  return authors;
}

// The names a transcript's wrappers carry, rewritten for a reader outside the
// team. A cross-user send is stored as <user-message from="NAME"> (or
// <session-message ... name="NAME">) with whatever the team saw at the time:
// the person's name, else the part of their address before the @, and a joint
// turn or taken suggestion stores the composer's own label, which is the full
// address for a person with no name. The stored text never changes, so a
// share-link viewer's copy is rewritten at read time, from who the value
// names today.
const FRAME_OPEN_RE = /<(user-message|session-message)((?:\s+[a-z_-]+="[^"]*")*)>/g;
const FRAME_NAME_ATTR_RE = /(\s(?:from|name)=")([^"]*)"/g;
// What a system message carries as its sender (formatSessionMessage("unknown", ...)).
const SYSTEM_FROM_RE = /\sfrom="unknown"/;

/** The words an address can be stored as, mapped to the public label of the
 *  person it names: the whole address and the part before the @. Two people
 *  who share a local part make it ambiguous, and it reads as the neutral word. */
export type TranscriptNames = Map<string, string>;

export function transcriptNamesOf(users: Named[]): TranscriptNames {
  const names: TranscriptNames = new Map();
  // Addresses compare lowercased: an account stored as Al.B@e.com was sent as al.b@e.com too.
  const add = (key: string, label: string, ambiguousOk: boolean) => {
    const known = names.get(key.toLowerCase());
    names.set(key.toLowerCase(), known === undefined || known === label || !ambiguousOk ? label : NEUTRAL_PERSON);
  };
  for (const u of users) {
    const email = u?.email?.trim();
    if (!email) continue;
    const label = cleanFrameLabel(publicPersonLabel(u));
    add(email, label, false);
    const local = email.split("@")[0];
    if (local) add(local, label, true);
  }
  return names;
}

// A clipped preview can end inside an opening tag, which FRAME_OPEN_RE cannot
// match: its name would go out as stored.
const UNCLOSED_FRAME_TAIL_RE = /<(?:user|session)-message\b[^>]*$/;

/** The text without an opening frame tag the clip left unclosed at its end. */
export const dropUnclosedFrameTag = <T extends string | null | undefined>(text: T): T =>
  (typeof text === "string" ? text.replace(UNCLOSED_FRAME_TAIL_RE, "") : text) as T;

function nameValuesIn(text: string | null | undefined, into: Set<string>) {
  if (typeof text !== "string" || !text.includes("-message")) return;
  for (const frame of text.matchAll(FRAME_OPEN_RE)) {
    const system = frame[1] === "session-message" && SYSTEM_FROM_RE.test(frame[2]);
    for (const attr of frame[2].matchAll(FRAME_NAME_ATTR_RE)) {
      // A session message's `from` is a session id, not a person.
      if (attr[1].trim().startsWith("from") && frame[1] === "session-message") continue;
      // The system's own sender is not a name to look up (the strict reader would call it unknown).
      if (system && attr[2] === SYSTEM_SENDER) continue;
      if (attr[2]) into.add(attr[2]);
    }
  }
}

/** The text as a reader of this access level sees it: for a viewer outside the
 *  team, every sender name that is an address or the part before the @ of
 *  someone in `names` reads as that person's public label. Other names stay:
 *  an accepted guest suggestion carries the guest's own. The team and the
 *  owner read the text as written. */
export function publicTranscriptText<T extends string | null | undefined>(text: T, level: AccessLevel | undefined, names: TranscriptNames): T {
  if (level === "owner" || level === "team" || typeof text !== "string" || !text.includes("-message")) return text;
  // A name no account maps to stays as stored, unless it is an address (a former
  // member, a guest whose presence has ended): the neutral word, as publicStoredAuthor reads it.
  // A bare local part of someone no longer in `names` cannot be told from text alone.
  // The system's own sender, the word SYSTEM_SENDER, is no address, so it stays as written when no
  // account maps to it (a person whose address is codecast@... reads as their label). Whether a
  // name is the system's is decided when the names are collected (nameValuesIn): only a
  // session-message from "unknown" is, so a sender id with that name is looked up like any name.
  return text.replace(FRAME_OPEN_RE, (open: string, tag: string, attrs: string) => {
    return open.replace(attrs, () => attrs.replace(FRAME_NAME_ATTR_RE, (all: string, lead: string, value: string) => {
      if (tag === "session-message" && lead.trim().startsWith("from")) return all;
      const mapped = names.get(value.toLowerCase());
      return `${lead}${mapped ?? publicStoredAuthor(value)!}"`;
    }));
  }) as T;
}

export type TranscriptRewrite = <T extends string | null | undefined>(text: T) => T;

/** What a query needs to run publicTranscriptText over each text it returns:
 *  built once per query, from the people the texts could name (the session's
 *  owner and team, whoever sent into it, whoever has a draft in its composer).
 *  Reads nothing, and returns the text unchanged, for the team and the owner,
 *  and when no text carries a sender wrapper. `strict` is for a clip whose
 *  sender the caller cannot pin down: a name that is neither a known address
 *  nor a current public label reads as the neutral word. */
export async function publicTranscriptOf(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; user_id: Id<"users">; team_id?: Id<"teams"> | null },
  level: AccessLevel | undefined,
  texts: Iterable<string | null | undefined>,
  senderIds: Iterable<Id<"users"> | null | undefined> = [],
  strict = false,
): Promise<TranscriptRewrite> {
  const unchanged: TranscriptRewrite = (text) => text;
  if (level === "owner" || level === "team") return unchanged;
  const values = new Set<string>();
  for (const t of texts) nameValuesIn(t, values);
  if (values.size === 0) return unchanged;
  const ids = new Map<string, Id<"users">>();
  for (const id of [conversation.user_id, ...senderIds]) if (id) ids.set(String(id), id);
  if (conversation.team_id) {
    const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", conversation.team_id)).collect();
    for (const m of members) ids.set(String(m.user_id), m.user_id);
  }
  const drafts = await ctx.db.query("doc_presence").withIndex("by_doc", (q: any) => q.eq("doc_id", `compose:${conversation._id}`)).collect();
  for (const p of drafts) ids.set(String(p.user_id), p.user_id);
  const users = await Promise.all([...ids.values()].map((id) => ctx.db.get(id) as Promise<Named>));
  const names = transcriptNamesOf(users);
  if (strict) {
    // Whitespace collapsed on both sides: a stored "Gus  Lane " is still the label "Gus Lane".
    const squash = (s: string) => s.replace(/\s+/g, " ").trim();
    const shown = new Set(users.map((u) => squash(cleanFrameLabel(publicPersonLabel(u)))));
    for (const v of values) if (!names.has(v.toLowerCase()) && !shown.has(squash(v))) names.set(v.toLowerCase(), NEUTRAL_PERSON);
  }
  return (text) => publicTranscriptText(text, level, names);
}

type TranscriptMessage = { role?: string; from_user_id?: Id<"users">; content?: string | null };

/** The messages as a reader of this access level reads their text: for a
 *  share-link viewer, sender names in the wrappers are today's public labels.
 *  Run it before any preview is clipped from the text. */
export async function publicTranscriptMessages<T extends TranscriptMessage>(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; user_id: Id<"users">; team_id?: Id<"teams"> | null },
  access: AccessLevel | undefined,
  messages: T[],
): Promise<T[]> {
  const rewrite = await publicTranscriptOf(
    ctx, conversation, access,
    messages.map((m) => (m.role === "user" ? m.content : null)),
    messages.map((m) => m.from_user_id),
  );
  return messages.map((m) => {
    const content = m.role === "user" && typeof m.content === "string" ? rewrite(m.content) : m.content;
    return content === m.content ? m : { ...m, content };
  });
}

type Previewed = { _id: Id<"conversations">; user_id: Id<"users">; team_id?: Id<"teams"> | null; first_prompt?: string | null; last_message_preview?: string | null };

/** The conversation's stored first_prompt and last_message_preview as a reader
 *  of this access level reads them: for a share-link viewer, an unclosed
 *  opening tag the stored clip left is dropped and sender names are today's
 *  public labels. Only the fields the row has; nothing for the team and the owner. */
export async function publicPreviewFields(
  ctx: { db: any },
  conversation: Previewed,
  access: AccessLevel | undefined,
): Promise<{ first_prompt?: string; last_message_preview?: string }> {
  if (access === "owner" || access === "team") return {};
  const keys = (["first_prompt", "last_message_preview"] as const).filter((k) => typeof conversation[k] === "string");
  const texts = keys.map((k) => dropUnclosedFrameTag(conversation[k]));
  // A preview holds a wrapper, and the row it was clipped from is not always
  // the first or last user row (a tool result is a user row, a low-signal first
  // row is skipped), so those two rows are only a best effort at who to look
  // up, for a sender who then keeps the real name. Two reads, only then. Strict
  // is what makes it safe: a name nobody shown on the page owns reads as the
  // neutral word in the preview, never in the transcript.
  const senders: Id<"users">[] = [];
  if (texts.some((t) => typeof t === "string" && t.includes("-message"))) {
    for (const order of ["asc", "desc"] as const) {
      const row = await ctx.db.query("messages")
        .withIndex("by_conversation_role_timestamp", (q: any) => q.eq("conversation_id", conversation._id).eq("role", "user"))
        .order(order).first();
      if (row?.from_user_id) senders.push(row.from_user_id);
    }
  }
  const rewrite = await publicTranscriptOf(ctx, conversation, access, texts, senders, true);
  return Object.fromEntries(keys.map((k) => [k, rewrite(dropUnclosedFrameTag(conversation[k]!))]));
}
