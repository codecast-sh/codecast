// Which parts of a stored Vault file are secrets by themselves, and so are
// redacted wherever they are printed (secrets.ts redactionValuesOf).
//
// People and agents store documents in the Vault as well as credential files:
// a script, a list of ids, a page, a note. Their lines and strings are
// ordinary text that transcripts hold everywhere, so a part counts only when
// something says it is a credential: its name, a label above it, a key block
// around it, or its own shape.

import { SECRET_REDACTION_MIN, isCredentialName, parseDotenvLine } from "./secretRules";

/** How long a part with no credential's name must be to be matched on its own. */
export const FILE_PIECE_MIN = 16;

const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A host's name under a common ending (`api.example.com`). */
const HOST_RE = /^(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|sh|cloud|internal|local)(?::\d{1,5})?$/i;
/** A file's path or name, which says nothing of what is in it, however random a folder in it looks. */
const FILE_PATH_RE = /^(?:~|\/(?:Users|home|root|tmp|private|var|opt|usr|etc|srv|mnt|data|Applications|Library|Volumes))\/|\.(?:p8|p12|pem|key|json|jsonl|md|txt|log|csv|tsx?|jsx?|mjs|py|sh|html|css|ya?ml|toml|png|jpe?g|webp|gif|mp4|wav|pdf|zip|gz)$/;
/** An id this product gives every record (32 lowercase letters and digits), and an image's digest. */
const RECORD_ID_RE = /^(?=.*[g-z])[j-t][a-z0-9]{31}$|@?sha(?:256|512)[:-]/;

/** A machine's IP address, or a cloud host's name made of one, with or without a user before it. No credential reads like this. */
export const isIpAddress = (value: string) => /^(?:[\w.+-]+@)?(?:\d{1,3}(?:\.\d{1,3}){3}|ip(?:-\d{1,3}){4}(?:\.[a-z0-9.-]+)?)(?::\d{1,5})?$/i.test(value.trim());
/** An email address. A person may choose a password that reads like one, so this says nothing of a value named or stored as a credential. */
export const isEmailAddress = (value: string) => /^[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,12}$/i.test(value.trim());
/** Where something is, in a document's text: an IP address, a host's name or an email. */
export const isAddress = (value: string) => HOST_RE.test(value.trim()) || isIpAddress(value) || isEmailAddress(value);

/** Folder names and file extensions with no vowel in them. */
const VOWELLESS_PATH_WORDS = new Set(["src", "ts", "tsx", "js", "jsx", "mjs", "md", "mdx", "py", "sh", "css", "scss", "html", "sql", "txt", "yml", "svg", "png"]);
/** A path made of ordinary words (`services/backend2`). A passphrase, a host, letters no word has or a credential's name make it no plain path. */
function isWordPath(line: string): boolean {
  if (!/^(?:[~.]{0,2}\/)?[a-z]+\d{0,2}(?:[-_][a-z]+\d{0,2}){0,2}(?:\/[a-z]+\d{0,2}(?:[-_.][a-z]+\d{0,2}){0,2})+\/?$/i.test(line) || mentionsCredential(line)) return false;
  const words = spaced(line).toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return words.some((w) => w.length >= 5) && words.every((w) => VOWELLESS_PATH_WORDS.has(w) || (w.length <= 12 && /[aeiouy]/.test(w) && !/[^aeiouy]{4}/.test(w)));
}

/** Words that name a credential beyond isCredentialName. A bare `key`, `session` or `login` names too many other things, so those are judged by the value's shape. */
const CREDENTIAL_WORD_RE = /(?<![a-z])(?:pass(?:phrase|code)?|pwd|mnemonic|(?:seed|recovery|secret|backup) ?(?:phrase|words?|codes?|keys?)?|(?:signing|encryption|master|deploy|access|license) ?keys?|pins?)(?![a-z])/i;
const spaced = (name: string) => name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_.-]+/g, " ");
/** isCredentialName for a name as a note writes it too (`API key`). */
const isCredential = (name: string) => isCredentialName(name.replace(/ /g, "_"));
const mentionsCredential = (text: string) => isCredential(text) || CREDENTIAL_WORD_RE.test(spaced(text));
/** A record's id or a commit, whatever it looks like. `access_key_id` still names a credential. */
const ID_NAME_RE = /(?:^|[_\-. ])(?:ids?|sha\d*|commit|hash|digest|checksum|etag|revision|uuid)$|[a-z](?:Ids?|Sha|Hash|Uuid)$/i;
/** How long a value under one of CREDENTIAL_WORD_RE, or a line under a credential's label, must be. */
const NAMED_PIECE_MIN = 8;

/** What stands for a value even where a literal is expected: a shell's expansion, a program's lookup, a placeholder. */
const isStandIn = (v: string) =>
  /^\$(?:[({]|[A-Z_][A-Z0-9_]*$|[a-z_]+$|\d$)|\$\{/.test(v) ||
  /^(?:process\.env|os\.environ|import\.meta\.env|[A-Za-z_][\w.]*\(.*\)$)/.test(v) ||
  /^(?:null|undefined|true|false|none|secret|password|token|credential|placeholder|changeme|redacted|example|xxx+|\*+|<[^<>]*>)$|(?:\.\.\.|…)$/i.test(v) ||
  v.includes("[redacted:");
/** A name that ends by saying the value is the credential (`DB_PASSWORD`, `apiKey`), where `AUTH_MODE` is about one. */
const NAMES_VALUE_RE = /(?:secret|token|pass(?:word|wd|phrase|code)?|pwd|credentials?|key)s?$/i;

/** Program text where a value would stand: a variable, a call, a type, a flag, a word for no value. */
const isCode = (v: string) =>
  /^\$(?:[({]|[A-Z_][A-Z0-9_]*$|[a-z_]+$|\d$)/.test(v) ||
  /^(?:await\s+|new\s+|!+)?[A-Za-z_$][\w$.?]*(?:\(.*|\[.*)$/.test(v) && /[)\]][;,)]*$|[([{]$/.test(v) ||
  /^[A-Za-z_$][A-Za-z_$.<>|[\] ]*(?:[;,{(]+|\s=>.*)$/.test(v) ||
  /^(?:string|number|boolean|unknown|any|null|undefined|true|false|none)(?:$|[\s|&;,)\]}])/i.test(v) ||
  /^(?:process\.env|os\.environ|import\.meta\.env|--?[a-z][a-z-]*$)/.test(v) ||
  /\$\{|(?:\.\.\.|…)$|["'`].*\)|\)\.[a-z]/.test(v) ||
  /^\{[^{}]*\}$/.test(v) ||
  /^(?:secret|password|token|credential)s?$/i.test(v) ||
  /^(?:placeholder|changeme|redacted|example|xxx+|\*+|<[^<>]*>|\.\.\.)$/i.test(v) ||
  /^[A-Z]+(?:_[A-Z]+)+$/.test(v) ||
  v.includes("[redacted:");

/** A phrase has no brackets, quotes or clauses; a line of a program or a sentence does. */
const isProse = (v: string) => /\s/.test(v) && /[{}()<>=;`"\\]|, |\. /.test(v);

/** Changes between letters and digits, or from a lowercase letter to a capital and back to lowercase twice as often as words do. */
function mixing(v: string): number {
  let n = 0;
  for (let i = 1; i < v.length; i++) {
    const [a, b] = [v[i - 1]!, v[i]!];
    if (/\d/.test(a) !== /\d/.test(b)) n += 1;
    else if (/[a-z]/.test(a) && /[A-Z]/.test(b)) n += 0.5;
  }
  return n;
}

/**
 * Whether one token looks made by a generator: letters and digits that keep
 * alternating, which words, versions, dates, file names and identifiers do
 * not. A record id (a UUID) is mixed too, and is no credential unless its
 * name says so.
 */
export function looksGenerated(v: string): boolean {
  if (v.length < FILE_PIECE_MIN || !/^[\x21-\x7e]+$/.test(v) || URL_RE.test(v) || UUID_RE.test(v) || isAddress(v) || FILE_PATH_RE.test(v) || RECORD_ID_RE.test(v)) return false;
  // A quote, a bracket or a separator of code: this is a line of a program or markup, and its parts are judged as names and values.
  if (/["'`<>(){}[\]\\;,|]/.test(v)) return false;
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return /^[A-Za-z0-9+/=_-]{32,}$/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && /[a-z][A-Z]{2}|[A-Z][a-z][A-Z]/.test(v);
  // One random part is enough: a key behind a folder or a prefix (`sk-live-…`).
  const parts = v.split(/[-_./:@=+~]+/);
  if (parts.some((p) => p.length >= 8 && mixing(p) >= 3)) return true;
  return mixing(parts.join("")) >= Math.max(6, v.length / 5);
}

/** A payment card's number, in one piece or spaced in groups (the Luhn check tells it from an id or a time). */
export function isCardNumber(v: string): boolean {
  if (!/^[2-6]\d{3}(?:[ -]?\d){11,12}$/.test(v)) return false;
  const digits = v.replace(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += i % 2 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d;
  }
  return sum % 10 === 0 && !/^(\d)\1+$/.test(digits);
}

/** A wallet's recovery phrase: 12, 15, 18, 21 or 24 short lowercase words and nothing else, hardly any the small words a sentence is made of. */
export function isRecoveryPhrase(v: string): boolean {
  const words = v.trim().split(/\s+/);
  if (![12, 15, 18, 21, 24].includes(words.length) || !words.every((w) => /^[a-z]{3,8}$/.test(w))) return false;
  return words.filter((w) => /^(?:the|and|for|that|with|from|this|are|was|were|has|have|not|but|you|our|its|they|then|than|into|when)$/.test(w)).length === 0;
}

/** The secret's own shape says what it is, whatever it is called. */
const looksSecret = (v: string) => looksGenerated(v) || isCardNumber(v) || isRecoveryPhrase(v);

/** A YAML `key: value` line (a list item's too), and a note's `**API key:** value`. */
const YAML_PAIR_RE = /^\s*(?:[-*]\s+)?\**([\w.-]+(?: [\w.-]+){0,3})\s*:\**\s+(.+)$/;
/** A .netrc entry starts `machine <host>` or `default`. Only such a text gets NETRC_SECRET_RE: in prose it reads "a password manager" as the password `manager`. */
const NETRC_ENTRY_RE = /^\s*(?:machine\s+\S+|default)\s*(?:$|#|(?:login|password|account|macdef)\s)/m;
/** The value after a .netrc `password` or `account` keyword, wherever it sits on the line. */
const NETRC_SECRET_RE = /(?:^|\s)(?:password|account)\s+(\S+)/g;
/** A url's password (`postgres://ana:…@db/app`), anywhere on a line. */
const URL_PASSWORD_RE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^/\s:@"'`]*:([^/\s@"'`]+)@/gi;
const KEY_BLOCK_RE = /-----(BEGIN|END) ([A-Z0-9 ]+)-----["']?$/;
/** A list item's mark, before a code under a label. */
const BULLET_RE = /^(?:[-*]|\d{1,2}[.)])\s+/;
/** `apiKey = "…"`, `password: '…'` in a program: a quoted value with no spaces. */
const QUOTED_RE = /(?<![\w-])([A-Za-z_][\w-]*)["']?\s*[:=]\s*(["'`])([^\s"'`]{6,})\2/g;
/** A file of so few lines is likely the credential itself, perhaps with the name it belongs to. */
const SHORT_FILE_LINES = 3;
/** Lines of one length in lowercase letters and digits: with this many alike, a list of record ids or commits. */
const ID_LIST_MIN = 4;
/** A line that only says what comes next: `Password:`, `# recovery codes`. */
const LABEL_RE = /^(?:[#*>/-]+\s*)?[A-Za-z]+(?: [A-Za-z]+){0,4}\s*:?$/;

/**
 * The parts of a file that are redacted wherever they stand: a dotenv, INI,
 * YAML or JSON value under a credential's name, a .netrc password, the lines
 * of a key block and the lines right under a credential's label, a url's
 * password, and any value or line whose shape is a secret's (looksSecret).
 * Everything else is ordinary text and stays readable.
 */
export function filePieces(content: string): string[] {
  const out: string[] = [];
  const texts = [content];
  /** `exact`: the value was quoted, so it is one value even with spaces and marks in it. */
  const named = (name: string, raw: string, exact: boolean, assigned = false) => {
    const v = raw.trim();
    // A multi-line value (a key's PEM) is one printed whole by `jq -r`, and read line by line.
    if (v.includes("\n")) texts.push(v);
    // An assignment in an env file holds the credential itself, whatever it reads like: a setting's name, an email, a word.
    if (assigned && isCredential(name) && NAMES_VALUE_RE.test(name) && !URL_RE.test(v) && !isIpAddress(v)) {
      if (v.length >= SECRET_REDACTION_MIN && !isStandIn(v)) out.push(v);
      return;
    }
    if (!v || (!exact && isProse(v)) || URL_RE.test(v) || isAddress(v) || isCode(v)) return;
    const min = isCredential(name) ? SECRET_REDACTION_MIN : mentionsCredential(name) ? NAMED_PIECE_MIN : Infinity;
    // A program makes a token or an API key, so a plain word under that name (`auth: browser`) is a setting. A person makes a password, so there it counts.
    const word = /^[A-Za-z]+$/.test(v) && v.length < FILE_PIECE_MIN && !/pass|pwd|secret|pin/i.test(name);
    if (v.length >= min && !word) out.push(v);
    // A broken character cannot be matched, so the parts around it are judged (secrets.ts wellFormedParts).
    else if (!ID_NAME_RE.test(name) && v.split(/[\uD800-\uDFFF]+/).some(looksSecret)) out.push(v);
  };
  const alike = new Map<string, number>();
  const shape = (line: string) => (/^[a-z0-9]{20,40}$/.test(line) ? String(line.length) : null);
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!isCredentialName(content)) for (const l of lines) { const s = shape(l); if (s) alike.set(s, (alike.get(s) ?? 0) + 1); }
  const inIdList = (line: string) => (alike.get(shape(line) ?? "") ?? 0) >= ID_LIST_MIN;
  const short = lines.length <= SHORT_FILE_LINES;
  const walk = (x: unknown, name: string): void => {
    if (typeof x === "string") named(name, x, true);
    else if (typeof x === "number") {
      if (isCardNumber(String(x))) out.push(String(x));
    } else if (Array.isArray(x)) for (const y of x) walk(y, name);
    else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) walk(y, k);
  };
  const json = (text: string): boolean => {
    if (!/^\s*[{[]/.test(text)) return false;
    try {
      walk(JSON.parse(text), "");
      return true;
    } catch {
      return false;
    }
  };
  const whole = json(content);
  for (const text of texts) {
    if (whole && text === content) continue;
    const netrc = NETRC_ENTRY_RE.test(text);
    let block = false;
    let labelled = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const armour = KEY_BLOCK_RE.exec(line);
      if (armour) {
        block = armour[1] === "BEGIN" && !/CERTIFICATE|PUBLIC/.test(armour[2]!);
        if (line === armour[0]) continue;
      }
      for (const m of line.matchAll(URL_PASSWORD_RE)) if (m[1]!.length >= SECRET_REDACTION_MIN && !isCode(m[1]!)) out.push(m[1]!);
      for (const m of line.matchAll(QUOTED_RE)) named(m[1]!, m[3]!, true);
      // A token inside a command or a header (`-H "Authorization: Bearer …"`).
      if (/\s/.test(line) && (isCredentialName(line) || /authorization|bearer/i.test(line))) for (const w of line.split(/[\s"'`,;()<>=&?{}[\]]+/)) if (looksGenerated(w)) out.push(w);
      if (netrc) for (const m of line.matchAll(NETRC_SECRET_RE)) if (m[1]!.length >= SECRET_REDACTION_MIN) out.push(m[1]!);
      const env = parseDotenvLine(line);
      const yaml = env ? null : YAML_PAIR_RE.exec(line);
      if (env || yaml) {
        labelled = false;
        if (env) named(env[0], env[1], /=\s*["']/.test(line), /^(?:export\s+)?[\w.-]+=\S/.test(line));
        else {
          const [name, value] = [yaml![1]!, yaml![2]!.trim()];
          const bare = value.replace(/^(["'`])(.*)\1[,;.]?$/, "$2");
          // A YAML block's value is on the lines below.
          if (/^[|>][+-]?$/.test(value)) labelled = mentionsCredential(name);
          // A name of several words is a note's, where a value with spaces is a sentence.
          else if (!/\s/.test(name) || !/\s/.test(bare)) named(name, bare, bare !== value);
        }
        continue;
      }
      if (json(line)) continue;
      // A YAML or a program's key with its value on the lines below names them, and is no value itself.
      const opens = /^[\w-]+:$/.test(line);
      if (LABEL_RE.test(line) && mentionsCredential(line) && (/\s/.test(line) || /:$|^#/.test(line) || line.length < FILE_PIECE_MIN)) {
        labelled = true;
        continue;
      }
      const code = labelled ? line.replace(BULLET_RE, "") : line;
      if (looksSecret(code) && (labelled || !inIdList(code))) out.push(code);
      else if (!/\s/.test(code)) {
        const min = labelled && /[^A-Za-z]/.test(code) ? NAMED_PIECE_MIN : FILE_PIECE_MIN;
        if (!opens && (block || labelled || (short && !isWordPath(code))) && code.length >= min && !URL_RE.test(code) && !isAddress(code) && !FILE_PATH_RE.test(code) && !isCode(code)) out.push(code);
      } else if (labelled && !code.startsWith("#")) {
        // The words right under the label may be the phrase it names; a sentence ends with a mark or starts with a capital.
        if (/^[a-z]+(?: [a-z]+){2,}$/.test(code)) out.push(code);
        labelled = false;
      }
    }
  }
  return out;
}

/** A key pasted over several lines: each line is part of it, whatever it looks like. */
export const keyLines = (value: string): string[] =>
  value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= FILE_PIECE_MIN && !/\s/.test(l) && !KEY_BLOCK_RE.test(l) && !URL_RE.test(l));
