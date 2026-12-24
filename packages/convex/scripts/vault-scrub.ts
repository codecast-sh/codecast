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
import { buildMatcher, redactWithMatcher, type KnownValue, type KnownValueMatcher } from "../../cli/src/knownValueRedaction";
import { COPY_TABLES, linksOf, reportOnly, type Span, type StoredTable, type TextPath } from "../convex/lib/storedText";

export type Post = (route: string, body: Record<string, unknown>) => Promise<any>;
type Found = { table: StoredTable; id: string; line?: number; path: TextPath; spans: Span[] };
/** `elsewhere`: found in rows that are their owner's (a decision card, a comment). `others`: rows not read, another person's own. `link`: the session's share link, and how many people opened one signed in. */
export type SessionReport = { session: string; conversation_id: string; link: { on: boolean; opened_by: number }; found: Found[]; elsewhere: Found[]; others: number };

/** A file's rule lines and separators ("-----", 64 spaces) are pieces of its text too, and finding those everywhere would say nothing. Never an item's only value. */
const isSeparator = (v: KnownValue, all: KnownValue[]) => !/[\p{L}\p{N}]/u.test(v.value) && new Set(v.value).size < 4 && all.some((o) => o.name === v.name && o.value !== v.value);

export type Finder = (text: string) => Span[];

/** Where each value sits in a text, by the daemon's matcher: every entry's marker is swapped for a number, so the marked text says what stood where. */
export function finderFor(values: KnownValue[]): Finder {
  const matcher: KnownValueMatcher = buildMatcher(values.filter((v) => !isSeparator(v, values)).map((v) => ({ ...v, vault: true as const })));
  const entries = [...matcher.buckets.values()].flat();
  entries.forEach((e, i) => (e.marker = `\u0000${i}\u0000`));
  return (raw) => {
    // NUL marks the swap, so one in the message stands aside; no value holds one.
    const text = raw.replaceAll("\u0000", "\u0001");
    const marked = redactWithMatcher(text, matcher);
    if (marked === text) return [];
    const spans: Span[] = [];
    let at = 0;
    let rebuilt = "";
    for (const [i, part] of marked.split("\u0000").entries()) {
      const piece = i % 2 ? entries[Number(part)]?.value : part;
      if (i % 2) spans.push({ start: at, end: at + piece.length, name: entries[Number(part)].name ?? "" });
      at += piece.length;
      rebuilt += piece;
    }
    if (rebuilt !== text) throw new Error("A message's positions do not add up to its text");
    return spans;
  };
}

const PASSAGE_MIN = 40;
const BLOCK = PASSAGE_MIN / 2;
/** In a text that quotes a passage, a whole line of the item counts from this length. */
const LINE_MIN = 8;
const varied = (s: string, least: number) => new Set(s).size >= least;

/**
 * Every passage of an item in a text: its blocks are indexed at a fixed
 * stride, so any shared run of PASSAGE_MIN holds one whole, and a hit grows
 * both ways as far as the two agree. Text inside a tool call is JSON, so the
 * item is also searched as a JSON string writes it, once and twice over.
 */
export function passageFinder(name: string, values: string[]): Finder {
  // A long file arrives as consecutive pieces, so joined they read as the file.
  const plain = values.join("");
  const forms = [plain];
  for (let i = 0; i < 2; i++) forms.push(JSON.stringify(forms[i]).slice(1, -1));
  const blocks = new Map<string, [form: string, at: number][]>();
  for (const form of new Set(forms)) for (let i = 0; i + BLOCK <= form.length; i += BLOCK) {
    const block = form.slice(i, i + BLOCK);
    const at = blocks.get(block) ?? [];
    if (at.length < 50) at.push([form, i]);
    blocks.set(block, at);
  }
  const lines = finderFor(plain.split("\n").map((l) => l.trim()).filter((l) => l.length >= LINE_MIN).map((value) => ({ value, name })));
  return (text) => {
    const spans: Span[] = [];
    let done = 0;
    for (let i = 0; i + BLOCK <= text.length; i++) {
      let best: Span | null = null;
      for (const [form, at] of blocks.get(text.slice(i, i + BLOCK)) ?? []) {
        let before = 0;
        while (i - before > done && at - before > 0 && text[i - before - 1] === form[at - before - 1]) before++;
        let after = BLOCK;
        while (i + after < text.length && at + after < form.length && text[i + after] === form[at + after]) after++;
        if (before + after >= PASSAGE_MIN && before + after > (best ? best.end - best.start : 0)) best = { start: i - before, end: i + after, name };
      }
      if (!best || !varied(text.slice(best.start, best.end), 8)) continue;
      const words = text.slice(best.start, best.end);
      const start = best.start + (words.length - words.trimStart().length);
      spans.push({ name, start, end: start + words.trim().length });
      done = best.end;
      i = best.end - 1;
    }
    return spans.length ? mergeSpans([...spans, ...lines(text)]) : [];
  };
}

/** Spans in order with overlapping and touching ones as one, under the name that covers most of it. */
export function mergeSpans(spans: Span[]): Span[] {
  const out: (Span & { widest: number })[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = out[out.length - 1];
    if (!last || s.start > last.end || (s.start === last.end && s.name !== last.name)) {
      out.push({ ...s, widest: s.end - s.start });
      continue;
    }
    last.end = Math.max(last.end, s.end);
    if (s.end - s.start > last.widest) Object.assign(last, { name: s.name, widest: s.end - s.start });
  }
  return out.map(({ start, end, name }) => ({ start, end, name }));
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

/** Item → where it was found, for one session. A message `cast read` gives no line (it has no words of its own, only thinking) is named by its id in `unnumbered`. */
export function summarize(found: Found[]) {
  const items = new Map<string, { places: number; lines: Set<number>; unnumbered: Set<string>; copies: Map<string, number>; shortest: number }>();
  for (const f of found) for (const s of f.spans) {
    const it = items.get(s.name) ?? { places: 0, lines: new Set(), unnumbered: new Set(), copies: new Map(), shortest: Infinity };
    it.places++;
    it.shortest = Math.min(it.shortest, s.end - s.start);
    if (f.table === "messages") { if (f.line) it.lines.add(f.line); else it.unnumbered.add(f.id); } else it.copies.set(f.table, (it.copies.get(f.table) ?? 0) + 1);
    items.set(s.name, it);
  }
  return [...items].map(([item, it]) => ({ item, places: it.places, shortest: it.shortest, lines: [...it.lines].sort((a, b) => a - b), unnumbered: [...it.unnumbered], copies: Object.fromEntries(it.copies) }));
}

function print(report: SessionReport, log: Log) {
  const messages = new Set(report.found.filter((f) => f.table === "messages").map((f) => f.id)).size;
  log(`${report.session}  ${messages} messages, ${report.found.length} texts; share link ${report.link.on ? "on" : "off"}, opened signed in by ${report.link.opened_by}`);
  if (report.others) log(`  ${report.others} rows are another person's (their recaps, side answers) and were not read`);
  for (const s of summarize(report.elsewhere)) log(`  in its owner's own rows, ${s.item}: ${Object.entries(s.copies).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  for (const s of summarize(report.found)) {
    const copies = Object.entries(s.copies).map(([t, n]) => `${t} ${n}`).join(", ");
    log(`  ${s.item}: ${s.places} places, shortest ${s.shortest} characters${s.lines.length ? `; lines ${s.lines.join(",")}` : ""}${s.unnumbered.length ? `; messages without a line: ${s.unnumbered.join(",")}` : ""}${copies ? `; copies: ${copies}` : ""}`);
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
