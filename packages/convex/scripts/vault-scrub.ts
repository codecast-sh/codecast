#!/usr/bin/env bun
// Find Vault values in messages codecast already stored, in your own
// sessions. The daemon redacts what it syncs; this is for text that synced
// while it had no Vault list. It only reads: neither this script nor the
// routes it calls (convex/storedRedaction.ts) can change a stored row. The one
// line it can leave is the Vault's own log entry the first time a value
// reaches this account, as for a daemon.
//
//   bun packages/convex/scripts/vault-scrub.ts --session jx7abcd[,jx7efgh] --since 2026-12-23T13:34:00Z
//   … --item name[,name]   only these Vault items (default: every item you can read)
//   … --passages           with --item: also every passage of 40 characters or more those items share with a message
//   … --json               the report as JSON
//
// An item is named for every value of it a text holds, so two items that share
// one are both named. With --passages, a match that needs two pieces of a long
// file to have been one text is listed apart, as possible.
//
// It prints item names, sessions and lines, never a value, and sends the
// server none. The search is the daemon's own matcher, which knows a file only
// whole or in the fixed pieces of redactionValuesOf, so a quote of part of one
// takes --passages. Beside the messages it reads the rows that copy their
// text, and lists apart what a session's decision cards, comments, commits,
// workflow runs and outside events hold. It does not look at published pages,
// docs, tasks, plans, triggers, recorded decisions, chat, notifications,
// pictures, a value cut short in a preview, or the transcript files on each
// machine: lib/storedText.ts names every table. A fork holds its own copies of
// the messages: name it as a session of its own.
import { parseArgs } from "node:util";
import { KnownValueStore, buildMatcher, type KnownValue } from "../../cli/src/knownValueRedaction";
import { COPY_TABLES, linksOf, reportOnly, type Span, type StoredTable, type TextPath } from "../convex/lib/storedText";

export type Post = (route: string, body: Record<string, unknown>) => Promise<any>;
type Found = { table: StoredTable; id: string; line?: number; path: TextPath; spans: Span[] };
/** `elsewhere`: found in rows that are their owner's (a decision card, a comment). `others`: rows not read, another person's own. `link`: the session's share link, and how many people opened one signed in. */
export type SessionReport = { session: string; conversation_id: string; link: { on: boolean; opened_by: number }; found: Found[]; elsewhere: Found[]; others: number };

/** A file's rule lines and separators ("-----", 64 spaces) are pieces of its text too, and finding those everywhere would say nothing. Never an item's only value. */
const isSeparator = (v: KnownValue, all: KnownValue[]) => !/[\p{L}\p{N}]/u.test(v.value) && new Set(v.value).size < 4 && all.some((o) => o.name === v.name && o.value !== v.value);

export type Finder = (text: string) => Span[];

/** The Vault's values as the daemon prepares them for its matcher (a password inside a URL is one of its own), with none of this machine's own credentials. */
const prepared = (values: KnownValue[]) =>
  new KnownValueStore({ home: "/dev/null", configDir: "/dev/null", env: () => ({}), vault: { values: () => values, refresh: async () => false } }).collect();

/**
 * Where each value sits in a text, in every form the daemon's matcher knows it
 * by. The daemon needs one marker for a stretch of text; a report needs every
 * item that holds it, so each item is matched on its own.
 */
export function finderFor(values: KnownValue[]): Finder {
  const wanted = prepared(values.filter((v) => !isSeparator(v, values)));
  const matched = (vs: KnownValue[]) => [...buildMatcher(vs).buckets.values()].flat().map((e) => e.value);
  // What the daemon matches at all, judged over every item together, as it judges it.
  const known = new Set(matched(wanted));
  const byStart = new Map<string, { value: string; name: string }[]>();
  for (const [name = "", own] of Map.groupBy(wanted, (v) => v.name)) for (const value of new Set(matched(own))) {
    if (!known.has(value)) continue;
    const start = value.slice(0, 4);
    byStart.set(start, [...(byStart.get(start) ?? []), { value, name }]);
  }
  for (const list of byStart.values()) list.sort((a, b) => b.value.length - a.value.length);
  return (text) => {
    const spans: Span[] = [];
    const past = new Map<string, number>();
    for (let i = 0; i + 4 <= text.length; i++) for (const { value, name } of byStart.get(text.slice(i, i + 4)) ?? []) {
      if (i < (past.get(name) ?? 0) || !text.startsWith(value, i)) continue;
      spans.push({ start: i, end: i + value.length, name });
      past.set(name, i + value.length);
    }
    return spans;
  };
}

const PASSAGE_MIN = 40;
/** How long the feed cuts a long file's pieces (SECRET_REDACTION_CHUNK in packages/shared/contracts/secrets.ts). */
const PIECE = 64;
/** In a text that quotes a passage, a whole line of the item counts from this length. */
const LINE_MIN = 8;
const varied = (s: string, least: number) => new Set(s).size >= least;

/** A text as written, and as a JSON string writes it, once and twice over: a tool call's words are JSON. */
function formsOf(text: string): string[] {
  const once = JSON.stringify(text).slice(1, -1);
  return [text, once, JSON.stringify(once).slice(1, -1)];
}

/**
 * Every passage of an item in a text, PASSAGE_MIN characters or more. The feed
 * sends a long file in pieces of one length, each different one once and the
 * last reaching back over the one before it, and does not say which followed
 * which or in what version (redactionValuesOf). So what one value holds is
 * sure, and what runs from the end of one piece into the start of another is
 * `possible`, whichever two they are.
 */
export function passageFinder(name: string, values: string[]): Finder {
  const stretches = new Set<string>();
  for (const form of values.flatMap(formsOf)) for (let i = 0; i + PASSAGE_MIN <= form.length; i++) stretches.add(form.slice(i, i + PASSAGE_MIN));

  const pieces = [...new Set(values.filter((v) => v.length === PIECE))];
  // Every beginning of a piece and every end of one, in each form.
  const heads = new Set<string>();
  const tails = new Set<string>();
  const addHead = (text: string) => { for (const form of formsOf(text)) for (let n = 1; n <= form.length; n++) heads.add(form.slice(0, n)); };
  for (const piece of pieces) {
    addHead(piece);
    for (const form of formsOf(piece)) for (let n = 1; n <= form.length; n++) tails.add(form.slice(-n));
  }
  // The last piece goes on from the one before it only after what the two share.
  const ends = new Set(pieces.flatMap((p) => Array.from({ length: PIECE - 1 }, (_, n) => p.slice(-(n + 1)))));
  for (const piece of pieces) for (let over = 1; over < PIECE; over++) if (ends.has(piece.slice(0, over))) addHead(piece.slice(over));
  const HALF = PASSAGE_MIN / 2;

  // A piece's first and last line may be cut short, so only those between are surely whole.
  const whole = values.flatMap((v) => (v.length === PIECE ? v.split("\n").slice(1, -1) : v.split("\n")));
  const cut = pieces.flatMap((p, i) => [...p.split("\n"), ...(i ? (pieces[i - 1] + p).split("\n") : [])]);
  const linesOf = (lines: string[]) => finderFor([...new Set(lines.map((l) => l.trim()))].filter((l) => l.length >= LINE_MIN).map((value) => ({ value, name })));
  const [wholeLines, cutLines] = [linesOf(whole), linesOf(cut)];
  const possibly = (s: Span): Span => ({ ...s, possible: true });

  return (text) => {
    const spans: Span[] = [];
    const take = (from: number, to: number, possible: boolean) => {
      const words = text.slice(from, to);
      if (!varied(words, 8)) return;
      const start = from + (words.length - words.trimStart().length);
      const span = { name, start, end: start + words.trim().length };
      spans.push(possible ? possibly(span) : span);
    };
    for (let i = 0; i + PASSAGE_MIN <= text.length; i++) {
      const from = i;
      while (i + PASSAGE_MIN <= text.length && stretches.has(text.slice(i, i + PASSAGE_MIN))) i++;
      if (i > from) take(from, i - 1 + PASSAGE_MIN, false);
    }
    // One side of a join within a passage is at least half of it.
    if (pieces.length) for (let at = 1; at < text.length; at++) {
      if (!(at >= HALF && tails.has(text.slice(at - HALF, at))) && !(at + HALF <= text.length && heads.has(text.slice(at, at + HALF)))) continue;
      let before = 0;
      while (before < at && tails.has(text.slice(at - before - 1, at))) before++;
      let after = 0;
      while (at + after < text.length && heads.has(text.slice(at, at + after + 1))) after++;
      if (before && after && before + after >= PASSAGE_MIN) take(at - before, at + after, true);
    }
    if (!spans.length) return [];
    // A line counts only beside a passage, so it is no surer than the passages are.
    const sure = spans.some((s) => !s.possible) ? wholeLines(text) : wholeLines(text).map(possibly);
    return mergeSpans([...spans, ...sure, ...cutLines(text).map(possibly)]);
  };
}

/** Each item's spans in order, its overlapping and touching ones as one. Two items' may overlap: both are named. What is only possible stays apart from what is sure, and goes where that covers it. */
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  const last = new Map<string, Span>();
  for (const s of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const key = `${s.possible ? "?" : "="}${s.name}`;
    const own = last.get(key);
    if (own && s.start <= own.end) {
      own.end = Math.max(own.end, s.end);
      continue;
    }
    const next = { ...s };
    out.push(next);
    last.set(key, next);
  }
  return out.filter((s) => !s.possible || !out.some((o) => !o.possible && o.name === s.name && o.start <= s.start && o.end >= s.end));
}

async function ask(post: Post, route: string, body: Record<string, unknown>): Promise<any> {
  const res = await post(route, body);
  if (!res || res.error) throw new Error(`${route}: ${res?.error ?? "no answer"}`);
  return res;
}

export async function scanSession(post: Post, find: Finder, session: string, since?: number): Promise<SessionReport> {
  const found: Found[] = [];
  const elsewhere: Found[] = [];
  let others = 0;
  const take = (table: StoredTable, rows: any[]) => {
    for (const row of rows) for (const { path, text } of row.texts) {
      const spans = find(text);
      if (spans.length) (reportOnly(table) ? elsewhere : found).push({ table, id: row.id, line: row.line, path, spans });
    }
  };
  let page: any;
  do {
    page = await ask(post, "/cli/vault/stored/messagePage", { session: page?.conversation_id ?? session, since, after: page?.cursor, next_line: page?.next_line });
    take("messages", page.rows);
  } while (page.cursor);
  const link = { on: false, opened_by: 0 };
  let next: string | undefined;
  do {
    const part = await ask(post, "/cli/vault/stored/linkPage", { session: page.conversation_id, cursor: next });
    link.on = part.on;
    link.opened_by += part.opened;
    next = part.cursor;
  } while (next);
  for (const table of COPY_TABLES) {
    const seen = new Set<string>();
    for (const tie of linksOf(table).keys()) {
      let cursor: string | undefined;
      do {
        const copies = await ask(post, "/cli/vault/stored/copyPage", { session: page.conversation_id, table, link: tie, cursor });
        take(table, copies.rows.filter((r: { id: string }) => !seen.has(r.id)));
        for (const r of copies.rows) seen.add(r.id);
        others += copies.others;
        cursor = copies.cursor;
      } while (cursor);
    }
  }
  return { session: page.short_id ?? session, conversation_id: page.conversation_id, link, found, elsewhere, others };
}

/** Item → where it was found, for one session; what is only `possible` (passageFinder) apart from what is sure. A message `cast read` gives no line (it has no words of its own, only thinking) is named by its id in `unnumbered`. */
export function summarize(found: Found[]) {
  const items = new Map<string, { item: string; possible?: true; places: number; lines: Set<number>; unnumbered: Set<string>; copies: Map<string, number>; shortest: number }>();
  for (const f of found) for (const s of f.spans) {
    const key = `${s.possible ? "?" : "="}${s.name}`;
    const it = items.get(key) ?? { item: s.name, ...(s.possible ? { possible: true as const } : {}), places: 0, lines: new Set(), unnumbered: new Set(), copies: new Map(), shortest: Infinity };
    it.places++;
    it.shortest = Math.min(it.shortest, s.end - s.start);
    if (f.table === "messages") { if (f.line) it.lines.add(f.line); else it.unnumbered.add(f.id); } else it.copies.set(f.table, (it.copies.get(f.table) ?? 0) + 1);
    items.set(key, it);
  }
  return [...items.values()].map((it) => ({ ...it, lines: [...it.lines].sort((a, b) => a - b), unnumbered: [...it.unnumbered], copies: Object.fromEntries(it.copies) }));
}

function print(report: SessionReport, log: Log) {
  const messages = new Set(report.found.filter((f) => f.table === "messages").map((f) => f.id)).size;
  const named = (s: { item: string; possible?: true }) => (s.possible ? `${s.item}, possible (only if two pieces of it were one text)` : s.item);
  log(`${report.session}  ${messages} messages, ${report.found.length} texts; share link ${report.link.on ? "on" : "off"}, opened signed in by ${report.link.opened_by}`);
  if (report.others) log(`  ${report.others} rows are another person's (their recaps, side answers) and were not read`);
  for (const s of summarize(report.elsewhere)) log(`  in its owner's own rows, ${named(s)}: ${Object.entries(s.copies).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  for (const s of summarize(report.found)) {
    const copies = Object.entries(s.copies).map(([t, n]) => `${t} ${n}`).join(", ");
    log(`  ${named(s)}: ${s.places} places, shortest ${s.shortest} characters${s.lines.length ? `; lines ${s.lines.join(",")}` : ""}${s.unnumbered.length ? `; messages without a line: ${s.unnumbered.join(",")}` : ""}${copies ? `; copies: ${copies}` : ""}`);
  }
}

type Log = (line: string) => void;

/** The command. */
export async function run(args: string[], post: Post, log: Log = console.log): Promise<void> {
  const { values: o } = parseArgs({
    args,
    options: { session: { type: "string", multiple: true }, since: { type: "string" }, item: { type: "string", multiple: true }, passages: { type: "boolean" }, json: { type: "boolean" } },
  });
  const list = (v?: string[]) => (v ?? []).flatMap((s) => s.split(",")).filter(Boolean);
  const sessions = list(o.session);
  if (!sessions.length) throw new Error("Name the sessions: --session jx7abcd[,jx7efgh]");
  const since = o.since ? Date.parse(o.since) : undefined;
  if (Number.isNaN(since) || (o.since && !/(Z|[+-]\d\d:?\d\d)$/.test(o.since))) throw new Error("--since takes a time with its zone, as 2026-12-23T13:34:00Z");
  const only = list(o.item);
  const feed = await ask(post, "/cli/vault/redaction-values", {});
  const missing = only.filter((name) => !feed.values.some((v: any) => v.name === name));
  if (missing.length) throw new Error(`Not in your Vault: ${missing.join(", ")}`);
  if (o.passages && !only.length) throw new Error("--passages needs --item: most stored files hold ordinary text other messages also use");
  const wanted: { name: string; value: string }[] = feed.values.filter((v: any) => !only.length || only.includes(v.name));
  const exact = finderFor(wanted);
  const passages = o.passages ? only.map((name) => passageFinder(name, wanted.filter((v) => v.name === name).map((v) => v.value))) : [];
  const find: Finder = passages.length ? (text) => mergeSpans([...exact(text), ...passages.flatMap((p) => p(text))]) : exact;

  const reports: SessionReport[] = [];
  for (const session of sessions) {
    const report = await scanSession(post, find, session, since);
    reports.push(report);
    if (!o.json) print(report, log);
  }
  if (o.json) log(JSON.stringify(reports.map((r) => ({ session: r.session, conversation_id: r.conversation_id, link: r.link, items: summarize(r.found), in_owners_rows: summarize(r.elsewhere), rows_of_others: r.others })), null, 2));
}

/** Sends as this machine's signed-in account; the sign-in is read with the first request, once the arguments are known to be right. */
export async function signedInPost(configDir?: string): Promise<Post> {
  const { readAuthConfig } = await import("../../cli/src/config/readAuthConfig");
  const { defaultConfigDir } = await import("../../cli/src/config/configDir");
  let config: any;
  return async (route, body) => {
    config ??= readAuthConfig(configDir ?? defaultConfigDir());
    if (!config?.convex_url || !config.auth_token) throw new Error("This machine is not signed in to codecast, or its sign-in cannot be read: run `cast auth`, then try again");
    const res = await fetch(config.convex_url.replace(".cloud", ".site") + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: config.auth_token, ...body }) });
    return res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  };
}

if (import.meta.main) await signedInPost().then((post) => run(process.argv.slice(2), post)).catch((e) => { console.error(`vault-scrub: ${e.message}`); process.exit(1); });
