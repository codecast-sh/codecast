// The words of one run of markdown (a paragraph, a heading, a list item, a
// table cell) for Read aloud: links and emphasis as their text, short inline
// code as it is, ids, secrets and paths taken out. Used by readAloud.ts after
// its line walk has decided what is prose.

/** Inline code at most this long reads aloud, longer is dropped. */
const INLINE_CODE_MAX = 30;
/** A tag has a name and attributes with values, or none (`<details open>` aside): "x<y and y>z" is words with a sign in them. */
const HTML_TAG = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*=[^<>]*)?\s*\/?>|<\/?details(?:\s[^<>]*)?>/g;
const BOX_DRAWING = /[─-╿]/g;
/** Pictographs, dingbats, regional flags and the joiners that glue them. */
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}]/gu;

const HEX_SHA = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** What a service's keys start with. The rest of the word decides: a short or plain tail ("sk-learn", "npm_config") is language. */
const KEY_PREFIX = /^(?:sk-|[sp]k_(?:live|test)_|rk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|gldt-|xox[abprs]-|xapp-|hf_|AIza|ya29\.|shpat_|shpss_|whsec_|npm_|dop_v1_|SG\.)/;
const AWS_KEY_ID = /^(?:AKIA|ASIA)[A-Z0-9]{16}$/;
/** A word of a list of names: "Postgres16", "MySQL8", "OpenIDConnect", "SQLite". A secret's pieces do not read this way. */
const NAME_WORD = /^(?:[A-Z][a-z]+|[A-Z](?=[A-Z][a-z])|[a-z]+(?=[A-Z])|[A-Z]{2,}(?=[A-Z][a-z]|\d|$)|\d+)+$/;
const TOKENISH = /^[A-Za-z0-9+/_=-]+$/;
const RUN_BREAKS = /[-_./:+=]+/;
const PATHISH = /^[~.]{0,2}\/?(?:[\w.@+%-]+\/)+[\w.@+%-]*$/;
/** Where a path starts: the root, home, or the working directory. Nothing else is told from a list of words. */
const PATH_ANCHOR = /^(?:~|\.{1,2})?\//;
/** The marks inside a one-line JSON, a query string or a connection string, around the values. */
const STRUCTURE = /([\u201C\u201D"{}[\],:=&;]+)/;

/** A run of letters and digits long enough, and mixed enough, to be an id or a secret and not a word or a number. */
const randomRun = (r: string) => r.length >= 16 && /[A-Za-z]/.test(r) && /\d/.test(r);

/**
 * Whether a word is a token, a key or a hash and not language. The hyphen, the
 * underscore, the dot and the slash end a run: "claude-sonnet-4-5-20250929"
 * is a name made of short runs, a JWT or "ya29.a0Af..." has a long mixed one.
 */
function secretLike(core: string): boolean {
  if (UUID.test(core) || HEX_SHA.test(core) || AWS_KEY_ID.test(core)) return true;
  const key = KEY_PREFIX.exec(core);
  if (key) {
    const rest = core.slice(key[0].length);
    if (rest.length >= 8 && (/\d/.test(rest) || rest.length >= 20)) return true;
  }
  const runs = core.split(RUN_BREAKS);
  if (runs.some(randomRun)) return true;
  if (TOKENISH.test(core) && !core.includes("/")) {
    // A long run is data whatever it holds.
    if (core.length >= 48) return true;
    // Several pieces that are neither plain words nor plain numbers: a key cut by hyphens into short parts.
    if (core.length >= 32 && /\d/.test(core) && runs.filter((r) => r.length >= 6 && (/\d/.test(r) || /[A-Z]/.test(r))).length >= 3) return true;
  }
  // The tail of a cloud secret: mixed case with a digit or a plus, cut by slashes, not a path from the root and not a list of names.
  return core.includes("/") && !PATH_ANCHOR.test(core) && core.length >= 24 && /[a-z]/.test(core) && /[A-Z]/.test(core) && /[\d+]/.test(core) && !core.split("/").every((w) => NAME_WORD.test(w));
}

/** What one whitespace-separated word reads as: itself, its last path segment, or nothing for an id. */
function speakWord(core: string): string {
  if (!core) return core;
  // One-line JSON, a query string: each value on its own.
  if (STRUCTURE.test(core)) return core.split(STRUCTURE).map((part, i) => (i % 2 ? part : speakWord(part))).join("");
  if (secretLike(core)) return "";
  if (core.includes("/") && PATHISH.test(core)) {
    const parts = core.split("/").filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    // "and/or", "read/write/execute" and "12/22/2026" stay words; a path starts at the root or ends in a file name.
    if (parts.length >= 2 && (PATH_ANCHOR.test(core) || /[A-Za-z]\.\w{1,8}$/.test(last))) return secretLike(last) ? "" : last;
  }
  return core;
}

const WORD_OPEN = "(\"'[“‘";
const WORD_CLOSE = ")\"'],.;:!?”’";

/** The marks before and after a word, and the word. */
function splitWord(tok: string): [string, string, string] {
  let a = 0;
  while (a < tok.length && WORD_OPEN.includes(tok[a]!)) a++;
  let b = tok.length;
  while (b > a && WORD_CLOSE.includes(tok[b - 1]!)) b--;
  return [tok.slice(0, a), tok.slice(a, b), tok.slice(b)];
}

/** The words of one run of text with single spaces: ids and secrets taken out, paths as their last part. */
function speakWords(text: string): string {
  return text
    .split(" ")
    .map((tok) => {
      if (!tok) return tok;
      const [before, word, after] = splitWord(tok);
      const core = speakWord(word);
      // An id that goes keeps the sentence's punctuation behind it.
      return core ? `${before}${core}${after}` : after.replace(/[)"'\]”’]/g, "");
    })
    .join(" ")
    .replace(/ +([,.;:!?])(?= |$)/g, "$1");
}

function urlSpoken(url: string): string {
  const trailing = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
  const bare = trailing ? url.slice(0, -trailing.length) : url;
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:www\.)?([^/?#\s]+)([/?#].*)?$/i.exec(bare);
  const rest = m?.[2] ?? "";
  const host = m?.[1] ?? "";
  // User info ("user:password@host", "token@host") is a credential: the whole address goes.
  if (host.includes("@")) return trailing;
  const word = host && (!rest || rest === "/") && host.length <= 30 ? host : "link";
  return word + trailing;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };

/** One line or paragraph of markdown as words. */
export function inlineText(raw: string): string {
  let s = raw.replace(/\s+/g, " ");
  // Each bracket pattern looks a bounded way ahead, so a run of "[" costs a bounded amount each.
  s = s.replace(/!\[([^\]]{0,300})\]\([^)]{0,500}\)/g, "$1");
  s = s.replace(/\[([^\]]{1,300})\]\((?:[^()]|\([^)]{0,200}\)){0,500}\)/g, "$1");
  s = s.replace(/\[([^\]]{1,300})\]\[[^\]]{0,100}\]/g, "$1");
  s = s.replace(/^\[\^[^\]]{1,100}\]:\s*/, "").replace(/\[\^[^\]]{1,100}\]/g, "");
  s = s.replace(/<(https?:\/\/[^>\s]+)>/gi, "$1");
  // Inline code: short enough to be a word or a name, read as it is. A path or id is handled below.
  // A span opens with a run of backticks and ends at the next run of exactly the same length: runs of other lengths are inside it.
  s = s.replace(/(?<!`)(`+)(?!`)(.*?[^`])\1(?!`)/g, (_m, _ticks, code: string) => (code.trim().length <= INLINE_CODE_MAX ? code.trim() : ""));
  s = s.replace(/\b(?:[a-z][a-z0-9+.-]{1,24}:\/\/|www\.)[^\s<>"']+/gi, (u) => urlSpoken(u));
  s = s.replace(/(\*\*|__|~~)(\S|\S.*?\S)\1/g, "$2");
  s = s.replace(/\*(\S|\S[^*\n]*?\S)\*/g, "$1");
  s = s.replace(/(^|[^\w])_(\S|\S[^_\n]*?\S)_(?=[^\w]|$)/g, "$1$2");
  s = s.replace(/`+/g, "");
  s = s.replace(HTML_TAG, "");
  s = s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (e) => ENTITIES[e] ?? e);
  // The marks that carry a result keep it; every other pictograph goes.
  s = s.replace(/[\u274C\u2717\u2718]/g, " failed ").replace(/[\u2705\u2713\u2714]/g, " passed ");
  s = s.replace(EMOJI, "").replace(BOX_DRAWING, "");
  return speakWords(s).replace(/\s+/g, " ").trim();
}
