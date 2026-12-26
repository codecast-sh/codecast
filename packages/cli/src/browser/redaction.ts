/**
 * Secrets out of what `cast browser` writes to disk and prints.
 *
 * A HAR from `cast browser network har stop` is a complete record of the
 * session's traffic: bearer tokens, session cookies, CSRF tokens, the password
 * a login form posted, the one-time code from an SMS. Agents attach HARs to
 * bug reports, paste them into conversations and publish them, so the file the
 * engine writes is rewritten here before anyone reads it, with every secret
 * replaced by a placeholder.
 *
 * Placeholders are numbered per value (`[REDACTED_3]`), so the same token in a
 * login response and in the next request's header reads as the same
 * placeholder: the flow stays debuggable without the secret.
 *
 * What counts as secret is OpenCode browse's model (network-capture/
 * redaction.ts): headers by name (authorization, cookies, CSRF and API key
 * headers, anything named like a token or session), query, fragment, form,
 * multipart and JSON fields by name (token, secret, password, otp, code, pin,
 * api key, signature...), path segments that look like a credential (JWTs,
 * long hex, long high-entropy base64), and then every value found that way
 * again wherever else it appears in the file.
 */

import { datePartLines, NO_DATES, type PageDates } from "./dateParts.js";
import { looksLikeCard, sensitiveName } from "./sensitiveField.js";

export { looksLikeCard };

/**
 * Field and header names whose values are credentials. `auth` covers
 * authorization, authenticate and oauth but not `author` or HTTP/2's
 * `:authority`, and `token` skips the counts an LLM API names with it
 * (`max_tokens`, `prompt_tokens`, `totalTokens`): a name that matches here
 * gets its value replaced everywhere in the file, so an author's name or a
 * host would otherwise vanish from every URL and body too.
 */
export const SECRET_NAME =
  /auth(?!or(?!i[sz])|ority)|cookie|credential|csrf|xsrf|(?<!(?:max|min|total|prompt|completion|input|output|cached|reasoning|num)[-_.]?)token|secret|session|password|passwd|pwd|passcode|passphrase|otp|(?:^|[-_.])code(?:$|[-_.])|(?:^|[-_.])pin(?:$|[-_.])|(?:api|access|refresh)[-_.]?key|(?:^|[-_.])key(?:$|[-_.])|signature|(?:^|[-_.])sig(?:$|[-_.])/i;

/** Card details by field name, as payment forms and their APIs post them (`card[number]`, `cardNumber`, `cvc`). */
const CARD_NAME =
  /(?:card|\bcc)[^a-z0-9]*(?:num(?:ber)?|exp\w*|cvc|cvv|csc|(?:security|verification)[-_]?(?:code|value))|(?:^|[^a-z0-9])(?:cvc2?|cvv2?|csc|cvn|security[-_]?code)(?:$|[^a-z0-9])/i;

/** A password, code or card detail by its name, or a card number under a name as bare as `number`, `pan` or `card`. */
const fieldSecret = (name: string, value?: unknown): boolean =>
  CARD_NAME.test(name) || sensitiveName(name) ||
  (/(?:^|[^a-z0-9])(?:(?:credit|debit)?card|cc|number|pan)(?:$|[^a-z0-9])/i.test(name) && (typeof value === "string" || typeof value === "number") && looksLikeCard(String(value)));

/** Does this named value need a placeholder? */
const secretField = (name: string, value?: unknown): boolean => SECRET_NAME.test(name) || fieldSecret(name, value);

/**
 * Any text with the password and card fields of the URLs in it hidden: a form
 * that submits by GET puts them there, where they outlive the fields. Narrower
 * than `Redactor.url`, because a person needs the rest of an address they are
 * shown (`?code=`, `?token=`) to open it again.
 */
export function hideUrlFields(text: string): string {
  return text.replace(/([?&#;]([^=&#\s"'<>\\]{1,80})=)(?!\[(?:filled, hidden|REDACTED_\d+)\])([^&#\s"'<>\\]+)/g, (all, head: string, name: string, value: string) => {
    let [n, v] = [name, value];
    try {
      n = decodeURIComponent(name);
      v = decodeURIComponent(value.replace(/\+/g, " "));
    } catch {}
    return fieldSecret(n, v) ? head + HIDDEN_VALUE : all;
  });
}

/** A tab's title or address in a list of tabs, whose fields nobody read: a card number in it is known by its shape. */
export const hideInTitle = (text: string): string =>
  hideUrlFields(text).replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, (n) => (looksLikeCard(n) ? HIDDEN_VALUE : n));

const SECRET_HEADERS = new Set([
  "authorization", "proxy-authorization", "x-api-key", "api-key", "x-csrf-token", "csrf-token", "x-xsrf-token",
]);

const COOKIE_ATTRS = /^(domain|path|expires|max-age|samesite|secure|httponly|partitioned|priority)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER = /\[REDACTED_\d+\]/;

/** Path segments that look like credentials: JWTs, long hex, and long
 *  high-entropy base64/base64url. Slugs and UUIDs are not. */
export function looksLikeToken(segment: string): boolean {
  if (segment.length < 24 || UUID.test(segment) || PLACEHOLDER.test(segment)) return false;
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(segment)) return true;
  if (/^[0-9a-f]{32,}$/i.test(segment)) return true;
  if (!/^[A-Za-z0-9_~+/-]+={0,2}$/.test(segment)) return false;
  if (/^[a-z]+(?:[-_][a-z]+)+$/i.test(segment)) return false;
  const digit = /\d/.test(segment);
  const lower = /[a-z]/.test(segment);
  const upper = /[A-Z]/.test(segment);
  return new Set(segment).size >= 12 && digit && (lower || upper) && ((lower && upper) || segment.length >= 32);
}

/** Values that are credentials by their shape, whatever field holds them:
 *  Google API keys, Stripe, GitHub, Slack and OpenAI-style keys, AWS access
 *  key ids, JWTs. */
const KNOWN_KEY = /^(?:AIza[0-9A-Za-z_-]{35}|(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|gh[pousr]_[0-9A-Za-z]{30,}|github_pat_\w{30,}|xox[abprs]-[0-9A-Za-z-]{10,}|sk-[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]*)$/;

export function looksLikeKey(value: string): boolean {
  return KNOWN_KEY.test(value.trim());
}

/** Values this short are left to the by-name pass only; replacing them
 *  everywhere would shred unrelated text. */
const MIN_EVERYWHERE = 6;

export class Redactor {
  private readonly byValue = new Map<string, string>();

  /** How many distinct values were replaced. */
  get count(): number {
    return this.byValue.size;
  }

  placeholder(value: string): string {
    let p = this.byValue.get(value);
    if (!p) {
      p = `[REDACTED_${this.byValue.size + 1}]`;
      this.byValue.set(value, p);
    }
    return p;
  }

  header(name: string, value: string): string {
    if (!value || PLACEHOLDER.test(value)) return value;
    const lower = name.toLowerCase();
    // Several Set-Cookie headers arrive as one: a line each from Chrome, after commas from fetch. The comma in an Expires date starts no cookie.
    if (lower === "set-cookie") {
      const each = value.split(/(\r?\n|,\s*(?=[^;,\s=]+=))/);
      if (each.length > 1) return each.map((v, i) => (i % 2 ? v : this.header(name, v))).join("");
    }
    if (lower === "cookie" || lower === "set-cookie") {
      return value
        .split(/;\s*/)
        .map((part, i) => {
          const eq = part.indexOf("=");
          const attribute = lower === "set-cookie" && i > 0;
          // A cookie may have no name: `value`, or `=value`.
          if (eq < 0) return !part || (attribute && COOKIE_ATTRS.test(part.trim())) ? part : this.placeholder(part);
          const key = part.slice(0, eq).trim();
          const v = part.slice(eq + 1);
          if (!v || (attribute && COOKIE_ATTRS.test(key))) return part;
          return `${key}=${this.placeholder(v)}`;
        })
        .join("; ");
    }
    if (lower === "location" || lower === "referer" || lower === "referrer" || lower === "origin") return this.url(value);
    if (lower === "authorization" || lower === "proxy-authorization") {
      const m = /^(\S+)\s+(.+)$/.exec(value);
      if (m) return `${m[1]} ${this.placeholder(m[2])}`;
    }
    if (SECRET_HEADERS.has(lower) || SECRET_NAME.test(lower)) return this.placeholder(value);
    return value;
  }

  /** A query or form field list: secret names get placeholders. */
  params<T extends { name: string; value?: string }>(list: T[]): T[] {
    return list.map((p) => (p.value && (secretField(p.name, p.value) || looksLikeKey(p.value)) ? { ...p, value: this.placeholder(p.value) } : p));
  }

  url(raw: string): string {
    if (!raw) return raw;
    const hashAt = raw.indexOf("#");
    const base = hashAt < 0 ? raw : raw.slice(0, hashAt);
    const qAt = base.indexOf("?");
    const pathPart = qAt < 0 ? base : base.slice(0, qAt);
    const query = qAt < 0 ? null : base.slice(qAt + 1);
    const pathOut = this.path(pathPart);
    const queryOut = query === null ? "" : `?${this.encodedPairs(query)}`;
    const hashOut = hashAt < 0 ? "" : `#${this.encodedPairs(raw.slice(hashAt + 1))}`;
    return pathOut + queryOut + hashOut;
  }

  private path(p: string): string {
    // Keep scheme://host intact; only segments after it are candidates.
    const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)(.*)$/i.exec(p);
    const [prefix, rest] = m ? [m[1], m[2]] : ["", p];
    return (
      prefix +
      rest
        .split("/")
        .map((seg) => {
          let decoded = seg;
          try {
            decoded = decodeURIComponent(seg);
          } catch {}
          return looksLikeToken(decoded) ? this.placeholder(decoded) : seg;
        })
        .join("/")
    );
  }

  /** `a=1&token=x` with the encoding of untouched pairs left exactly as it was. */
  private encodedPairs(s: string): string {
    return s
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        if (eq < 1) return pair;
        let name = pair.slice(0, eq);
        let value = pair.slice(eq + 1);
        try {
          name = decodeURIComponent(name.replace(/\+/g, " "));
          value = decodeURIComponent(value.replace(/\+/g, " "));
        } catch {}
        if (!value || !((/^[\w.\-[\]]+$/.test(name) && secretField(name, value)) || looksLikeKey(value))) return pair;
        return `${pair.slice(0, eq)}=${this.placeholder(value)}`;
      })
      .join("&");
  }

  /** A request or response body by its content type; unknown types are
   *  left to the everywhere pass. */
  body(text: string, mimeType: string | undefined): string {
    if (!text) return text;
    const type = (mimeType ?? "").toLowerCase();
    if (type.includes("json")) {
      try {
        return JSON.stringify(this.json(JSON.parse(text)));
      } catch {
        return text;
      }
    }
    if (type.includes("application/x-www-form-urlencoded")) return this.encodedPairs(text);
    if (type.includes("multipart/form-data")) return this.multipart(text, mimeType ?? "");
    // A beacon (navigator.sendBeacon with a string) goes out as text/plain,
    // or with no type, while carrying JSON or form pairs: read it by shape.
    if (!type || type.includes("text/plain")) {
      const t = text.trim();
      if (/^[[{]/.test(t)) {
        try {
          return JSON.stringify(this.json(JSON.parse(t)));
        } catch {}
      }
      if (/^[^\s&=]+=[^\s&]*(?:&[^\s&=]+=[^\s&]*)*$/.test(t)) return this.encodedPairs(t);
    }
    return text;
  }

  json(value: unknown, inSecret = false): unknown {
    if (Array.isArray(value)) return value.map((v) => this.json(v, inSecret));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.json(v, inSecret || secretField(k, v))]));
    }
    if (value === null || value === "" || typeof value === "boolean") return value;
    if (!inSecret && !(typeof value === "string" && looksLikeKey(value))) return value;
    return this.placeholder(String(value));
  }

  private multipart(body: string, contentType: string): string {
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)?.slice(1).find(Boolean);
    if (!boundary) return body;
    const delim = `--${boundary}`;
    return body
      .split(delim)
      .map((part) => {
        const headEnd = part.indexOf("\r\n\r\n");
        if (headEnd < 0) return part;
        const head = part.slice(0, headEnd);
        const name = /content-disposition:[^\r\n]*;\s*name="([^"]+)"/i.exec(head)?.[1];
        if (!name || /filename\*?=/i.test(head)) return part;
        const end = part.endsWith("\r\n") ? part.length - 2 : part.length;
        const value = part.slice(headEnd + 4, end);
        if (!secretField(name, value)) return part;
        return value ? `${part.slice(0, headEnd + 4)}${this.placeholder(value)}${part.slice(end)}` : part;
      })
      .join(delim);
  }

  /** Every value redacted so far, wherever else it appears in `text`, raw or
   *  percent-encoded. */
  everywhere(text: string): string {
    if (!text || !this.byValue.size) return text;
    const pairs: Array<[string, string]> = [];
    for (const [v, p] of this.byValue) {
      if (v.length < MIN_EVERYWHERE) continue;
      pairs.push([v, p]);
      const enc = encodeURIComponent(v);
      if (enc !== v) pairs.push([enc, p]);
    }
    pairs.sort((a, b) => b[0].length - a[0].length);
    let out = text;
    for (const [v, p] of pairs) if (out.includes(v)) out = out.split(v).join(p);
    return out;
  }
}

type Header = { name: string; value: string };
type HarEntry = {
  request?: {
    url?: string;
    headers?: Header[];
    cookies?: Header[];
    queryString?: Header[];
    postData?: { mimeType?: string; text?: string; params?: Array<{ name: string; value?: string }> };
  };
  response?: {
    headers?: Header[];
    cookies?: Header[];
    redirectURL?: string;
    content?: { mimeType?: string; text?: string; encoding?: string };
  };
};

const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded/i;

/**
 * Redact a parsed HAR in place: by name first (so every secret value is
 * known), then every known value anywhere else in the file. Returns how many
 * distinct values were replaced.
 */
export function redactHar(har: { log?: { entries?: HarEntry[] } }, r = new Redactor()): number {
  const entries = har.log?.entries ?? [];
  const headers = (list: Header[] | undefined) => list?.map((h) => ({ ...h, value: r.header(h.name, h.value ?? "") }));
  const cookies = (list: Header[] | undefined) => list?.map((c) => (c.value ? { ...c, value: r.placeholder(c.value) } : c));
  for (const e of entries) {
    const q = e.request;
    if (q) {
      if (q.url) q.url = r.url(q.url);
      if (q.headers) q.headers = headers(q.headers);
      if (q.cookies) q.cookies = cookies(q.cookies);
      if (q.queryString) q.queryString = r.params(q.queryString);
      if (q.postData) {
        if (q.postData.text) q.postData.text = r.body(q.postData.text, q.postData.mimeType);
        if (q.postData.params) q.postData.params = r.params(q.postData.params);
      }
    }
    const s = e.response;
    if (s) {
      if (s.headers) s.headers = headers(s.headers);
      if (s.cookies) s.cookies = cookies(s.cookies);
      if (s.redirectURL) s.redirectURL = r.url(s.redirectURL);
      const c = s.content;
      if (c?.text && TEXTUAL.test(c.mimeType ?? "")) {
        if (c.encoding === "base64") {
          try {
            c.text = Buffer.from(c.text, "base64").toString("utf-8");
            delete c.encoding;
          } catch {}
        }
        if (!c.encoding) c.text = r.body(c.text, c.mimeType);
      }
    }
  }
  // Second pass: a token under a name that does not look secret (echoed into
  // a page, a later URL, a log line) is still the token.
  const sweep = (v: unknown): unknown => {
    if (typeof v === "string") return r.everywhere(v);
    if (Array.isArray(v)) return v.map(sweep);
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) (v as Record<string, unknown>)[k] = sweep(x);
    }
    return v;
  };
  sweep(har);
  return r.count;
}

/** Redact a HAR file in place. Returns the count, or null when the file is
 *  not a HAR this can read (left untouched, and the caller says so). */
export function redactHarFile(file: string, fs: { readFileSync: (p: string, e: "utf-8") => string; writeFileSync: (p: string, d: string) => void }): number | null {
  let har: { log?: { entries?: HarEntry[] } };
  try {
    har = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
  if (!har?.log || !Array.isArray(har.log.entries)) return null;
  const n = redactHar(har);
  fs.writeFileSync(file, JSON.stringify(har, null, 2));
  return n;
}

/** Headers that hold an address. */
const URL_HEADER = /^(?:referr?er|location|origin)$/i;

/**
 * The engine's `network requests` and `network request <id>`, plain or
 * `--json`: the credentials and card details a HAR loses, out of each address,
 * header and body and wherever else they repeat, then what the page's fields
 * still hold out of the rest.
 */
export function redactNetworkOutput(stdout: string, fields: FieldValues): string {
  const r = new Redactor();
  const walk = (v: any, key = ""): any => {
    if (typeof v === "string") return /url$/i.test(key) || URL_HEADER.test(key) ? r.url(v) : v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (!v || typeof v !== "object") return v;
    if (/headers$/i.test(key)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" ? r.header(k, x) : x]));
    const type = Object.entries(v.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1];
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "postData" && typeof x === "string" ? r.body(x, type as string | undefined)
      : k === "responseBody" && typeof x === "string" ? r.body(x, v.mimeType) : walk(x, k)]));
  };
  let out: string;
  try {
    const clean = walk(JSON.parse(stdout));
    out = mapJsonStrings(JSON.stringify(clean), (x) => r.everywhere(x)) + "\n";
  } catch {
    out = r.everywhere(stdout
      .replace(/^(\s*(?:[<>*-] ?)?)([A-Za-z][\w-]*)(:[ \t]*)(\S.*)$/gm, (all, lead: string, name: string, colon: string, value: string) => (value.startsWith("//") ? all : lead + name + colon + r.header(name, value)))
      .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/g, (u) => r.url(u)));
  }
  return sweepFieldValues(out, fields);
}

/** A line of a batch that is no cookie: its first `=` stands in an address's query or fragment (a request, a link), it is an element of a snapshot, or it is HTML. */
const OTHER_ANSWER = /^[^=]*\b[a-z][a-z0-9+.-]*:\/\/[^\s=]*[?#&;][^\s=]*=|^\s*- [a-z]+\b.*\[(?:.*, )?ref=e\d+|^\s*<[a-z][\w-]*\s[^=]*=.*>\s*$/i;

/**
 * A list of cookies with every value hidden, plain (`name=value` lines) or
 * `--json`: any of them may be somebody's sign-in. A name can hold almost
 * anything, so in plain text everything after a line's first `=` goes. `among`
 * other answers (a batch) that takes their `a=b` lines too, all but OTHER_ANSWER's.
 */
export function hideCookies(stdout: string, among = false): string {
  const told = (value: unknown) => (value === "" ? EMPTY_VALUE : HIDDEN_VALUE);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const cookie = "name" in v && "value" in v && ("domain" in v || "httpOnly" in v);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cookie && k === "value" ? told(x) : walk(x)]));
  };
  const inJson = (json: string) => JSON.stringify(walk(JSON.parse(json)));
  if (isJson(stdout)) return `${inJson(stdout)}\n`;
  return stdout.replace(/^([^=\r\n]*)=(.*)$/gm, (line, name: string, value: string) =>
    among && isJson(line) ? inJson(line) : among && OTHER_ANSWER.test(line) ? line : `${name}=${told(value)}`);
}

/** What prints in place of a hidden value: the field holds something. */
export const HIDDEN_VALUE = "[filled, hidden]";
/** What prints for an empty text field on a page with sensitive ones. */
export const EMPTY_VALUE = "[empty]";

/** The most of one field value a page read sends (fieldValues.ts). */
export const FIELD_VALUE_MAX = 2000;
/** A printed value this long that is the start of a known one is that value, shortened by the tree. */
const SHORTENED_MIN = 16;

/** A dropdown: its own name and id, what is chosen (by name and by value), and the names and values of all its options. */
export interface DropdownChoice {
  names: string[];
  chosen: string[];
  options: string[];
  values: string[];
}

/** What a page's fields hold (fieldValues.ts reads it from every frame). */
export interface FieldValues {
  /** Values typed into fields that declare themselves sensitive. */
  secret: string[];
  /** Sensitive dropdowns. Their options are public page text and only the choice is private, so no option is swept from text that lists them: the gap would name the choice. */
  choices: DropdownChoice[];
  /** Values of the other fields inside a payment provider's frame. */
  framed: string[];
  /** Values of every other field: safe to print. */
  open: string[];
  /** What the native date and time fields among all these hold, since a tree prints them in parts. */
  dates: PageDates;
  /** The page has a sensitive field, filled or not. */
  present: boolean;
  /** Some frame could not be read, so a value in none of the lists may be sensitive. */
  unread: boolean;
}

export const NO_FIELDS: FieldValues = { secret: [], choices: [], framed: [], open: [], dates: NO_DATES, present: false, unread: false };
export const UNREAD_FIELDS: FieldValues = { ...NO_FIELDS, unread: true };

export function mergeFieldValues(a: FieldValues, b: FieldValues): FieldValues {
  return {
    secret: [...a.secret, ...b.secret],
    choices: [...a.choices, ...b.choices],
    framed: [...a.framed, ...b.framed],
    open: [...a.open, ...b.open],
    dates: { open: [...a.dates.open, ...b.dates.open], hidden: [...a.dates.hidden, ...b.dates.hidden] },
    present: a.present || b.present,
    unread: a.unread || b.unread,
  };
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const BULLETS = /^[•●]{2,}$/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A value of digits and separators as its digits, so "4242-4242" is "4242 4242"; null for anything else. */
const digitsOf = (s: string) => (/^\d[\d\s/.-]*$/.test(s) ? s.replace(/\D/g, "") : null);

/** Is `raw` one of `known`: whole, the same digits grouped otherwise, or cut short by the read or by the tree. */
export function matcher(known: readonly string[]): (raw: string) => boolean {
  // The tree prints a value of several lines from its first one.
  const whole = new Set(known.flatMap((v) => [v, ...v.split("\n")]).map(squash).filter(Boolean));
  const digits = new Set([...whole].map(digitsOf).filter((d): d is string => !!d && d.length >= 3));
  const cut = known.filter((v) => v.length >= FIELD_VALUE_MAX).map(squash);
  return (raw) => {
    const v = squash(raw);
    if (whole.has(v) || cut.some((c) => v.startsWith(c))) return true;
    const d = digitsOf(v);
    if (d && digits.has(d)) return true;
    const head = v.replace(/(?:…|\.{3})$/, "");
    return head.length >= SHORTENED_MIN && [...whole].some((h) => h.length > head.length && h.startsWith(head));
  };
}

export interface HideOptions {
  /** `--redact-values`: every field value, not only sensitive ones. */
  all?: boolean;
  /** The text can describe an earlier state of the page (a diff): hide any value the page does not hold openly now. */
  strict?: boolean;
}

/**
 * May this field value not be printed? A sensitive one never. One the read did
 * not see is hidden when the page has sensitive fields, when a frame went
 * unread, or when it is digits, as in a card form in a closed shadow root.
 */
export function fieldValueHider(f: FieldValues, o: HideOptions = {}): (value: string) => boolean {
  const secret = matcher([...f.secret, ...f.choices.flatMap((c) => c.chosen)]);
  const framed = matcher(f.framed);
  const open = matcher(f.open);
  return (raw) => {
    const v = squash(raw);
    if (!v) return false;
    if (o.all || BULLETS.test(v) || secret(v)) return true;
    if (open(v)) return false;
    return framed(v) || f.present || f.unread || !!o.strict || (digitsOf(v)?.length ?? 0) >= 3;
  };
}

/** Values this long are hidden wherever they appear; a shorter one is too likely to be something else. */
const SWEEP_MIN = 8;
/** A number this long is a card or an account: hidden even inside a longer run of digits. */
const CARD_MIN = 12;
/**
 * What a security code follows when it is one: a line start, a quote, a `=`, a
 * `:`, a list mark, or a word that names it (`cvc 737`). A bare comma after up
 * to three digits is a thousands mark (`1,737`) unless more values stand on
 * either side (`Ada,6,737,Paris`), and `ref=` names an element.
 */
const CODE_STARTS = String.raw`(?<!\bref=)(?<=^[ \t]*|["'\`=>;]|[:\[(|\];,][ \t]+|[:\[(|\]]|(?<!(?<![A-Za-z0-9,])\d{1,3}(?:,\d{3})*),|,(?=\d+,(?!\d{3}(?!\d)|\s|$))|\b(?:cvc|cvv|cvn|csc|cid|code|pin|otp|cc-csc)\d?[ \t]+(?:is[ \t]+)?)`;
/** Where a word can start: after anything but a letter or digit, or after an escape (`\n`, `%20`) that ends in one. */
const WORD_STARTS = String.raw`(?<!\bref=)(?:(?<![A-Za-z0-9])|(?<=\\[nrt]|%[0-9A-Fa-f]{2}))`;

/** Where a value of this length and make may be taken for the field's own. */
function sweepPattern(v: string, forms: string): RegExp {
  const number = /^\d+$/.test(v);
  if (v.length >= SWEEP_MIN) return new RegExp(number && v.length < CARD_MIN ? `(?<!\\d)(?:${forms})(?!\\d)` : forms, "g");
  const starts = number && v.length < MIN_EVERYWHERE ? CODE_STARTS : /^[A-Za-z0-9]/.test(v) ? WORD_STARTS : "";
  return new RegExp(`${starts}(?:${forms})${/[A-Za-z0-9]$/.test(v) ? "(?![A-Za-z0-9])" : ""}`, "gm");
}

const ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "\u00a0": "&nbsp;" };
const asHtml = (v: string, chars: RegExp): string => v.replace(chars, (c) => ENTITY[c]);

/**
 * The ways output spells a value: as it is; as HTML writes it, in text, in an
 * attribute (Chrome escapes `<` there from 138 on) or with every mark escaped;
 * URL-encoded, by a script or by a form; and each of these inside a JSON
 * string, or JSON inside one.
 */
function spellings(v: string): string[] {
  const url = encodeURIComponent(v);
  const plain = [
    v,
    asHtml(v, /[&<>\u00a0]/g), asHtml(v, /[&"\u00a0]/g), asHtml(v, /[&<>"\u00a0]/g), asHtml(v, /[&<>"'\u00a0]/g),
    url, url.replace(/%20/g, "+"), new URLSearchParams([["", v]]).toString().slice(1),
  ];
  const inJson = (x: string) => JSON.stringify(x).slice(1, -1);
  return [...new Set(plain.flatMap((x) => [x, inJson(x), inJson(inJson(x))]))].sort((a, b) => b.length - a.length);
}

export const isJson = (text: string): boolean => {
  if (!/^\s*[{[]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Any output with the page's sensitive values taken out: a long one (a card
 * number, however its digits are grouped, or a password) wherever it appears, a
 * shorter one wherever it stands as a word (`code 482913`), and a number under
 * six digits, too common to be sure of, only where it stands as a value:
 * `cvc=737`, `cvc 737`, `"737"`, a line of its own. "Room 737" stays, and so do
 * refs. A value of one or two characters is left alone. JSON stays JSON: a
 * number in it is hidden, as a string, only when the whole number is a value.
 * An address in the text loses its password and card fields too, whatever the
 * page holds now.
 */
export function sweepFieldValues(said: string, f: FieldValues): string {
  const text = withoutSelectedMark(hideUrlFields(said), f);
  // Longest first, so a value that ends another ("34" in "12 / 34") does not break it up.
  const values = [...new Set(f.secret.map((s) => s.trim()))].filter((v) => v.length >= 3).sort((a, b) => b.length - a.length);
  if (!values.length) return text;
  const patterns = values.flatMap((v) => {
    const digits = digitsOf(v);
    const own = sweepPattern(v, spellings(v).map(escapeRe).join("|"));
    return digits && digits.length >= CARD_MIN ? [new RegExp(`(?<!\\d)${digits.split("").join("(?:[\\s+-]|%20)?")}(?!\\d)`, "g"), own] : [own];
  });
  const sweep = (t: string) => patterns.reduce((out, re) => out.replace(re, HIDDEN_VALUE), t);
  if (!isJson(text)) return sweep(text);
  const numbers = new Set(values.map((v) => digitsOf(v) ?? v));
  return text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (t) => (t[0] === '"' ? sweep(t) : numbers.has(t) ? `"${HIDDEN_VALUE}"` : t));
}

/** HTML marks the chosen option; without the mark the list says nothing. */
function withoutSelectedMark(text: string, f: FieldValues): string {
  if (!f.choices.length || !/<option\b/i.test(text)) return text;
  const chosen = new Set(f.choices.flatMap((c) => c.chosen.flatMap((v) => [v, asHtml(v, /[&<>\u00a0]/g), asHtml(v, /[&"\u00a0]/g)])).map(squash));
  return text.replace(/(<option\b[^>]*?)\s+selected(?:=\\?"[^"\\]*\\?")?((?:\s[^>]*)?>)([^<]*)/gi, (all, head: string, tail: string, name: string) => {
    const value = /\svalue=\\?"([^"\\]*)/i.exec(head + tail)?.[1];
    return chosen.has(squash(name)) || (value !== undefined && chosen.has(squash(value))) ? head + tail + name : all;
  });
}

/** Does this text list a dropdown's options, and not only name one? */
function listsOptions(text: string, c: DropdownChoice): boolean {
  const said = squash(text);
  const others = c.options.filter((o) => o && !c.chosen.includes(o));
  return others.length > 0 && others.filter((o) => said.includes(squash(o))).length * 2 >= others.length;
}

/** A tree line of a role whose value a person typed or chose. The engine writes `- textbox "Name" [ref=e1]: value` (a diff adds a +, - or space before it), the built-in driver `textbox "Name" value="…" #e1`. */
const FIELD_LINE = /^[+-]?\s*(?:- )?(?:textbox|searchbox|combobox|spinbutton|textarea|Date|DateTime|InputTime|time|datetime)\b/i;
const TYPED_LINE = /^[+-]?\s*(?:- )?(?:textbox|searchbox|spinbutton)\b/;
/** Any role with a value of its own, such as an editable region. */
const VALUE_AT_END = /^(.*(?:\]|")): (.*)$/;
const VALUE_ATTR = /(\bvalue=)("(?:[^"\\]|\\.)*")/;
const HAS_REF = /\bref=e\d+\]|#e\d+$/;
const TREE_LINE = /^[+-]?\s*- \S/;
/** An option of a dropdown. Its name says what can be chosen, not what was. */
const OPTION_LINE = /^[+-]?\s*(?:- )?option\b/;
const LISTBOX_LINE = /^[+-]?\s*(?:- )?listbox\b/;
/** A diff's changed line, whose sign alone tells an option was picked or left. */
const DIFF_SIGN = /^[+-](?=\s*- )/;
/** What a diff prints around its tree lines. */
const DIFF_FRAME = /^(?:@@ |--- |\+\+\+ |\\ No newline|\d+ additions?,)/;

export const unquote = (s: string): string => {
  try {
    return JSON.parse(s);
  } catch {
    return s.slice(1, -1);
  }
};

/**
 * Snapshot text with sensitive field values taken out and the state kept: a
 * hidden value reads `[filled, hidden]`, and on a page with sensitive fields
 * an empty text field reads `[empty]`. Under a hidden field its text goes, and
 * so does which option is selected, while every option keeps its name, since
 * one missing name among its neighbours would tell the choice; above it, a cell or row named after its
 * content loses the value too. Refs are never rewritten, so a PIN of 1234
 * cannot break `[ref=e1234]`. Pure.
 */
export function hideFieldValues(text: string, f: FieldValues, o: HideOptions = {}): string {
  const hide = fieldValueHider(f, o);
  const isSecret = matcher(f.secret);
  const isChosen = matcher(f.choices.flatMap((c) => c.chosen));
  const out: string[] = [];
  // The lines above the current one, as indexes into `out`, by indent.
  let above: Array<{ indent: number; at: number }> = [];
  let hiding: number | null = null; // indent of the hidden field whose children these are
  let wrapped = false; // the last value was hidden and may run on to lines of its own
  const lines = text.split("\n");
  const engineTree = lines.some((l) => TREE_LINE.test(l));
  const parts = f.present || f.unread || f.dates.open.length || o.all ? datePartLines(lines, f.dates, o) : new Map<number, never>();
  for (const [i, raw] of lines.entries()) {
    let line = raw;
    // Lines of a hidden value that wrapped: everything up to the next line of the tree.
    if (wrapped && engineTree && !TREE_LINE.test(line) && !DIFF_FRAME.test(line) && lines.slice(i + 1).some((l) => l.trim())) continue;
    wrapped = false;
    // A diff's sign counts as the space it replaces; a tree line's own dash does not.
    const indent = /^(?:[+-](?=\s*- ))?\s*/.exec(line)![0].length;
    if (line.trim()) above = above.filter((a) => a.indent < indent);
    // The compact tree (-i) prints a select's options level with it.
    if (hiding !== null && line.trim() && indent <= hiding && !(indent === hiding && /^[+-]?\s*- option\b/.test(line))) hiding = null;
    const under = hiding !== null && !!line.trim();
    if (under) {
      // Inside a hidden field only what can be acted on stays; the rest is its value again, as text.
      if (!HAS_REF.test(line) || (OPTION_LINE.test(line) && DIFF_SIGN.test(line))) continue;
      // Which option is chosen is the value of a select.
      line = unselected(line);
    } else if (OPTION_LINE.test(line) && /\[[^\[\]]*\bselected\b[^\[\]]*\][^\[\]]*$/.test(line) && (o.all || isChosen(unquote(/"(?:[^"\\]|\\.)*"/.exec(line)?.[0] ?? '""')))) {
      // A list always open (a select with a size) has no value of its own: its chosen option is it.
      let at = out.length - 1;
      while (at >= 0 && !LISTBOX_LINE.test(out[at]) && (OPTION_LINE.test(out[at]) || !HAS_REF.test(out[at]))) at--;
      if (at >= 0 && LISTBOX_LINE.test(out[at])) {
        hiding = /^(?:[+-](?=\s*- ))?\s*/.exec(out[at])![0].length;
        out[at] = / #e\d+$/.test(out[at]) ? out[at].replace(/ (#e\d+)$/, ` value="${HIDDEN_VALUE}" $1`) : `${out[at]}: ${HIDDEN_VALUE}`;
        for (let j = out.length - 1; j > at; j--) {
          if (!OPTION_LINE.test(out[j])) continue;
          if (DIFF_SIGN.test(out[j])) out[j] = "";
          else out[j] = unselected(out[j]);
        }
        if (DIFF_SIGN.test(line)) continue;
        line = unselected(line);
      }
    }

    const field = FIELD_LINE.test(line);
    const attr = VALUE_ATTR.exec(line);
    const tail = attr ? null : VALUE_AT_END.exec(line);
    const value = attr ? unquote(attr[2]) : tail?.[2];
    const part = under ? undefined : parts.get(i);
    if (part === "empty" && f.present) {
      line = attr ? line.replace(/value="0"/, EMPTY_VALUE) : `${tail![1]}: ${EMPTY_VALUE}`;
    } else if (value !== undefined && value !== "" && part !== "shown" && part !== "empty" && (part === "hidden" || under || (field ? hide(value) : isSecret(value) || (o.all && /\beditable\b/.test(line))))) {
      line = attr ? line.replace(VALUE_ATTR, () => `value="${HIDDEN_VALUE}"`) : `${tail![1]}: ${HIDDEN_VALUE}`;
      if (hiding === null) hiding = indent;
      wrapped = true;
      const inName = value.trim().length >= 2 ? new RegExp(`(?<![\\w])${escapeRe(value.trim())}(?![\\w])`, "g") : null;
      const list = f.choices.find((c) => matcher(c.chosen)(value));
      const rename = (l: string) => (inName && !(list && listsOptions(l, list)) ? l.replace(/"(?:[^"\\]|\\.)*"/, (name) => name.replace(inName, HIDDEN_VALUE)) : l);
      for (const a of above) out[a.at] = rename(out[a.at]);
      // An editable region is named after its own text.
      if (!field) line = rename(line);
    } else if (!value && f.present && TYPED_LINE.test(line)) {
      line = / #e\d+$/.test(line) ? line.replace(/ (#e\d+)$/, ` ${EMPTY_VALUE} $1`) : `${line}: ${EMPTY_VALUE}`;
    }
    out.push(line);
    if (line.trim()) above.push({ indent, at: out.length - 1 });
  }
  return sweepFieldValues(out.join("\n"), f);
}

/** An option's line without the flag that says it is the chosen one. */
function unselected(line: string): string {
  return line.replace(/ ?\[([^\[\]]*)\](?=[^\[\]]*$)/, (_m, flags: string) => {
    const kept = flags.split(/, ?/).filter((x) => !/^selected\b/.test(x));
    return kept.length ? ` [${kept.join(flags.includes(", ") ? ", " : ",")}]` : "";
  });
}

/** Every string of a JSON document rewritten, by the key that holds it. */
export function mapJsonStrings(json: string, f: (value: string, key?: string) => string): string | null {
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return f(v, key);
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  try {
    return JSON.stringify(walk(JSON.parse(json)));
  } catch {
    return null;
  }
}

/**
 * The engine's snapshot or diff output, plain text or its `--json` envelope,
 * with field values taken out of the tree text inside it.
 */
export function hideFieldValuesInOutput(stdout: string, f: FieldValues, o: HideOptions = {}): string {
  const json = stdout.trim().startsWith("{")
    ? mapJsonStrings(stdout, (v, key) =>
      /^(snapshot[12]?|text|diff)$/.test(key ?? "") ? hideFieldValues(v, f, o)
        : sweepFieldValues(v, f))
    : null;
  return json === null ? hideFieldValues(stdout, f, o) : json + "\n";
}
