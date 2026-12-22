// The usage sources a person registered on this machine: an HTTP endpoint that
// reports usage windows (externalUsage.ts), an optional key for it, and what
// the readings are for: an agent client (`codex`) or a Claude provider profile.
//
// ~/.codecast/usage-sources.json, mode 0600,
// `{ version: 1, sources: { <name>: { url, key?, maps_to: { kind, id }, set_at } } }`.
// A change takes the lock file beside it, so two commands at once do not lose an entry.
// The key stays in this file, on this machine. Only the daemon's reader
// (externalUsage.ts) reads a value; everything else (listing, rows, the CLI)
// goes through listUsageSources, which has none. Nothing here is sent to the
// codecast backend, and the backend never fetches these URLs.
//
// An entry the file holds but this code cannot use (a URL the policy refuses, a
// mapping of an unknown shape, a key that is not a key) is kept and carries a
// `problem`, so it shows as an unknown row with that reason and is never silently
// dropped. A file that does not parse is a problem of its own, and a write
// refuses to replace it.

import * as fs from "fs";
import * as path from "path";
import { atomicWriteFile } from "./atomicWrite.js";
import { defaultConfigDir } from "./config/configDir.js";
import { withFileLockSync } from "./lockFile.js";
import { isUsageKey } from "./usageKeys.js";
import { checkUsageSourceUrl } from "./usageSourceUrl.js";

export const MAX_USAGE_SOURCES = 20;

export type SourceMapping = { kind: "agent" | "profile"; id: string };

export interface UsageSourceEntry {
  url: string;
  key?: string;
  maps_to: SourceMapping;
  /** When the source was set (epoch ms): a reading older than this was made with an earlier URL, key or mapping. */
  set_at?: number;
}

/** A source as read from the file. `problem` set means it cannot be read as is. */
export interface LoadedUsageSource extends UsageSourceEntry {
  name: string;
  problem?: string;
}

export const isSourceName = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(v);
const isMappingId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v);

export function usageSourcesPath(): string {
  return path.join(defaultConfigDir(), "usage-sources.json");
}

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The file as a whole: its `sources` map and every other top-level field, kept
 * so a write gives them back. `null` when the file exists but is not a usage
 * sources file this code can write: not JSON, no `sources` map, or a `version`
 * other than 1 (a newer file is not ours to rewrite as version 1). A missing
 * file is an empty one.
 */
function readDoc(): { sources: Raw; rest: Raw } | null {
  let text: string;
  try {
    text = fs.readFileSync(usageSourcesPath(), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { sources: {}, rest: {} } : null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.sources)) return null;
    const { version: _v, sources, ...rest } = parsed;
    return { sources: sources as Raw, rest };
  } catch {
    return null;
  }
}

const readRaw = (): Raw | null => readDoc()?.sources ?? null;

function load(name: string, e: unknown): LoadedUsageSource {
  const broken = (problem: string): LoadedUsageSource => ({ name, url: "", maps_to: { kind: "agent", id: "" }, problem });
  if (!isObject(e)) return broken("the entry in usage-sources.json is not readable");
  const m = e.maps_to;
  if (!isObject(m) || (m.kind !== "agent" && m.kind !== "profile") || !isMappingId(m.id)) return broken("the entry maps to nothing readable (expected an agent or a profile)");
  const set_at = typeof e.set_at === "number" && Number.isFinite(e.set_at) ? e.set_at : undefined;
  const maps_to: SourceMapping = { kind: m.kind, id: m.id };
  const base = { name, maps_to, ...(set_at !== undefined ? { set_at } : {}) };
  const check = checkUsageSourceUrl(e.url);
  if (!check.ok) return { ...base, url: "", problem: check.reason };
  if (!isSourceName(name)) return { ...base, url: check.url.href, problem: "the source name is not a valid name" };
  if (e.key !== undefined && !isUsageKey(e.key)) return { ...base, url: check.url.href, problem: "the stored key is not a usable key" };
  return { ...base, url: check.url.href, ...(typeof e.key === "string" ? { key: e.key } : {}) };
}

/** Every stored source with its key value: for the daemon's reader only. `unreadable` is set when the file itself cannot be used. */
export function readUsageSources(): { sources: LoadedUsageSource[]; unreadable?: string } {
  const raw = readRaw();
  if (!raw) return { sources: [], unreadable: "usage-sources.json is not a usable usage sources file: fix it or remove it" };
  return { sources: Object.entries(raw).map(([name, e]) => load(name, e)).sort((a, b) => a.name.localeCompare(b.name)) };
}

export interface UsageSourceInfo {
  name: string;
  /** The URL as the policy accepted it (no credentials, query or fragment); empty when it was refused. */
  url: string;
  maps_to: SourceMapping;
  has_key: boolean;
  set_at?: number;
  problem?: string;
}

/** Name, URL, mapping and whether a key is set. Never the key. */
export function listUsageSources(): { sources: UsageSourceInfo[]; unreadable?: string } {
  const { sources, unreadable } = readUsageSources();
  return {
    sources: sources.map(({ key, ...rest }) => ({ ...rest, has_key: key !== undefined })),
    ...(unreadable ? { unreadable } : {}),
  };
}

/**
 * Change the file under a lock, so two `cast usage source` commands at once
 * cannot each read the file and then write it, one losing the other's entry.
 * `change` gets the sources map and returns the one to write, or null to leave
 * the file alone. Throws (without a path or content) when the file is not
 * readable, so a write never replaces what it could not read.
 */
function update<T>(change: (sources: Raw) => { sources: Raw; result: T } | null, fallback: T): T {
  return withFileLockSync(`${usageSourcesPath()}.lock`, () => {
    const doc = readDoc();
    if (!doc) throw new Error("usage-sources.json is not readable: fix it or remove it first");
    const next = change(doc.sources);
    if (!next) return fallback;
    atomicWriteFile(usageSourcesPath(), JSON.stringify({ ...doc.rest, version: 1, sources: next.sources }, null, 2), { mode: 0o600 });
    return next.result;
  });
}

/** Store a source, replacing one of the same name. Throws without echoing the key or the URL. */
export function setUsageSource(name: string, entry: UsageSourceEntry, now: number = Date.now()): void {
  if (!isSourceName(name)) throw new Error("not a valid source name (lowercase letters, digits, . _ -, up to 40)");
  const check = checkUsageSourceUrl(entry.url);
  if (!check.ok) throw new Error(check.reason);
  if (entry.key !== undefined && !isUsageKey(entry.key)) throw new Error("that does not look like a key");
  if (!isMappingId(entry.maps_to.id)) throw new Error("not a valid agent or profile name");
  update((raw) => {
    if (!Object.hasOwn(raw, name) && Object.keys(raw).length >= MAX_USAGE_SOURCES) throw new Error(`at most ${MAX_USAGE_SOURCES} usage sources`);
    return { sources: { ...raw, [name]: { url: check.url.href, ...(entry.key !== undefined ? { key: entry.key } : {}), maps_to: entry.maps_to, set_at: now } }, result: undefined };
  }, undefined);
}

/** Remove a source. False when there was none. */
export function removeUsageSource(name: string): boolean {
  return update((raw) => {
    if (!Object.hasOwn(raw, name)) return null;
    const { [name]: _gone, ...rest } = raw;
    return { sources: rest, result: true };
  }, false);
}
