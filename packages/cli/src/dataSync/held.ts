// The deletions and changed files the server kept back instead of passing them
// on (convex/dataSync.ts), for the person whose folders they are: `cast
// datasync held` lists them and `get` downloads one, which change nothing;
// `apply` and `keep` decide the entries they name; `hold` shows and switches
// what puts them there.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { askToRun } from "@codecast/shared/contracts/commandRun";
import { formatBytes } from "../browser/formatBytes.js";

export interface HeldRow {
  id: string;
  folder: string;
  rel: string;
  device_id: string | null;
  device_label: string | null;
  at: number;
  mtime: number;
  /** "replaced" is a version the server had before another took its place: kept, waiting for nothing. */
  kind: "deleted" | "changed" | "replaced";
  size: number;
  sha256: string;
  lapsed_at: number | null;
  several_devices: boolean;
  /** What somebody decided about it. */
  decided_as?: "held" | "shared" | null;
  shared: { sha256: string; size: number; mtime: number; deleted: boolean } | null;
}

export interface HeldApi {
  heldTotals(): Promise<{ entries: number; bytes: number }>;
  heldPage(cursor: string | null): Promise<{ rows: HeldRow[]; cursor: string | null }>;
  heldFile(id: string): Promise<{ folder: string; rel: string; sha256: string; mtime: number; url: string | null }>;
  decideHeld(ids: string[], take: "held" | "shared", reason: string): Promise<{ decided: Decided[] }>;
  setHold(on: boolean, reason: string): Promise<{ on: boolean; changed: boolean }>;
  holdState(): Promise<{ on: boolean; switches: HoldSwitch[] }>;
  download(url: string): Promise<Buffer>;
}

export interface Decided { id: string; folder: string; rel: string; done: boolean; why?: string; replaced: boolean }

/** One switch of the hold. "reservation": it came on by itself, because a machine was kept for its records. */
export interface HoldSwitch { on: boolean; at: number; how: "hand" | "reservation"; device: string | null; reason: string | null }

/** An entry's id as the list prints it; more of it when that names two. */
const SHORT = 8;
const LISTED = 50;

/** The list, newest first, up to `max` entries that pass `keep`. */
export async function heldRows(api: HeldApi, max: number, keep: (r: HeldRow) => boolean = () => true): Promise<HeldRow[]> {
  const out: HeldRow[] = [];
  let cursor: string | null = null;
  do {
    const page = await api.heldPage(cursor);
    out.push(...page.rows.filter(keep));
    cursor = page.cursor;
  } while (cursor && out.length < max);
  return out.slice(0, max);
}

/** The entries these ids name, in their order, each id whole or by its first characters. */
export async function resolveHeld(api: HeldApi, ids: string[]): Promise<HeldRow[]> {
  const named = ids.map((id) => id.trim()).filter(Boolean);
  if (named.some((id) => id.length < 4)) throw new Error("give at least the first 4 characters of an entry's id");
  // A whole id names one entry, so the reading ends when each has been met; a short one may name two.
  const whole = named.every((id) => id.length >= 32);
  const rows = await heldRows(api, whole ? new Set(named).size : Infinity, (r) => named.some((id) => r.id.startsWith(id)));
  const found = named.map((id) => {
    const hits = rows.filter((r) => r.id.startsWith(id));
    if (!hits.length) throw new Error(`no entry ${id} on the held list`);
    if (hits.length > 1) throw new Error(`${id} names ${hits.length} entries: ${hits.map((r) => r.id).join(", ")}`);
    return hits[0]!;
  });
  return [...new Map(found.map((r) => [r.id, r])).values()];
}

/** A file name may hold control characters; the terminal must not act on them. */
const forTerminal = (line: string) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, "?");

/** Local time, to the minute. */
const day = (ms: number) => new Date(ms).toLocaleString("sv-SE").slice(0, 16);

/** What a person has to know beside kind and path before deciding about an entry. */
export function heldNotes(r: HeldRow): string[] {
  const notes: string[] = [];
  if (r.decided_as) notes.push(r.decided_as === "held" ? "applied" : "the shared version was kept");
  else if (r.lapsed_at !== null) notes.push("the file came back since");
  if (r.several_devices) notes.push("more than one machine");
  if (!r.shared || r.shared.deleted) notes.push("no shared file now");
  else if (r.shared.sha256 === r.sha256 && r.kind !== "deleted") notes.push("same as the shared file now");
  else if (r.kind === "deleted" && r.shared.sha256 !== r.sha256) notes.push("the shared file is another version");
  else if (r.kind !== "deleted" && r.shared.mtime > r.mtime) notes.push("the shared file is newer");
  return notes;
}

export function switchLine(s: HoldSwitch): string {
  const who = s.how === "reservation" ? "a machine is kept for its records" : `by hand, from ${s.device ?? "unknown"}`;
  return forTerminal(`${day(s.at)}  ${s.on ? "on " : "off"}  ${who}${s.reason ? `: ${s.reason}` : ""}`);
}

export function heldLine(r: HeldRow): string {
  const machine = r.device_label ?? r.device_id?.slice(0, 8) ?? "unknown machine";
  const notes = heldNotes(r);
  return forTerminal([r.id.slice(0, SHORT), r.kind.padEnd(8), day(r.at), (r.kind === "deleted" ? "" : formatBytes(r.size)).padStart(5), `~/${r.folder}/${r.rel}`, `(${[machine, ...notes].join("; ")})`].join("  "));
}

/**
 * Downloads what an entry names and returns where it is. Without a target it
 * goes under the sync's own state folder, never into the shared folder, where
 * it would be sent as this machine's change. An existing file is never
 * overwritten.
 */
export async function fetchHeld(api: HeldApi, r: HeldRow, stateDir: string, target?: string): Promise<string> {
  const file = await api.heldFile(r.id);
  if (!file.url) throw new Error(`${r.rel}: its bytes are no longer stored`);
  const bytes = await api.download(file.url);
  if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error(`${r.rel}: the downloaded bytes do not match its sha256`);
  const root = path.join(stateDir, "held", r.id);
  const dest = target ? path.resolve(target) : path.join(root, file.folder, file.rel);
  if (!target && !dest.startsWith(`${root}/`)) throw new Error(`${r.rel} is no plain path`);
  if (!target && fs.existsSync(dest) && fs.readFileSync(dest).equals(bytes)) return dest;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Linked into place whole: a write that breaks off leaves nothing at the target, and a file that is there stops the link.
  const tmp = `${dest}.cast-held-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.utimesSync(tmp, new Date(file.mtime), new Date(file.mtime));
    fs.linkSync(tmp, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${dest} exists already; choose another place with --output`);
    throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return dest;
}

/** Decides the entries, a page at a time, and says of each what became of it. */
export async function decide(api: HeldApi, rows: HeldRow[], take: "held" | "shared", reason: string): Promise<string[]> {
  const lines: string[] = [];
  for (let i = 0; i < rows.length; i += DATA_SYNC_PAGE) {
    const { decided } = await api.decideHeld(rows.slice(i, i + DATA_SYNC_PAGE).map((r) => r.id), take, reason);
    for (const d of decided) {
      const what = !d.done ? `left as it was: ${d.why}` : take === "shared" ? "the shared version stays" : d.replaced ? "applied; the version it replaced is on the held list" : "applied";
      lines.push(forTerminal(`${d.id.slice(0, SHORT)}  ~/${d.folder}/${d.rel}  ${what}`));
    }
  }
  return lines;
}

export function registerHeldCommands(cmd: Command, o: { api: () => HeldApi; stateDir: () => string }): void {
  cmd
    .command("held")
    .description("Deletions and changed files the server kept back instead of passing on, newest first")
    .option("--deleted", "Only deletions")
    .option("--changed", "Only changed files")
    .option("--path <text>", "Only entries whose path contains this")
    .option("--all", `Every entry, not only the newest ${LISTED}`)
    .option("--json", "Machine-readable output")
    .action(async (opts: { deleted?: boolean; changed?: boolean; path?: string; all?: boolean; json?: boolean }) => {
      const api = o.api();
      const kinds = [...(opts.deleted ? ["deleted"] : []), ...(opts.changed ? ["changed"] : [])];
      const keep = (r: HeldRow) => (!kinds.length || kinds.includes(r.kind)) && (!opts.path || `${r.folder}/${r.rel}`.includes(opts.path));
      // One more than is shown says whether there are more.
      const [totals, found] = await Promise.all([api.heldTotals(), heldRows(api, opts.all ? Infinity : LISTED + 1, keep)]);
      const rows = opts.all ? found : found.slice(0, LISTED);
      if (opts.json) return console.log(JSON.stringify({ ...totals, rows }, null, 2));
      if (!totals.entries) return console.log("Nothing is held back.");
      for (const r of rows) console.log(heldLine(r));
      const more = found.length > rows.length ? ", and there are more (--all)" : "";
      console.log(`${rows.length} shown${more}. The whole list has ${totals.entries}, ${formatBytes(totals.bytes)}. cast datasync get <id> downloads one.`);
    });

  cmd
    .command("get <id...>")
    .description("Download the file a held entry names, a deleted one included; the shared folder stays as it is")
    .option("-o, --output <file>", "Where to write it, for a single entry; a place inside a shared folder is sent like any other file there")
    .action(async (ids: string[], opts: { output?: string }) => {
      const api = o.api();
      const rows = await resolveHeld(api, ids);
      if (opts.output && rows.length > 1) throw new Error("--output takes a single entry");
      for (const r of rows) console.log(await fetchHeld(api, r, o.stateDir(), opts.output));
    });

  for (const [name, take, description] of [
    ["apply", "held", "Make these held entries the shared version, or delete the file for a deletion; only the ones named, and only while the hold is off"],
    ["keep", "shared", "Keep the shared version of these files and close the entries; the machine they came from gets the shared version"],
  ] as const) {
    cmd
      .command(`${name} <id...>`)
      .description(description)
      .requiredOption("--reason <why>", "Why, kept with each entry")
      .action(async (ids: string[], opts: { reason: string }) => {
        const api = o.api();
        for (const line of await decide(api, await resolveHeld(api, ids), take, opts.reason)) console.log(line);
      });
  }

  cmd
    .command("hold")
    .description("Whether your shared folders pass on only new files right now, and every time that was switched")
    .option("--on", "Pass on only new files from now on")
    .option("--off", "Pass on changes and deletions again, once each machine has compared its files; a person's step")
    .option("--reason <why>", "Why it is switched")
    .option("--yes", "With --off: the person said yes")
    .option("--json", "Machine-readable output")
    .action(async (opts: { on?: boolean; off?: boolean; reason?: string; yes?: boolean; json?: boolean }) => {
      if (opts.on && opts.off) throw new Error("--on or --off, not both");
      if (opts.on || opts.off) {
        if (!opts.reason) throw new Error("say why with --reason");
        if (opts.off && !opts.yes) {
          throw new Error(`only the person whose folders these are ends the hold. Ask them: ${askToRun("Let your machines share changes and deletions again?", `cast datasync hold --off --yes --reason ${JSON.stringify(opts.reason)}`)}`);
        }
        const { changed } = await o.api().setHold(!!opts.on, opts.reason);
        if (!changed) console.log("It was so already.");
      }
      const state = await o.api().holdState();
      if (opts.json) return console.log(JSON.stringify(state, null, 2));
      console.log(state.on ? "On: only new files are passed on; deletions and changes go on the held list (cast datasync held)." : "Off: new files, changes and deletions are passed on.");
      for (const s of state.switches) console.log(switchLine(s));
    });
}
