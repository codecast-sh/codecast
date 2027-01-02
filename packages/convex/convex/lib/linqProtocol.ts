// The pure half of codecast's Linq line: webhook signatures, event shapes,
// compliance words, pairing codes, the link rule for a chat's first message,
// and the words codecast texts. A leaf (no Convex functions), so the webhook,
// the adapter, the rail and the tests all read one copy.
//
// Ported as logic from Union (outreach/backend middleware/webhookAuth.ts,
// lib/messaging/linqEventHandler.ts) and Averil (gateway/adapters/linq.ts,
// gateway/strangers.ts, gateway/pairing.ts).
import { hmacSha256Hex, timingSafeEqualHex } from "./hmac";
import { sha256Hex } from "./awsSigV4";
import { memberHandle } from "@codecast/shared/chat";
import { answerableByNumber } from "@codecast/shared/contracts/decisionPush";

export { answerableByNumber };

// ── Webhook signatures ──────────────────────────────────────────────────────

/** Linq signs `${timestamp}.${rawBody}`; anything older (or newer) than this is a replay. */
export const LINQ_MAX_SKEW_SECONDS = 300;

export type SignatureCheck = { ok: true } | { ok: false; status: 401 | 503; error: string };

/**
 * Whether a webhook delivery is Linq's. Fails closed: no secret configured is a
 * 503 (the route is not set up), a missing header, a stale timestamp or a
 * signature mismatch is a 401. The signature is lowercase hex HMAC-SHA256.
 */
export async function verifyLinqSignature(opts: {
  secret: string | undefined;
  signature: string | null;
  timestamp: string | null;
  rawBody: string;
  nowMs?: number;
}): Promise<SignatureCheck> {
  if (!opts.secret) return { ok: false, status: 503, error: "Linq webhook secret not configured" };
  if (!opts.signature || !opts.timestamp) return { ok: false, status: 401, error: "Missing webhook signature" };
  const ts = Number(opts.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, status: 401, error: "Bad webhook timestamp" };
  const age = Math.abs((opts.nowMs ?? Date.now()) / 1000 - ts);
  if (age > LINQ_MAX_SKEW_SECONDS) return { ok: false, status: 401, error: "Timestamp too old" };
  const expected = await hmacSha256Hex(opts.secret, `${opts.timestamp}.${opts.rawBody}`);
  if (!timingSafeEqualHex(opts.signature.trim().toLowerCase(), expected)) return { ok: false, status: 401, error: "Invalid webhook signature" };
  return { ok: true };
}

// ── Events ──────────────────────────────────────────────────────────────────

/** The event's name: the body's `event_type`, else the `x-webhook-event` header. */
export function linqEventName(body: any, header: string | null): string | null {
  const fromBody = typeof body?.event_type === "string" ? body.event_type : null;
  return fromBody || header || null;
}

export type LinqInbound = {
  kind: "received";
  id: string;
  chatId?: string;
  handle?: string;
  fromMe: boolean;
  isGroup: boolean;
  lineHandle?: string;
  text: string;
  replyTo?: string;
};

export type LinqEvent =
  | LinqInbound
  | { kind: "status"; status: "delivered" | "read"; id: string }
  | { kind: "failed"; id: string; reason?: string; code?: number }
  | { kind: "line_status"; phone?: string; state?: string }
  | { kind: "other"; name: string };

/** The text parts of a message, joined. Media parts carry no words. */
export function textOf(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p: any) => p && p.type === "text" && typeof p.value === "string")
    .map((p: any) => p.value)
    .join("\n")
    .trim();
}

/** A legacy `new_reputation` read as the state it was derived from. */
function stateFromReputation(rep: unknown): string | undefined {
  if (rep === "CRITICAL") return "DELIVERY_LIMITED";
  if (rep === "AT_RISK") return "NEEDS_ATTENTION";
  if (rep === "HEALTHY") return "HEALTHY";
  return undefined;
}

/**
 * One delivery's `data`, by event name. message.failed is flat
 * ({ message_id, code, reason }) where the other message events carry the id
 * at `data.id`. phone_number.status_updated reads `reputation.state` first,
 * then `new_state`, then the legacy `new_reputation`.
 */
export function parseLinqEvent(name: string, data: any): LinqEvent {
  data = data ?? {};
  if (name === "message.received") {
    const id = data.id ?? data.message_id;
    return {
      kind: "received",
      id: String(id ?? ""),
      chatId: data.chat?.id ?? data.chat_id ?? undefined,
      handle: data.sender_handle?.handle ?? data.from_handle?.handle ?? undefined,
      fromMe: data.direction === "outbound" || data.sender_handle?.is_me === true || data.is_from_me === true,
      isGroup: data.chat?.is_group === true,
      lineHandle: data.chat?.owner_handle?.handle ?? undefined,
      text: textOf(data.parts),
      replyTo: data.reply_to?.message_id ?? undefined,
    };
  }
  if (name === "message.delivered" || name === "message.read") {
    return { kind: "status", status: name === "message.read" ? "read" : "delivered", id: String(data.id ?? data.message_id ?? "") };
  }
  if (name === "message.failed") {
    return { kind: "failed", id: String(data.message_id ?? data.id ?? ""), reason: data.reason, code: data.code };
  }
  if (name === "phone_number.status_updated") {
    const phone = typeof data.phone_number === "string" ? data.phone_number : data.phone_number?.handle;
    const state = data.reputation?.state ?? data.new_state ?? stateFromReputation(data.new_reputation);
    return { kind: "line_status", phone, state };
  }
  return { kind: "other", name };
}

// ── Handles ─────────────────────────────────────────────────────────────────

export { normalizeHandle } from "./phoneHandle";

// ── Compliance ──────────────────────────────────────────────────────────────

const STOP_WORDS = new Set(["STOP", "UNSUBSCRIBE", "OPTOUT", "CANCEL", "END", "QUIT", "STOPALL"]);

/** STOP and its synonyms, START, HELP, as the whole message; null for anything else. */
export function complianceWord(text: string): "stop" | "start" | "help" | null {
  const w = text.trim().replace(/[.!]+$/, "").toUpperCase();
  if (STOP_WORDS.has(w)) return "stop";
  if (w === "START" || w === "UNSTOP") return "start";
  if (w === "HELP" || w === "INFO") return "help";
  return null;
}

export const STOP_REPLY = "You won't get texts from codecast any more. Text START to turn them back on.";
export const START_REPLY = "Texts from codecast are back on. Text STOP to turn them off.";
export const HELP_REPLY = "This is codecast. Agents text you here when they need you, and a reply goes back to the agent that texted. Anything else reaches your personal agent. Text STOP to turn texts off.";

// ── Pairing ─────────────────────────────────────────────────────────────────

export const PAIR_CODE_TTL_MS = 15 * 60_000;

export function newPairCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, "0");
}

/** The stored form of a code: bound to the number it was issued for. */
export function hashPairCode(handle: string, code: string): Promise<string> {
  return sha256Hex(`linq-pair:${handle}:${code}`);
}

/** The code in a text, when the whole text is six digits (spaces and dashes allowed). */
export function pairCodeIn(text: string): string | null {
  const clean = text.trim().replace(/[\s-]/g, "");
  return /^\d{6}$/.test(clean) ? clean : null;
}

// The prefix distinguishes tokens from ordinary words in texts to agents.
// Twelve independent symbols from 30 choices give over 58 random bits.
const TOKEN_ALPHABET = "23456789ABCDEFGHJKMNPQRTUVWXYZ";

export function newPairToken(): string {
  let token = "CC7";
  while (token.length < 15) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte >= 240) continue; // Eight equally likely values per symbol.
      token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
      if (token.length === 15) break;
    }
  }
  return token.replace(/^CC7(.{4})(.{4})(.{4})$/, "CC7-$1-$2-$3");
}

/** Allow whitespace between any characters, including within the prefix. */
export function pairTokenIn(text: string): string | null {
  const match = /\bC\s*C\s*7(?:[\s‐‑–-]*[A-Z0-9]){12}\b/i.exec(text);
  return match ? match[0].toUpperCase().replace(/[^A-Z0-9]/g, "") : null;
}

export function hashPairToken(token: string): Promise<string> {
  return sha256Hex(`linq-token:${token.replaceAll("-", "")}`);
}

export function pairedReply(user: { _id?: string; name?: string; email?: string; github_username?: string }): string {
  const email = user.email?.trim();
  const masked = email?.match(/^([^@])[^@]*(@[^@]+)$/);
  const name = user.name?.replace(/\S+@\S+/g, "").trim();
  const address = masked && `${masked[1]}***${masked[2]}`;
  // Never derive a fallback handle from the unmasked email local part.
  const handle = memberHandle({ _id: user._id, github_username: user.github_username, hide_email: true });
  const account = name && address ? `${name} (${address})` : name || address || (handle ? `@${handle}` : "a codecast account");
  return `This phone is paired with ${account} on codecast. A reply goes back to the agent that asked. Anything else reaches your personal agent. Text UNPAIR to disconnect this phone or STOP to turn off texts.`;
}

export const PAIR_CONFLICT_REPLY = "This phone is paired with another codecast account. Text UNPAIR to free it, then send the pairing text again.";
export const PAIR_CODE_BAD_REPLY = "That pairing code is invalid or expired. Open Settings > Text messages in codecast for a new one.";

export function appOrigin(): string {
  return (process.env.SITE_URL || "https://codecast.sh").replace(/\/+$/, "");
}

/** The one reply a number with no pairing gets. */
export function strangerReply(): string {
  return `Hi, this is codecast. This number only talks to people who paired their phone. Sign in to pair yours at ${appOrigin()}/settings/phone`;
}

// ── Decisions by text ───────────────────────────────────────────────────────

/** A bare option number ("2", "2.", "#2"); null for anything else. */
export function optionNumberIn(text: string): number | null {
  const m = /^\s*#?(\d{1,2})[.)]?\s*$/.exec(text);
  return m ? Number(m[1]) : null;
}

type DecisionLike = { question: string; short_id?: string; kind?: string; category?: string; options: Array<{ label: string }> };

/** A decision card as a text: who asks, the question, numbered options. */
export function decisionText(d: DecisionLike, sessionLabel: string): string {
  const head = `${sessionLabel} asks${d.short_id ? ` (${d.short_id})` : ""}:\n${d.question.trim()}`;
  if (!answerableByNumber(d)) return `${head}\n\nOpen codecast to answer.`;
  const opts = d.options.map((o, i) => `${i + 1}. ${o.label}`).join("\n");
  return `${head}\n\n${opts}\n\nReply with a number to answer.`;
}

const ASK_FILLER = new Set("a an the this that it its them their your you we i me my our to of for in on at by from with as so and or not only just please may can could should shall would will do does is are be been if whether than instead yes no approve ok okay say pick recommend".split(" "));
/** Words in brackets, and "the release waits on it": said about the ask, never a request of their own. */
const ASK_ASIDES = /\([^)]*\)|[^,?.!;:\n]*\bwaits? on (it|this)\b/gi;

function askWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !ASK_FILLER.has(w)).map((w) => w.replace(/(?<=\p{L}{3})(ing|ed|es|s|e)$/u, ""));
}

/**
 * Whether a blocked session's ask only repeats what its card's text already
 * asks. Agents pin the card's question nearly word for word and add their own
 * pick or what waits on it. Every other sentence has to be in the card, give or
 * take one word, so a second request beside the question is never lost: when
 * unsure this says no, and the person hears twice.
 */
export function askRepeatsCard(ask: string, card: Pick<DecisionLike, "question" | "options">): boolean {
  const known = new Set(askWords([card.question, ...card.options.map((o) => o.label)].join(" ")));
  let repeats = false;
  for (const clause of ask.replace(ASK_ASIDES, " ").split(/[?.!;:](?:\s|$)|[·\n]/)) {
    const words = askWords(clause);
    const unknown = words.filter((w) => !known.has(w)).length;
    if (unknown <= 1 && words.length - unknown >= 2) repeats = true;
    else if (unknown) return false;
  }
  return repeats;
}

// ── Agents texting people ───────────────────────────────────────────────────

/** A reply with no thread names the latest agent text, when it came this recently and nothing was said since. */
export const REPLY_WINDOW_MS = 30 * 60_000;

function clipOneLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * An agent's text as the person reads it: whose agent, which session, then
 * the words. Codecast's one number carries every agent, so the first line is
 * how the person tells them apart.
 */
export function agentTextBody(opts: { body: string; senderName?: string; toSelf: boolean; session?: string }): string {
  const whose = opts.toSelf ? "Your agent" : `${opts.senderName?.trim() || "A teammate"}'s agent`;
  const head = opts.session ? `${whose} · ${clipOneLine(opts.session, 48)}` : whose;
  return `${head}\n\n${opts.body.trim()}`;
}

/** An agent text's own words, without the line that says whose agent sent it. */
export function agentTextWords(sent: string): string {
  const at = sent.indexOf("\n\n");
  return at === -1 ? sent : sent.slice(at + 2);
}

// ── Sending ─────────────────────────────────────────────────────────────────

export const LINQ_MAX_CHARS = 4000;

/** Cut to Linq's limit, on a word where one is near. */
export function clipForLinq(text: string): string {
  if (text.length <= LINQ_MAX_CHARS) return text;
  const cut = text.slice(0, LINQ_MAX_CHARS - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > LINQ_MAX_CHARS - 200 ? cut.slice(0, space) : cut}…`;
}

/**
 * Anything Linq's own link detector could read as a link: a bare host with a
 * common suffix trips it too. Eager on purpose; a miss costs the whole send.
 */
const LINK_PATTERN = /https?:\/\/|www\.|\b\S+\.(?:com|co|io|app|net|org|ai|dev|me|sh)\b/i;
const MAX_OPENER_CHARS = 200;
export const LINQ_OPENER = "Hi, it's codecast.";

export function containsLink(text: string): boolean {
  return LINK_PATTERN.test(text);
}

/** The 400 Linq answers a link in a chat's first message with (code 1005). */
export function isFirstMessageLinkError(status: number, body: string): boolean {
  return status === 400 && /"code"\s*:\s*1005|cannot contain a link/i.test(body);
}

/**
 * A chat's first message may not carry a link, so a first send that has one
 * is split: a short linkless line opens the chat and the rest follows. The
 * body's own first sentence opens when it is short and linkless. `force` is
 * for a send Linq refused although the pattern saw nothing: no sentence of it
 * can be trusted, so the fixed opener goes first.
 */
export function splitForNewChat(body: string, opts: { force?: boolean } = {}): { opener: string; rest: string } | null {
  if (opts.force) return { opener: LINQ_OPENER, rest: body };
  if (!containsLink(body)) return null;
  const match = /^[\s\S]*?[.!?](?=\s|$)/.exec(body);
  const sentence = match?.[0].trim() ?? "";
  if (match && sentence && !containsLink(sentence) && sentence.length <= MAX_OPENER_CHARS && match[0].length < body.trim().length) {
    return { opener: sentence, rest: body.slice(match[0].length).trim() };
  }
  return { opener: LINQ_OPENER, rest: body };
}

// ── Line health ─────────────────────────────────────────────────────────────

/** Minimum gap between sends while the line NEEDS_ATTENTION. */
export const SLOW_SEND_GAP_MS = 60_000;
/** Linq's guidance for one line's day. */
export const DAILY_SEND_CAP = 7_000;

export type LinePace = { send: true } | { send: false; hold: true } | { send: false; retryInMs: number };

/** Whether the line may send now: DELIVERY_LIMITED pauses, NEEDS_ATTENTION slows, the daily cap waits for tomorrow. */
export function linePace(line: { reputation_state: string; last_sent_at?: number; sent_day?: string; sent_today?: number }, now: number): LinePace {
  if (line.reputation_state === "DELIVERY_LIMITED") return { send: false, hold: true };
  const today = new Date(now).toISOString().slice(0, 10);
  if (line.sent_day === today && (line.sent_today ?? 0) >= DAILY_SEND_CAP) {
    const tomorrow = Date.parse(`${today}T00:00:00Z`) + 86_400_000;
    return { send: false, retryInMs: tomorrow - now + 60_000 };
  }
  if (line.reputation_state === "NEEDS_ATTENTION" && line.last_sent_at && now - line.last_sent_at < SLOW_SEND_GAP_MS) {
    return { send: false, retryInMs: SLOW_SEND_GAP_MS - (now - line.last_sent_at) };
  }
  return { send: true };
}
