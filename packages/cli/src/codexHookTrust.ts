// Codex asks a person to review a hook before it runs it, and records the answer
// in config.toml under the hook's full path on that machine with a hash of its
// hooks.json entry. A host has its own paths, so codecast's own two hooks raised
// "Hooks need review" on every host after their owner had approved them on their
// own machine (ct-116403).
//
// THIS FILE WRITES HOOK TRUST into a host's ~/.codex/config.toml. The rules:
//  - The owner's machine says what is approved: its own Codex reports the hook
//    trusted now, so a stale approval is never sent. The host never infers it.
//  - Only the two scripts below, from that host's own ~/.codex/hooks.json, defined
//    as the owner approved them, under the hash that host's Codex reports.
//  - Codex's hash covers the hooks.json entry and not the script, so the script
//    must be byte for byte the one this cast ships, and only this user may write
//    it or its folder.
//  - An entry a person made or changed is never touched. One written here is
//    removed when any of this stops holding.
//  - A file that exists and cannot be read is unknown, never empty: the owner's
//    machine then sends no answer, and the host changes nothing.

import * as fs from "node:fs";
import * as path from "node:path";
import { splitTomlTables, joinTomlTables } from "./cloud/mirror/transform.js";
import { statSignature } from "./cloud/mirror/ledger.js";
import { CODEX_HOOK_APPROVAL_REL } from "./codecastOwned.js";
import { codexAppServerRequest } from "./codexUsage.js";
import { writeHarnessFile } from "./harness.js";
import { STABLE_FEED_HOOK_CODEX, STABLE_FEED_HOOK_CODEX_FILE } from "./stableContextHooks.js";
import { TASK_CONTEXT_HOOK_CODEX, TASK_CONTEXT_HOOK_CODEX_FILE } from "./taskContextHook.js";
import { atomicWriteFile } from "./atomicWrite.js";

/** The only hooks this file ever trusts, and the script each must hold. */
export const CODEX_HOOK_SCRIPTS: Readonly<Record<string, string>> = {
  [STABLE_FEED_HOOK_CODEX_FILE]: STABLE_FEED_HOOK_CODEX,
  [TASK_CONTEXT_HOOK_CODEX_FILE]: TASK_CONTEXT_HOOK_CODEX,
};

/** The entries this machine trusted through here: key to hash. */
const WRITTEN_REL = ".codecast/codex-hook-trust.json";

/** A hook as Codex's `hooks/list` reports it. */
export interface CodexHookRow {
  key: string;
  eventName: string;
  handlerType: string;
  command?: string | null;
  async?: boolean;
  matcher?: string | null;
  timeoutSec?: number | null;
  statusMessage?: string | null;
  additionalContextLimit?: number | null;
  sourcePath: string;
  source: string;
  enabled: boolean;
  currentHash: string;
  trustStatus: string;
}

export interface CodexHookApproval {
  version: 1;
  /** Script name to the definition the owner approved. Absent when the owner's Codex gave no answer. */
  approved?: Record<string, string>;
}

export type ListCodexHooks = (home: string) => Promise<CodexHookRow[] | null>;

/** The hooks Codex loads for `home`, with their hashes and trust; null when it gives no answer. */
export const listCodexHooks: ListCodexHooks = async (home) => {
  const answer = await codexAppServerRequest("hooks/list", { cwds: [home] }, { codexHome: path.join(home, ".codex"), timeoutMs: 10_000 });
  return Array.isArray(answer?.data) ? answer.data.flatMap((entry: { hooks?: CodexHookRow[] }) => entry.hooks ?? []) : null;
};

const hooksFile = (home: string) => path.join(home, ".codex", "hooks.json");
const configFile = (home: string) => path.join(home, ".codex", "config.toml");
const scriptPath = (home: string, script: string) => path.join(home, ".codecast", "hooks", script);

/** `fallback` for a missing file only. Throws when it cannot be read or parsed: that is no answer. */
function readOr<T>(file: string, parse: (text: string) => T, fallback: T): T {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  return parse(text);
}
const real = (file: string) => { try { return fs.realpathSync(file); } catch { return file; } };
const writtenHere = (home: string): Record<string, string> => readOr(path.join(home, WRITTEN_REL), JSON.parse, {});

/** Everything about a hook that is the same on two machines. */
function definitionOf(row: CodexHookRow): string {
  return JSON.stringify([row.eventName, row.handlerType, !!row.async, row.matcher ?? null, row.timeoutSec ?? null, row.statusMessage ?? null, row.additionalContextLimit ?? null]);
}

/** The one enabled entry in this home's own hooks.json that runs exactly `script`. */
function ownRow(rows: CodexHookRow[], home: string, script: string): CodexHookRow | undefined {
  const matches = rows.filter((row) => row.source === "user" && row.handlerType === "command"
    && row.command === scriptPath(home, script) && real(row.sourcePath) === real(hooksFile(home)));
  return matches.length === 1 && matches[0]!.enabled ? matches[0] : undefined;
}

// ---------------------------------------------------------------------------
// The owner's machine
// ---------------------------------------------------------------------------

const answers = new Map<string, { signature: string; approval: CodexHookApproval }>();

/**
 * What this machine's person approved, for the mirror to carry; null when no
 * codecast hook is in its hooks.json. Codex is asked again only after one of
 * the two files it decides from has changed.
 */
export async function codexHookApproval(home: string, list: ListCodexHooks = listCodexHooks): Promise<CodexHookApproval | null> {
  try { return await readApproval(home, list); } catch { return { version: 1 }; } // unreadable: no answer, so hosts keep what they have
}

async function readApproval(home: string, list: ListCodexHooks): Promise<CodexHookApproval | null> {
  const hooks = readOr(hooksFile(home), (text) => text, "");
  if (!Object.keys(CODEX_HOOK_SCRIPTS).some((script) => hooks.includes(scriptPath(home, script)))) return null;
  if (!readOr(configFile(home), (text) => text, "").includes("trusted_hash")) return { version: 1, approved: {} };
  const signature = [hooksFile(home), configFile(home)].map((file) => statSignature(fs.statSync(file, { throwIfNoEntry: false }))).join();
  const known = answers.get(home);
  if (known?.signature === signature) return known.approval;
  const rows = await list(home);
  if (!rows) return { version: 1 };
  // An entry written here (below) was approved on another machine, so it is no approval given on this one.
  const written = writtenHere(home);
  const approved: Record<string, string> = {};
  for (const script of Object.keys(CODEX_HOOK_SCRIPTS)) {
    const row = ownRow(rows, home, script);
    if (row?.trustStatus === "trusted" && written[row.key] !== row.currentHash) approved[script] = definitionOf(row);
  }
  const approval: CodexHookApproval = { version: 1, approved };
  answers.set(home, { signature, approval });
  return approval;
}

/** The config.toml trust keys of codecast's own hooks in this home. */
export function codecastHookTrustKeys(home: string): Set<string> {
  const keys = new Set<string>();
  const commands = new Set(Object.keys(CODEX_HOOK_SCRIPTS).map((script) => scriptPath(home, script)));
  let events: Record<string, any> = {};
  try { events = readOr(hooksFile(home), (text) => JSON.parse(text).hooks ?? {}, {}); } catch { /* Codex loads no hook from it either */ }
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) continue;
    const name = event.replace(/(?<=[a-z])[A-Z]/g, (letter) => `_${letter}`).toLowerCase();
    groups.forEach((group, g) => (Array.isArray(group?.hooks) ? group.hooks : []).forEach((hook: any, h: number) => {
      if (commands.has(hook?.command)) keys.add(`${hooksFile(home)}:${name}:${g}:${h}`);
    }));
  }
  return keys;
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

/** Take group and other write off a path of codecast's own; false unless it is then this user's alone. */
function onlyOursToWrite(file: string, kind: "file" | "directory"): boolean {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info || !(kind === "file" ? info.isFile() : info.isDirectory()) || info.uid !== process.getuid?.()) return false;
  if (info.mode & 0o022) fs.chmodSync(file, info.mode & 0o7755);
  return (fs.lstatSync(file).mode & 0o022) === 0;
}

function shippedScript(home: string, script: string): boolean {
  const file = scriptPath(home, script);
  try {
    return onlyOursToWrite(path.join(home, ".codecast"), "directory") && onlyOursToWrite(path.dirname(file), "directory")
      && onlyOursToWrite(file, "file") && fs.readFileSync(file, "utf8") === CODEX_HOOK_SCRIPTS[script];
  } catch { return false; } // a script that cannot be checked is not trusted
}

const trustKeyOf = (table: string | null): string | null => {
  const quoted = /^hooks\s*\.\s*state\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')$/.exec(table ?? "")?.[1];
  if (!quoted) return null;
  return quoted[0] === "'" ? quoted.slice(1, -1) : (Bun.TOML.parse(`key = ${quoted}`) as { key: string }).key;
};

const trustState = (text: string): Record<string, { trusted_hash?: string }> => (Bun.TOML.parse(text) as any).hooks?.state ?? {};

/** config.toml with these keys trusted under a hash, or (null) their entries gone. Throws if anything else would change. */
export function withHookTrust(text: string, changes: Record<string, string | null>): string {
  const tables = splitTomlTables(text);
  if (text === "") tables[0]!.lines = [];
  for (const [key, hash] of Object.entries(changes)) {
    const at = tables.findIndex((table) => trustKeyOf(table.name) === key);
    const line = `trusted_hash = ${JSON.stringify(hash)}`;
    if (hash === null) {
      if (at < 0) continue;
      // The header, its hash and the blank line after them go; a comment that follows is not ours.
      const before = tables[at - 1]!.lines;
      const left = tables[at]!.lines.filter((l) => !/^\s*trusted_hash\s*=/.test(l));
      if (left[0] === "" && (!before.length || before.at(-1) === "")) left.shift();
      before.push(...left);
      tables.splice(at, 1);
    } else if (at >= 0) tables[at]!.lines = tables[at]!.lines.map((l) => l.replace(/^(\s*trusted_hash\s*=\s*)(?:"[^"]*"|'[^']*')/, (_, start) => start + JSON.stringify(hash)));
    else {
      const last = tables.at(-1)!.lines;
      if (last.length && last.at(-1) !== "") last.push("");
      const name = `hooks.state.${JSON.stringify(key)}`;
      tables.push({ name, header: `[${name}]`, lines: [line, ""] });
    }
  }
  const next = joinTomlTables(tables);
  const rest = (toml: string) => {
    const parsed = Bun.TOML.parse(toml) as any;
    const state = { ...parsed.hooks?.state };
    for (const key of Object.keys(changes)) delete state[key];
    const { state: _, ...hooks } = parsed.hooks ?? {};
    return JSON.stringify([{ ...parsed, hooks: undefined }, hooks, state]);
  };
  const state = trustState(next);
  if (rest(next) !== rest(text) || Object.entries(changes).some(([key, hash]) => (state[key]?.trusted_hash ?? null) !== hash)) {
    throw new Error("config.toml holds hook trust in a form codecast does not edit");
  }
  return next;
}

/**
 * Bring this host's trust of codecast's own Codex hooks in line with what its
 * owner approved. Runs after the hooks are installed (`cast snippets-refresh`:
 * every mirror push and every update). With no approval from a mirror, and
 * nothing written here before, it does nothing.
 */
export async function syncCodexHookTrust(home: string, list: ListCodexHooks = listCodexHooks): Promise<void> {
  const approval = readOr<CodexHookApproval | null>(path.join(home, CODEX_HOOK_APPROVAL_REL), JSON.parse, null);
  const written = writtenHere(home);
  if (approval && !approval.approved) return; // the owner's machine could not say: nothing changes
  const approved = approval?.version === 1 ? approval.approved ?? {} : {};
  const scripts = Object.keys(CODEX_HOOK_SCRIPTS).filter((script) => typeof approved[script] === "string");
  if (!scripts.length && !Object.keys(written).length) return;

  const rows = scripts.length ? await list(home) : [];
  if (!rows) return;
  const wanted: Record<string, string> = {};
  for (const script of scripts) {
    const row = ownRow(rows, home, script);
    if (row && definitionOf(row) === approved[script] && /^sha256:[0-9a-f]{64}$/.test(row.currentHash) && shippedScript(home, script)) wanted[row.key] = row.currentHash;
  }

  const text = readOr(configFile(home), (t) => t, "");
  const state = trustState(text);
  const changes: Record<string, string | null> = {};
  const next: Record<string, string> = {};
  for (const key of new Set([...Object.keys(written), ...Object.keys(wanted)])) {
    const entry = state[key];
    const ours = entry !== undefined && Object.keys(entry).length === 1 && entry.trusted_hash !== undefined && entry.trusted_hash === written[key];
    if (entry && !ours) continue; // a person's own answer on this host
    if (wanted[key]) next[key] = wanted[key];
    if (entry?.trusted_hash !== wanted[key]) changes[key] = wanted[key] ?? null;
  }
  const config = Object.keys(changes).length ? withHookTrust(text, changes) : text;
  const record = (entries: Record<string, string>) => {
    if (JSON.stringify(entries) !== JSON.stringify(writtenHere(home))) atomicWriteFile(path.join(home, WRITTEN_REL), JSON.stringify(entries, null, 2) + "\n", { mode: 0o600 });
  };
  // Recorded first: an entry left in config.toml with no record would read as a person's.
  record({ ...written, ...next });
  if (config !== text) writeHarnessFile(configFile(home), config, "codex-hook-trust");
  record(next);
}
