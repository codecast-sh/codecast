// The words of the card a held Vault read puts in front of a person
// (docs/architecture/vault.md, Ask first): a title saying what the session
// wants the key for, and a body whose first line is the risk. Pure, so the
// server that files it, the CLI and the tests read one wording.
//
// The reason is text an agent wrote, and the agent may have been steered by
// someone else's message. It is always shown inside quotes the text itself
// cannot close, on one line, cut to a length, after the system's own lines.

import type { SecretKind, SecretReadPurpose } from "./secrets";

/** The most of a reason the title carries. */
export const REASON_TITLE_MAX = 160;
/** The most of a reason the body carries. */
export const REASON_BODY_MAX = 600;
const NAME_MAX = 80;

const cut = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "");
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:]+$/, "")}…`;
};

/**
 * Someone else's words on one line, with nothing left that could end the
 * quotes around them, start a block or format text. Characters are swapped,
 * not backslash-escaped, because the same words are drawn as markdown, as a
 * plain title and as a notification.
 */
export function plainClaim(text: string | undefined): string {
  return (text ?? "")
    .replace(/[\p{Cf}\p{Co}\p{Cn}]/gu, "") // invisible and direction-changing characters
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replace(/["“”„‟«»＂❝❞]/g, "'")
    .replace(/[`*~]/g, "")
    .replace(/[<[{]/g, "(")
    .replace(/[>\]}]/g, ")")
    .replace(/[|\\]/g, "/")
    .replace(/&(?=#?\w+;)/g, "+")
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=$|[^\p{L}\p{N}])/gu, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Someone else's words inside quotes they cannot close (plainClaim), cut to `max`. */
export const quotedClaim = (text: string, max = REASON_BODY_MAX) => `“${cut(plainClaim(text), max)}”`;

// Scripts written without spaces, and about how many characters one word takes in them.
const UNSPACED: [RegExp, number][] = [
  [/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/gu, 2],
  [/[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu, 4],
];

/** Roughly how many words a text has, in any script. */
function wordCount(text: string): number {
  let words = 0;
  for (const [script, size] of UNSPACED) {
    words += Math.floor((text.match(script)?.length ?? 0) / size);
    text = text.replace(script, " ");
  }
  return words + (text.match(/[\p{L}\p{N}]\S*/gu)?.length ?? 0);
}

/** Whether a reason says enough to judge: "run it" and "test" do not. */
export const saysWhy = (why: string | undefined): boolean => wordCount(plainClaim(why)) >= 3;

/** As many whole sentences of a reason as the title holds, the first one cut when it is too long alone. */
function titleReason(why: string | undefined): string {
  const [first = "", ...rest] = plainClaim(why).split(/(?<=[.!?]\s)|(?<=[。！？])/);
  let out = first;
  for (const sentence of rest) {
    if (out.length + sentence.trimEnd().length > REASON_TITLE_MAX) break;
    out += sentence;
  }
  return cut(out.trimEnd(), REASON_TITLE_MAX);
}

/** "a", "a and b", "a, b and c". */
export const joinNames = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

const KIND_WORD: Record<SecretKind, [one: string, many: string]> = {
  key: ["key", "keys"],
  login: ["login", "logins"],
  signin: ["saved sign-in", "saved sign-ins"],
  file: ["file", "files"],
};

const PURPOSE_PHRASE: Record<SecretReadPurpose, string> = {
  get: "read it",
  run: "run a command with it",
  env: "export it into a shell",
  otp: "make a 2FA code",
  signin: "sign in",
};

export type KeyAccessCard = {
  secrets: { name: string; short_id: string; kind: SecretKind; restricted: boolean; sites?: string[] }[];
  purpose: SecretReadPurpose;
  /** The reason as the session gave it (`--why`). */
  why?: string;
  session: { title?: string; short_id?: string };
  /** How long an approval lasts at most. */
  hours: number;
};

const FOOT = "Asked for: ";

/** What the card calls the secrets: "key", or "keys" for several, "secrets" for several kinds. */
export function secretNoun(secrets: readonly { kind: SecretKind }[]): string {
  const kinds = new Set(secrets.map((s) => s.kind));
  if (kinds.size !== 1) return "secrets";
  return KIND_WORD[secrets[0]!.kind][secrets.length > 1 ? 1 : 0];
}

/** The system's ask comes first and short, so a list that cuts the title after a few words still shows some of the reason. */
export function keyAccessTitle(card: Pick<KeyAccessCard, "secrets" | "why">): string {
  const many = card.secrets.length > 1;
  const guard = card.secrets.every((s) => s.restricted) ? "restricted" : "protected";
  const ask = `Allow ${many ? card.secrets.length : "a"} ${guard} ${secretNoun(card.secrets)}?`;
  if (!plainClaim(card.why)) return `${ask} The session gave no reason.`;
  return saysWhy(card.why) ? `${ask} “${titleReason(card.why)}” (the session's words)` : `${ask} The session gave no clear reason.`;
}

export function keyAccessBody(card: KeyAccessCard): string {
  const { secrets } = card;
  const many = secrets.length > 1;
  const noun = `${many ? "these" : "this"} ${secretNoun(secrets)}`;
  const it = many ? "them" : "it";
  const reach = `Approving lets it use ${noun} for anything ${many ? "they open" : "the " + secretNoun(secrets) + " opens"}, whatever reason it gave.`;
  const risk = `${reach} ${many ? "They are" : "It is"} set to need a person's yes in every session.`;
  const site = card.purpose === "signin" ? secrets.find((s) => s.sites?.[0])?.sites?.[0] : undefined;
  const said = plainClaim(card.why);
  const reason = said && saysWhy(said) && titleReason(said) === said
    ? "**Its reason,** quoted in the title, is the session's own words. Nobody has checked it."
    : said
    ? `**Its reason, in its own words (nobody has checked it):** ${quotedClaim(card.why!, REASON_BODY_MAX)}`
    : `**Its reason:** none given. It tried to ${site ? `sign in to ${site}` : PURPOSE_PHRASE[card.purpose]}.`;
  const title = plainClaim(card.session.title);
  const who = [title && quotedClaim(title, NAME_MAX), card.session.short_id && (title ? `(${card.session.short_id})` : card.session.short_id)].filter(Boolean).join(" ") || "a session";
  return [
    `**Risk:** ${risk}`,
    `**Approve:** only this session can read ${it}, until it ends or for ${card.hours} hours, whichever is sooner. It asks again if ${many ? "a" : "the"} value changes.`,
    `**Deny:** the session does not get ${it}. It can ask again later.`,
    reason,
    `${FOOT}${joinNames(secrets.map((s) => `${s.name} (${s.short_id})`))}, by ${who}.`,
  ].join("\n\n");
}

/** The body of an ask for a restricted secret: what a give does first, then the session's reason in quotes. */
export function accessAskBody(ask: { secret: string; session?: string; hours: number; give: string; why: string }): string {
  return [
    `${ask.give} lets ${ask.session ?? "this session"} and the sessions it starts read ${ask.secret} for at most ${ask.hours} hours. To give it for good, add them in its Access section on the Vault page.`,
    `**Its reason, in its own words (nobody has checked it):** ${quotedClaim(ask.why)}`,
  ].join("\n\n");
}

/** The sec- ids a key-access card asks for, or null for any other card: two cards for one key repeat each other whatever reason each gave. */
export function keysAskedFor(contextMd: string | undefined): string | null {
  const foot = contextMd?.slice(contextMd.lastIndexOf("\n\n") + 2);
  if (!contextMd?.startsWith("**Risk:** ") || !foot?.startsWith(FOOT)) return null;
  return [...foot.slice(0, foot.lastIndexOf(", by ")).matchAll(/\((sec-\d+)\)/g)].map((m) => m[1]).sort().join(" ") || null;
}

/** What each secret's own record says it opens, for a reader who may use it. */
export function keyRecordNote(records: readonly { name: string; note?: string }[]): string {
  return records
    .map((r) => (plainClaim(r.note)
      ? `**What ${r.name} opens, as its Vault record puts it:** ${quotedClaim(r.note!, REASON_BODY_MAX)}`
      : `**What ${r.name} opens:** its Vault record does not say.`))
    .join("\n\n");
}
