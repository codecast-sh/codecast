#!/usr/bin/env bun
// Take Vault values out of messages codecast already stored, in your own
// sessions. The daemon redacts what it syncs; this is for text that synced
// while it had no Vault list. A dry run unless --apply.
//
//   bun packages/convex/scripts/vault-scrub.ts --session jx7abcd[,jx7efgh] --since 2026-12-23T13:34:00Z
//   … --item name[,name]   only these Vault items (default: every item you can read)
//   … --passages           with --item: also every passage of 40 characters or more those items share with a message
//   … --apply              put [redacted:known:<item>] over each one, then read again to prove it
//   … --history            what was marked before: time, item, session, line
//   … --json               the report as JSON
//
// A dry run changes nothing stored: it may call only the reads in READS below.
// It prints item names, sessions and lines, never a value, and sends the
// server only positions and hashes (convex/storedRedaction.ts). The search is
// the daemon's own matcher, which knows a file only whole or in the fixed
// pieces of redactionValuesOf, so a quote of part of one takes --passages.
// Beside the messages it marks the rows that copy their text, and it reports
// without changing a session's decision cards, comments, commits, workflow runs
// and outside events (lib/storedText.ts names every table). A marked message
// stays marked when a daemon sends it again (lib/keepMarks.ts); words added to it
// since, and a copy written anew, are for a later scan. It does not look at published
// pages, docs, tasks, plans, triggers (their prompts and run summaries), the
// team's recorded decisions, chat, notifications, pictures, the raw arguments
// of a message still on its way or a hosted assistant's call still waiting for
// approval, a value cut short in a preview, or the
// transcript files on each machine. A fork holds its own copies of the messages:
// name it as a session of its own.
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { buildMatcher, redactWithMatcher, type KnownValue, type KnownValueMatcher } from "../../cli/src/knownValueRedaction";
import { COPY_TABLES, linksOf, reportOnly, type Span, type StoredTable, type TextPath } from "../convex/lib/storedText";

/** All a dry run may call. The first hands out the Vault's values: the Vault's own log keeps a line the first time one reaches this account, as it does for a daemon. */
const READS = ["/cli/vault/redaction-values", "/cli/vault/stored/messagePage", "/cli/vault/stored/copyPage", "/cli/vault/stored/history"];

export type Post = (route: string, body: Record<string, unknown>) => Promise<any>;
type Found = { table: StoredTable; id: string; line?: number; path: TextPath; hash: string; spans: Span[]; /** The row's whole text, for sizing a batch. */ size: number };
/** `found` is what --apply marks; `elsewhere` what it leaves for its owner, or until it has done its work; `others` the rows that are another person's to read. */
export type SessionReport = { session: string; conversation_id: string; found: Found[]; elsewhere: Found[]; others?: number; /** The share link, and how many people opened one signed in. */ link?: { on: boolean; opened_by: number } };

/** A file's rule lines and separators ("-----", 64 spaces) are pieces of its text too, and marking those everywhere would hide nothing secret. Never an item's only value. */
const isSeparator = (v: KnownValue, all: KnownValue[]) => !/[\p{L}\p{N}]/u.test(v.value) && new Set(v.value).size < 4 && all.some((o) => o.name === v.name && o.value !== v.value);
const BATCH = 40;
/** Characters of row text one mark call rewrites at most, well under Convex's per-call limits; a larger row goes alone. */
const BATCH_CHARS = 2_000_000;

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
    for (const row of rows) for (const { path, text, busy } of row.texts) {
      const spans = find(text);
      if (spans.length) (reportOnly(table) || busy ? elsewhere : found).push({ table, id: row.id, line: row.line, path, hash: createHash("sha256").update(text).digest("hex"), spans, size: row.texts.reduce((n: number, t: any) => n + t.text.length, 0) });
    }
  };
  let page: any;
  do {
    page = await ask(post, "/cli/vault/stored/messagePage", { session: page?.conversation_id ?? session, since, after: page?.cursor, next_line: page?.next_line });
    take("messages", page.rows);
  } while (page.cursor);
  for (const table of COPY_TABLES) {
    const seen = new Set<string>();
    for (const link of linksOf(table).keys()) {
      let cursor: string | undefined;
      do {
        const copies = await ask(post, "/cli/vault/stored/copyPage", { session: page.conversation_id, table, link, cursor });
        take(table, copies.rows.filter((r: { id: string }) => !seen.has(r.id)));
        for (const r of copies.rows) seen.add(r.id);
        others += copies.others ?? 0;
        cursor = copies.cursor;
      } while (cursor);
    }
  }
  return { session: page.short_id ?? session, conversation_id: page.conversation_id, found, elsewhere, others, link: page.link };
}

export async function markSession(post: Post, report: SessionReport): Promise<{ changed: number; stale: number }> {
  const total = { changed: 0, stale: 0 };
  // A row's texts go in one call, so its later ones are not refused as changed.
  const rows = [...Map.groupBy(report.found, (f) => `${f.table}:${f.id}`).values()];
  let batch: Found[] = [];
  let chars = 0;
  const send = async () => {
    if (!batch.length) return;
    const res = await ask(post, "/cli/vault/stored/mark", { session: report.conversation_id, edits: batch.map(({ size: _, ...edit }) => edit) });
    total.changed += res.changed;
    total.stale += res.stale;
    batch = [];
    chars = 0;
  };
  for (const row of rows) {
    if (batch.length + row.length > BATCH || chars + row[0].size > BATCH_CHARS) await send();
    batch.push(...row);
    chars += row[0].size;
  }
  await send();
  return total;
}

/** Item → where it was found, for one session. */
export function summarize(found: Found[]) {
  const items = new Map<string, { places: number; lines: Set<number>; copies: Map<string, number>; shortest: number }>();
  for (const f of found) for (const s of f.spans) {
    const it = items.get(s.name) ?? { places: 0, lines: new Set(), copies: new Map(), shortest: Infinity };
    it.places++;
    it.shortest = Math.min(it.shortest, s.end - s.start);
    if (f.table === "messages") { if (f.line) it.lines.add(f.line); } else it.copies.set(f.table, (it.copies.get(f.table) ?? 0) + 1);
    items.set(s.name, it);
  }
  return [...items].map(([item, it]) => ({ item, places: it.places, shortest: it.shortest, lines: [...it.lines].sort((a, b) => a - b), copies: Object.fromEntries(it.copies) }));
}

function print(report: SessionReport, log: Log) {
  const messages = new Set(report.found.filter((f) => f.table === "messages").map((f) => f.id)).size;
  log(`${report.session}  ${messages} messages, ${report.found.length} texts${report.link ? `; share link ${report.link.on ? "on" : "off"}, opened signed in by ${report.link.opened_by}` : ""}`);
  if (report.others) log(`  ${report.others} rows are another person's (their recaps, side answers) and were not read`);
  for (const s of summarize(report.elsewhere)) log(`  not changed by this, ${s.item}: ${Object.entries(s.copies).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  for (const s of summarize(report.found)) {
    const copies = Object.entries(s.copies).map(([t, n]) => `${t} ${n}`).join(", ");
    log(`  ${s.item}: ${s.places} places, shortest ${s.shortest} characters${s.lines.length ? `; lines ${s.lines.join(",")}` : ""}${copies ? `; copies: ${copies}` : ""}`);
  }
}

type Log = (line: string) => void;

/** The command. Without --apply nothing it calls can mark: every request goes through a sender that refuses to. */
export async function run(args: string[], send: Post, log: Log = console.log): Promise<boolean> {
  const { values: o } = parseArgs({
    args,
    options: { session: { type: "string", multiple: true }, since: { type: "string" }, item: { type: "string", multiple: true }, passages: { type: "boolean" }, apply: { type: "boolean" }, history: { type: "boolean" }, json: { type: "boolean" } },
  });
  const list = (v?: string[]) => (v ?? []).flatMap((s) => s.split(",")).filter(Boolean);
  const post: Post = async (route, body) => {
    if (!o.apply && !READS.includes(route)) throw new Error(`A dry run does not call ${route}`);
    return send(route, body);
  };
  if (o.history) {
    for (const r of (await ask(post, "/cli/vault/stored/history", {})).rows) log(`${new Date(r.at).toISOString()}  ${r.item}  ${r.conversation_id.slice(0, 7)}${r.line ? `:${r.line}` : ""}  ${r.table}.${r.path}  ${r.count}`);
    return true;
  }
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

  let clean = true;
  const reports: SessionReport[] = [];
  for (const session of sessions) {
    const report = await scanSession(post, find, session, since);
    reports.push(report);
    if (!o.json) print(report, log);
    if (!o.apply || !report.found.length) continue;
    const { changed, stale } = await markSession(post, report);
    const after = await scanSession(post, find, report.conversation_id, since);
    const left = after.found.length;
    console.error(`  marked ${changed} texts${stale ? `, ${stale} had changed since they were read` : ""}; ${left} left${after.elsewhere.length ? `, and ${after.elsewhere.length} in places this does not change` : ""}`);
    if (left) clean = false;
  }
  if (o.json) log(JSON.stringify(reports.map((r) => ({ session: r.session, conversation_id: r.conversation_id, items: summarize(r.found), not_changed: summarize(r.elsewhere), rows_of_others: r.others, link: r.link })), null, 2));
  if (!o.apply && !o.json) log("\nNothing was changed. --apply marks these.");
  return clean;
}

async function main() {
  const { readAuthConfig } = await import("../../cli/src/config/readAuthConfig");
  const { defaultConfigDir } = await import("../../cli/src/config/configDir");
  const config: any = readAuthConfig(defaultConfigDir());
  const site = config.convex_url.replace(".cloud", ".site");
  const clean = await run(process.argv.slice(2), async (route, body) => {
    const res = await fetch(site + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: config.auth_token, ...body }) });
    return res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  });
  if (!clean) process.exitCode = 1;
}

if (import.meta.main) await main().catch((e) => { console.error(`vault-scrub: ${e.message}`); process.exit(1); });
