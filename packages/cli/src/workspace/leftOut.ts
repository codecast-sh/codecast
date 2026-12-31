// Which settings a copied setup file leaves out: the names a project lists in
// .codecast/leave-out. This is the one place that
// decides, and every way a setup file reaches another tree goes through it:
// new, warm and healed worktrees (copy.ts), the fallback worktree
// (worktreeLegacy.ts), cloud starts (cloud/transfer.ts), moves
// (remote/session-move.ts), laptop copies (cloud/liveSync.ts), landing places
// (workflow/landCopies.ts) and the home mirror (cloud/mirror/projectTrim.ts). A sync,
// a snapshot and `cast run` compare or carry files whole, so under a list they
// leave the setup files on each machine (setupPathsStay, cloud/syncScope.ts).
// leftOut.guard.test.ts holds the map of those ways.
//
// The copy names what it leaves out, never a value. A listed name the file
// does not have changes nothing, and without a list no file is even opened.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { namedCopyEntries, SETUP_COPY_FALLBACK } from "./copyFiles.js";

/** One name a line, `#` starts a comment. Its own file, since a cast from before it refuses a workspace.toml with a key it does not know. */
export const LEAVE_OUT_FILE = ".codecast/leave-out";

/** The main checkout of a linked worktree: its list holds on a branch that does not have it yet. */
function mainCheckout(root: string): string | undefined {
  let link: string;
  try { link = fs.readFileSync(path.join(root, ".git"), "utf8"); } catch { return undefined; }
  return /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/.exec(link)?.[1];
}

function listedIn(root: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, LEAVE_OUT_FILE), "utf8");
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
    throw err;
  }
  const names: string[] = [];
  text.replace(/^\uFEFF/, "").split("\n").forEach((raw, i) => {
    const name = raw.replace(/#.*/, "").trim();
    if (!name) return;
    // Named by its line alone: it may be a whole setting, pasted with its value.
    if (!/^[A-Za-z_][\w.-]*$/.test(name)) throw new Error(`${LEAVE_OUT_FILE} line ${i + 1} is not the name of a setting`);
    names.push(name);
  });
  return names;
}

/** The names left out of what is copied from `root`. Throws when a list is there and cannot be read. */
export function leftOutNames(root: string): string[] {
  const main = mainCheckout(root);
  return [...new Set([...listedIn(root), ...(main ? listedIn(main) : [])])];
}

const NOTICE = "Left out of this copy by the project's setup: ";
const NOTICE_END = ". Ask for one by name with cast vault request.";
const NOTICE_RE = /^(?:#|\/\/) Left out of this copy by the project's setup: ([A-Za-z_][\w.-]*(?:, [A-Za-z_][\w.-]*)*)\. Ask for one by name with cast vault request\.\r?\n/;

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oneOf = (names: readonly string[]) => `(${names.map(escaped).join("|")})`;
/** A setting on a line of its own, commented out or not. */
const assignment = (names: readonly string[]) => new RegExp(`^(\\s*)((?:#|//)\\s*)?(?:(?:export|set)\\s+)?(["']?)${oneOf(names)}\\3\\s*([=:])\\s*(.*)$`);
/** `- PAY_KEY=value`, a compose file's list form, quoted or not. */
const listItem = (names: readonly string[]) => new RegExp(`^(\\s*)(?:#\\s*)?-\\s+["']?${oneOf(names)}\\s*=`);
/** `export A=1 PAY_KEY=value`: the words after export, when every one is a plain name or setting. */
const WORD = String.raw`\s+[A-Za-z_]\w*(?:=(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\;&|<>()\x60#])*)?`;
const EXPORTS = new RegExp(`^(\\s*export)((?:${WORD})+)\\s*$`);
/** A listed name as a word of its own; what may touch it in front is a one-letter flag (-DPAY_KEY), an escape in a string (\\n) or a URL (%26). */
const named = (names: readonly string[]) => new RegExp(`(?:(?<!\\w)|(?<=(?:^|[^\\w-])-\\w|\\\\[nrt]|%[0-9A-Fa-f]{2}))${oneOf(names)}(?!\\w)`, "g");
/** `//host/:_authToken=` in an .npmrc is a setting. */
const COMMENT = /^\s*(?:#|\/\/(?![\w.:-]+\/\S*=))/;

/** Whether a line is clearly something of its own: a setting, a section, a comment, a bracket or a document mark. Any other may belong to the value above it. */
function standsAlone(raw: string): boolean {
  const line = raw.trim();
  // `name=` with nothing after it is also how base64 ends; that has both cases, or a length by fours.
  if (/^[\w+/-]+=+$/.test(line)) return /^(?:[A-Z][A-Z\d_-]*|[a-z][a-z\d_-]*)=$/.test(line) && (/[_-]/.test(line) || line.length % 4 !== 0);
  return /^(?:[#;]|\/\/(?=\s|.*[\s:])|\[{1,2}[A-Za-z][^\][]*\]{1,2}$|[[\](){}]+[,;]*$|---$)/.test(line)
    || /^(?:-\s+)?(?:(?:export|set|const|let|var)\s+)?["']?[\w.-]+["']?\s*(?:[-+?:]?=|:(?:\s|$))/.test(line);
}

/** Whether the next line with something on it may be a value, or the rest of one, that belongs to what ends at `at`. */
function bareNext(lines: string[], at: number, own: (line: string) => boolean = standsAlone): boolean {
  const next = lines.slice(at + 1).find((l) => l.trim());
  return !!next && !own(next);
}

/** A line that sets something else, and what it is set to. */
const TAKES = /^\s*(?:-\s+)?(?:(?:export|set|const|let|var|ENV)\s+)?(?:["']?[\w.-]+["']?|\/\/[\w.:-]+\/\S*?)\s*[?:]?[=:]\s*(.*?)[\s,;]*$/;
/** One quoted string or one word, `Bearer $NAME` included. */
const ONE_VALUE = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|(?:(?:Bearer|Basic|Token)\s+)?[^\s"'`]+)$/i;
/** A comparison has the value on its other side. */
const COMPARES = /^[=~]|[=!<>]=|=~|\s=|=\s|\s-(?:eq|ne)\s|\bcase\s/;
/** What after a reference gives it a value. */
const GIVEN = /^[\s"'\])}]*(?:[^\w\s]{0,2}=|:\s)/;

/**
 * Whether the name at `at` surely has no value beside it: `$NAME` or `${NAME}` that another setting takes over whole. Every
 * other place counts as one, a comparison and a command too, so a spelling nobody thought of holds the file back.
 */
function carriesNothing(line: string, at: number, name: string): boolean {
  const [before, after] = [line.slice(0, at), line.slice(at + name.length)];
  const past = before.endsWith("${") && after.startsWith("}") ? after.slice(1) : before.endsWith("$") ? after : null;
  const value = TAKES.exec(line)?.[1];
  return past !== null && !GIVEN.test(past) && !!value && ONE_VALUE.test(value) && !COMPARES.test(value);
}

/** The listed names in `text` that may have a value beside them, each with the index of its line. */
const mayCarry = (text: string, names: readonly string[]): Array<{ name: string; line: number }> =>
  text.split("\n").flatMap((line, i) => [...line.matchAll(named(names))].filter((m) => !carriesNothing(line, m.index, m[1]!)).map((m) => ({ name: m[1]!, line: i })));

/** `text` with the ways to write a letter by its number read. */
const unescaped = (text: string) => text.replace(/\\+(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2}))|%([\da-f]{2})/gi, (all, ...hex) => {
  const code = parseInt(hex.slice(0, 4).find(Boolean), 16);
  return code > 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
/** The listed names `text` has only when read that way. */
function disguised(text: string, names: readonly string[]): string[] {
  const read = unescaped(text);
  return read === text ? [] : names.filter((n) => read.split(n).length > text.split(n).length);
}

/** Where `quote` closes in `text` from `from` on, past escaped ones, or -1. */
function closing(text: string, quote: string, from = 0): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\" && quote !== "'") i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/** Whether a value opens something it does not close: a key block, a quote, a bracket, a command, a here-document or an unfinished sum. Nobody can say then where it ends. */
function leavesOpen(value: string): boolean {
  if (value.lastIndexOf("-----BEGIN ") > value.lastIndexOf("-----END ")) return true;
  const open: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "\\") i++;
    else if (c === "#" && (i === 0 || /\s/.test(value[i - 1]!))) { const end = value.indexOf("\n", i); if (end < 0) return open.length > 0; i = end; }
    else if (`"'\``.includes(c)) {
      const end = closing(value, c, i + 1);
      if (end < 0) return true;
      const inside = value.slice(i + 1, end);
      if (c === '"' && /\$\(|`/.test(inside) && (/<<|\n/.test(inside) || leavesOpen(inside))) return true;
      i = end;
    }
    else if (value.startsWith("<<", i)) return true;
    else if ("([{".includes(c)) open.push(c);
    else if (")]}".includes(c) && open.at(-1) === "([{"[")]}".indexOf(c)]) open.pop();
  }
  return open.length > 0 || /[+|&^]\s*$/.test(value);
}

const depth = (line: string) => line.search(/\S/);
const says = (line: string) => !!line.trim() && !COMMENT.test(line);

/** The last of the lines after `at` that stand deeper than `indent`, with the blank ones and comments between them. */
function deeper(lines: string[], at: number, indent: number): number {
  let end = at;
  for (let i = at + 1; i < lines.length && (!says(lines[i]!) || depth(lines[i]!) > indent); i++) if (lines[i]!.trim() && depth(lines[i]!) > indent) end = i;
  return end;
}

/** `lines` as they read once the comment that starts at `at` is taken as text: its marks blank, and the file ending where it ends. */
function uncommented(lines: string[], at: number): string[] {
  let end = at;
  while (end < lines.length && COMMENT.test(lines[end]!)) end++;
  return lines.slice(0, end).map((l, i) => (i < at ? l : l.replace(COMMENT, (mark) => " ".repeat(mark.length))));
}

/** The last line of the value that starts at `at`, which may be quoted or continued over several, or a YAML block or list; null when it has no sure end. */
function valueEnd(lines: string[], at: number, indent: number, sep: string, value: string): number | null {
  let end = at;
  const quote = /^["'`]/.exec(value)?.[0];
  if (quote && closing(value, quote, 1) < 0) {
    do { end++; } while (end < lines.length && closing(lines[end]!, quote) < 0);
    if (end >= lines.length) return null;
  }
  while (end + 1 < lines.length && /\\\r?$/.test(lines[end]!)) end++;
  const block = sep === ":" && /^[|>]/.test(value);
  if (!block && leavesOpen([value, ...lines.slice(at + 1, end + 1)].join("\n"))) return null;
  if (sep === "=") return lines[end + 1]?.trim() && depth(lines[end + 1]!) > indent ? null : end;
  end = deeper(lines, end, indent);
  // An alias: the value stands where its anchor is.
  if (!block && !quote && /(?:^|[\s[{,:])\*[\w-]/.test([value, ...lines.slice(at + 1, end + 1)].join("\n"))) return null;
  // Nothing but an anchor, a tag or a comment on the line: a list may follow at the same depth.
  if (/^(?:[&!]\S*\s*)*(?:#.*)?$/.test(value.trim())) {
    for (let i = end + 1; i < lines.length && (!says(lines[i]!) || (depth(lines[i]!) === indent && /^\s*-(?:\s|$)/.test(lines[i]!))); i++) {
      if (says(lines[i]!)) i = end = deeper(lines, i, indent);
    }
  }
  return end;
}

/** Delete listed keys at any depth of parsed JSON; the names found. */
function dropKeys(node: unknown, names: ReadonlySet<string>, found: Set<string>): void {
  if (!node || typeof node !== "object") return;
  for (const key of Object.keys(node)) {
    if (!Array.isArray(node) && names.has(key)) { found.add(key); delete (node as Record<string, unknown>)[key]; }
    else dropKeys((node as Record<string, unknown>)[key], names, found);
  }
}

/** Parsed JSON as lines of its own, for what is still in it: each text another key takes over, and every key and text of a list alone. */
function jsonLines(node: unknown): string[] {
  if (typeof node === "string") return [JSON.stringify(node)];
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(jsonLines);
  return Object.entries(node).flatMap(([key, value]) => [JSON.stringify(key), ...(typeof value === "string" ? [`key: ${JSON.stringify(value)}`] : jsonLines(value))]);
}

const HELD = "has a name on the leave-out list where its value cannot be taken out safely";

/** `held`: why the file goes nowhere, by line and without the name or the value; `bytes` is null then. `left`: the listed settings the file had. */
export type Trimmed = { bytes: Buffer; left: string[]; held?: undefined } | { bytes: null; left: string[]; held: string };

/**
 * `bytes` without the listed settings: the same buffer when it had none, and no buffer at all when one is written in a way
 * that cannot be taken out safely. A copy never holds a listed value on a guess.
 */
export function withoutNames(rel: string, bytes: Buffer, names: readonly string[]): Trimmed {
  // The list has the names itself, and both files are git's to carry.
  if (!names.length || [LEAVE_OUT_FILE, ".codecast/workspace.toml"].includes(rel.split(path.sep).join("/"))) return { bytes, left: [] };
  const text = bytes.toString("utf8");
  if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) {
    const swapped = (n: string) => Buffer.from(n, "utf16le").swap16();
    const left = names.filter((n) => bytes.includes(n) || bytes.includes(Buffer.from(n, "utf16le")) || bytes.includes(swapped(n)));
    return left.length ? { bytes: null, left, held: "it is not plain text and holds a name on the leave-out list" } : { bytes, left };
  }
  if (!names.some((n) => text.includes(n)) && !disguised(text, names).length) return { bytes, left: [] };
  const { text: rest, body, lines, found, open } = trimText(rel, text, names);
  const still = mayCarry(body, names);
  const hidden = disguised(body, names);
  if (still.length || open || hidden.length) {
    const line = Math.min(open ?? Infinity, lines && still.length ? lines[still[0]!.line]! : Infinity);
    return { bytes: null, left: [...new Set([...found, ...still.map((m) => m.name), ...hidden])], held: `${line < Infinity ? `line ${line}` : "it"} ${HELD}` };
  }
  return { bytes: found.size ? Buffer.from(rest) : bytes, left: [...found] };
}

/**
 * `body` is the text without the note that heads it, and `lines` where each of its lines stands in the file (none for JSON,
 * which is written anew). `open`: the first line with a listed value that has no sure end.
 */
function trimText(rel: string, text: string, names: readonly string[]): { text: string; body: string; lines?: number[]; found: Set<string>; open?: number } {
  const found = new Set<string>();
  if (/^\s*[{[]/.test(text)) {
    let json: unknown;
    try { json = JSON.parse(text); } catch { /* not plain JSON: read by line below */ }
    if (json !== undefined) {
      dropKeys(json, new Set(names), found);
      const indent = /^[{[]\r?\n([ \t]+)/.exec(text.trimStart())?.[1] ?? "";
      const body = found.size ? JSON.stringify(json, null, indent) + (text.endsWith("\n") ? "\n" : "") : text;
      return { text: body, body: jsonLines(json).join("\n"), found };
    }
  }
  // The note of an earlier copy heads the file, after a byte order mark and the line that names its interpreter.
  const [lead] = /^\uFEFF?(?:#![^\n]*\n)?/.exec(text)!;
  const before = NOTICE_RE.exec(text.slice(lead.length));
  const noteLine = before ? lead.split("\n").length - 1 : -1;
  const lines = text.split("\n");
  const kept: string[] = [];
  const at: number[] = [];
  const keep = (line: string, i: number) => { kept.push(line); at.push(i + 1); };
  const [own, item] = [assignment(names), listItem(names)];
  let open: number | undefined;
  // A value with no letter or digit in it is as good as none: it may stand on the next line.
  const empty = (value: string, from: number, end: number) => !/[^\W_]/.test([value, ...lines.slice(from + 1, end + 1)].join(""));
  const bare = (value: string, from: number, end: number) => bareNext(lines, end, empty(value, from, end) ? (l) => standsAlone(l) && !COMMENT.test(l) && /\w/.test(l) : standsAlone);
  const any = named(names);
  /** The last line of the comment that goes on after `at`: words, not a setting that is commented out. Under a setting only a word by itself, which may be an older value. */
  const remark = (at: number, under = false) => {
    let end = at;
    const goesOn = (words: string) => /[^\W_]/.test(words) && !standsAlone(words) && !(under && /\s/.test(words.trim()));
    while (COMMENT.test(lines[end + 1] ?? "") && goesOn(lines[end + 1]!.replace(COMMENT, ""))) end++;
    return end;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    if (i === noteLine) continue;
    const words = EXPORTS.exec(line);
    if (words) {
      const all = words[2]!.match(new RegExp(WORD, "g"))!;
      const listed = all.filter((w) => names.includes(w.trim().split("=")[0]!));
      // A word without = after a listed one may be its value, or the rest of it.
      if (listed.length && all.slice(all.indexOf(listed[0]!) + 1).some((w) => !w.includes("=")) || listed.length && bare(listed.at(-1)!.replace(/^[^=]*/, ""), i, i)) open ??= i + 1;
      for (const w of listed) found.add(w.trim().split("=")[0]!);
      if (!listed.length) keep(lines[i]!, i);
      else if (listed.length < all.length) keep(words[1] + all.filter((w) => !listed.includes(w)).join("") + lines[i]!.slice(line.length), i);
      continue;
    }
    const entry = item.exec(line);
    if (entry) {
      found.add(entry[2]!);
      // A value that runs on stands deeper than its dash.
      const as = COMMENT.test(line) ? uncommented(lines, i) : lines;
      const end = deeper(as, i, depth(as[i]!));
      const more = line.slice(entry[0].length);
      // Another entry at the same dash is its own.
      const next = (l: string) => depth(l) === depth(line) && /^\s*-\s/.test(l) || standsAlone(l);
      if (leavesOpen([line.replace(/^[\s#]*-\s+/, ""), ...as.slice(i + 1, end + 1)].join("\n")) || (empty(more, i, end) ? bare(more, i, end) : bareNext(lines, end, next))) open ??= i + 1;
      i = end;
      continue;
    }
    const m = own.exec(line);
    if (!m) {
      const listed = [...line.matchAll(any)].map((n) => n[1]!);
      if (!listed.length || !COMMENT.test(line)) { keep(lines[i]!, i); continue; }
      // A comment goes whole. One that is the name alone, or ends in a colon, heads whatever stands below it.
      for (const name of listed) found.add(name);
      const words = line.replace(COMMENT, "").trim();
      const end = remark(i);
      if ((/:\W*$/.test(words) || !/[^\W_]/.test(words.replace(any, ""))) && bareNext(lines, end)) open ??= i + 1;
      i = end;
      continue;
    }
    found.add(m[4]!);
    const as = m[2] ? uncommented(lines, i) : lines;
    const end = valueEnd(as, i, depth(as[i]!), m[5]!, m[6]!);
    const last = end === null ? null : remark(end, !m[2]);
    if (last === null || bare(m[6]!, i, last)) open ??= i + 1;
    else i = last;
  }
  const rest = kept.join("\n");
  if (!found.size) return { text, body: rest, lines: at, found, open };
  // A copy of a copy keeps one note, with what each step left out.
  const mark = /\.(?:jsonc|json5|[cm]?[jt]s)$/.test(rel) ? "//" : "#";
  const note = `${mark} ${NOTICE}${[...new Set([...(before?.[1]!.split(", ") ?? []), ...found])].join(", ")}${NOTICE_END}\n`;
  const head = rest.startsWith(lead) ? lead : "";
  return { text: head + note + rest.slice(head.length), body: rest, lines: at, found, open };
}

/** A setup file that is copied nowhere, since a listed setting cannot be taken out of it. The message names the file and why. */
export class HeldBack extends Error {
  constructor(readonly file: string, readonly why: string) {
    super(`${file} is not copied: ${why}`);
  }
}

/** `file` as a copy of `rel` may hold it, or null when nothing is left out and the file can be copied as it is. Throws HeldBack. */
export function trimmedCopy(file: string, rel: string, names: readonly string[]): Buffer | null {
  if (!names.length) return null;
  const { bytes, left, held } = withoutNames(rel, fs.readFileSync(file), names);
  if (held !== undefined) throw new HeldBack(rel, held);
  return left.length ? bytes : null;
}

/** Copy `file` to `dest`, where nothing may be yet, without the settings in `names`. Throws HeldBack. */
export function copyNew(file: string, dest: string, rel: string, names: readonly string[], mode = 0): void {
  const trimmed = trimmedCopy(file, rel, names);
  if (trimmed) fs.writeFileSync(dest, trimmed, { flag: "wx", mode: fs.statSync(file).mode & 0o777 });
  else fs.copyFileSync(file, dest, mode | fs.constants.COPYFILE_EXCL);
}

/** Hand `send` the file to carry for `file`: itself, or for as long as `send` runs a trimmed copy of the same name and mode. */
export function sendTrimmed(file: string, rel: string, names: readonly string[], send: (from: string) => void): void {
  const trimmed = trimmedCopy(file, rel, names);
  if (!trimmed) return send(file);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-setup-copy-"));
  try {
    const from = path.join(stage, path.basename(rel));
    const { mode, atime, mtime } = fs.statSync(file);
    fs.writeFileSync(from, trimmed, { mode: mode & 0o777 });
    fs.utimesSync(from, atime, mtime);
    send(from);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** The regular files a copy of `entries` holds, links followed as the copy does. */
function copiedFiles(root: string, entries: readonly string[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const visit = (rel: string): void => {
    const at = path.join(root, rel);
    const stat = fs.statSync(at, { throwIfNoEntry: false });
    if (stat?.isFile()) files.push(rel);
    if (!stat?.isDirectory() || seen.has(fs.realpathSync(at))) return;
    seen.add(fs.realpathSync(at));
    for (const child of fs.readdirSync(at)) visit(`${rel}/${child}`);
  };
  for (const rel of entries) visit(rel);
  return files;
}

/**
 * What the list did for a worktree, read from its files as they are: a tree made before the list, or by an older cast, may
 * hold them whole. A number, no names, and each setup file that was not copied with why. Null when `from` has no list.
 */
export function leaveOutLine(from: string, tree: string, entries: readonly string[]): string | null {
  const names = leftOutNames(from);
  if (!names.length) return null;
  const read = (root: string) => copiedFiles(root, entries).map((rel) => ({ rel, ...withoutNames(rel, fs.readFileSync(path.join(root, rel)), names) }));
  const source = read(from);
  const still = new Set(read(tree).flatMap((f) => f.left));
  const out = new Set(source.flatMap((f) => f.left).filter((name) => !still.has(name))).size;
  const held = source.filter((f) => f.held !== undefined && !fs.existsSync(path.join(tree, f.rel))).map((f) => `; ${new HeldBack(f.rel, f.held!).message}`).join("");
  const count = (n: number) => `${n} ${n === 1 ? "entry" : "entries"}`;
  return (still.size
    ? `leave-out list: NOT fully applied, ${count(still.size)} on it still in this worktree's setup files (${out} left out)`
    : `leave-out list: applied, ${count(out)} left out of the setup files`) + held;
}

/** The files and folders a project sets a tree up with, and the usual .env files: what a list keeps from being carried whole. */
export const setupEntries = (root: string): string[] =>
  [...new Set([...namedCopyEntries(root), ...SETUP_COPY_FALLBACK].map((p) => p.replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean))];

/** Whether a snapshot that may be pushed leaves an untracked file out for the list. Never without a list; one that cannot be read counts as one. */
export function setupFilesStay(root: string): (rel: string) => boolean {
  let listed = true;
  try { listed = leftOutNames(root).length > 0; } catch { /* there is a list */ }
  if (!listed) return () => false;
  const entries = setupEntries(root);
  return (rel) => entries.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/**
 * The setup files that a move, `cast run` and a folder copied whole leave out under a list, relative to `root`: git
 * carries a tracked one, so only the others. A folder with tracked files in it gives its untracked files one by one.
 * Both directions leave them out, or a trimmed copy would come home over the whole file.
 */
export function setupPathsStay(root: string): string[] {
  if (!leftOutNames(root).length) return [];
  const r = spawnSync("git", ["-C", root, "--literal-pathspecs", "ls-files", "-z", "--", ...setupEntries(root)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const tracked = r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
  return setupEntries(root).flatMap((p) => tracked.some((f) => f === p || f.startsWith(`${p}/`)) ? copiedFiles(root, [p]).filter((f) => !tracked.includes(f)) : [p]);
}

/** The same as pathspecs for a snapshot's `exclude`. */
export const setupExcludes = (root: string): string[] => setupPathsStay(root).map((p) => p.replace(/[[*?\\]/g, "\\$&"));
