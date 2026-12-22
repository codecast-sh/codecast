// `cast usage source add|rm|ls`: the usage sources the daemon reads
// (usageSources.ts, externalUsage.ts). A key is read from a hidden prompt or
// piped stdin (`--key`) or from a file (`--key-file`), never from an argument,
// and no line of output, error or log carries it or a URL that failed the policy.
// Loaded lazily by the command in usageCommand.ts.

import * as fs from "fs";
import { collectClaudeProviderProfileDirs } from "./claudeProfileInventory.js";
import { promptHiddenSecret } from "./hiddenSecret.js";
import { limitsGuidanceTip } from "./limitsTip.js";
import { UsageKeyError } from "./usageKeyCli.js";
import { isUsageKey, listUsageKeys } from "./usageKeys.js";
import { checkUsageSourceUrl } from "./usageSourceUrl.js";
import { isKnownAgentClient, knownAgentClients, mappingProblem, sourceUse } from "./usageSourceUse.js";
import { MAX_USAGE_SOURCES, isSourceName, listUsageSources, removeUsageSource, setUsageSource, type SourceMapping } from "./usageSources.js";

export { UsageKeyError as UsageSourceError };

export interface SourceCliDeps {
  profiles: () => Promise<{ id: string }[]>;
  /** A secret from the hidden prompt, or the first line of piped stdin. */
  readKey: (prompt: string) => Promise<string>;
  /** The first line of a key file. Throws a UsageKeyError that names no content. */
  readKeyFile: (file: string) => string;
  log: (line: string) => void;
  /** The one-line offer of the limits guidance, or null (limitsTip.ts). */
  tip?: () => string | null;
}

const MAX_KEY_FILE_BYTES = 4096;

export const defaultSourceCliDeps: SourceCliDeps = {
  profiles: async () => (await collectClaudeProviderProfileDirs()).map((p) => ({ id: p.profile.id })),
  readKey: (prompt) => promptHiddenSecret(prompt),
  readKeyFile: (file) => {
    try {
      if (fs.statSync(file).size > MAX_KEY_FILE_BYTES) throw new Error("big");
      return (fs.readFileSync(file, "utf8").split("\n")[0] ?? "").trim();
    } catch {
      throw new UsageKeyError("cannot read the key file (missing, unreadable or too large)");
    }
  },
  log: (line) => console.log(line),
  tip: () => limitsGuidanceTip(),
};

export interface SourceAddOptions {
  agent?: string;
  profile?: string;
  key?: boolean;
  keyFile?: string;
}

export async function runSourceAdd(name: string, url: string, opts: SourceAddOptions, deps: SourceCliDeps): Promise<void> {
  if (!isSourceName(name)) throw new UsageKeyError("not a valid source name (lowercase letters, digits, . _ -, up to 40)");
  if ((opts.agent === undefined) === (opts.profile === undefined)) throw new UsageKeyError("say what the source is for: exactly one of --agent <client> or --profile <profile>");
  if (opts.key && opts.keyFile !== undefined) throw new UsageKeyError("use --key or --key-file, not both");
  const checked = checkUsageSourceUrl(url);
  if (!checked.ok) throw new UsageKeyError(checked.reason);
  const maps_to: SourceMapping = opts.agent !== undefined ? { kind: "agent", id: opts.agent } : { kind: "profile", id: opts.profile! };
  if (maps_to.kind === "agent" && !isKnownAgentClient(maps_to.id)) throw new UsageKeyError(`unknown agent client "${maps_to.id}": use ${knownAgentClients().join(", ")}`);
  const profileIds = new Set((await deps.profiles()).map((p) => p.id));
  if (maps_to.kind === "profile" && mappingProblem({ maps_to }, profileIds)) throw new UsageKeyError(`no provider profile named "${maps_to.id}" on this machine`);
  const { sources } = listUsageSources();
  if (!sources.some((s) => s.name === name) && sources.length >= MAX_USAGE_SOURCES) throw new UsageKeyError(`at most ${MAX_USAGE_SOURCES} usage sources: remove one first`);
  const other = maps_to.kind === "profile" ? sources.find((s) => s.name !== name && s.maps_to.kind === "profile" && s.maps_to.id === maps_to.id) : undefined;
  if (other) throw new UsageKeyError(`profile "${maps_to.id}" is already read by the source "${other.name}": remove it first`);
  let key: string | undefined;
  if (opts.key || opts.keyFile !== undefined) {
    key = (opts.keyFile !== undefined ? deps.readKeyFile(opts.keyFile) : await deps.readKey(`usage key for ${name}: `)).trim();
    if (!isUsageKey(key)) throw new UsageKeyError("that does not look like a key (printable characters, no spaces, 8 to 512 long)");
  }
  try {
    setUsageSource(name, { url, ...(key !== undefined ? { key } : {}), maps_to });
  } catch (err) {
    throw new UsageKeyError((err as Error).message);
  }
  // A source can be saved and still be set aside: say so now, since the daemon will not ask it.
  const after = listUsageSources().sources;
  const notRead = sourceUse(after, profileIds, new Set(listUsageKeys().map((k) => k.profile))).get(name);
  deps.log(notRead
    ? `Saved the usage source ${name}${key ? " with its key" : ""}, but it is not read: ${notRead.reason}.`
    : `Saved the usage source ${name}${key ? " with its key" : ""}. The daemon reads it on its next poll (every few minutes).`);
  const tip = notRead ? null : deps.tip?.();
  if (tip) deps.log(tip);
}

export async function runSourceRm(name: string, deps: SourceCliDeps): Promise<void> {
  let removed: boolean;
  try {
    removed = removeUsageSource(name);
  } catch (err) {
    throw new UsageKeyError((err as Error).message);
  }
  deps.log(removed ? `Removed the usage source ${name}.` : `No usage source named ${name}.`);
}

export interface SourceRow {
  name: string;
  /** Empty when the entry's URL is refused by the policy. */
  url: string;
  maps_to: SourceMapping;
  key_set: boolean;
  /** "ok", or why the source is not read: a refused entry, an unknown agent, a removed profile, a profile with its own usage key. */
  status: string;
}

export async function runSourceLs(deps: SourceCliDeps, json: boolean): Promise<void> {
  const { sources, unreadable } = listUsageSources();
  const profileIds = new Set((await deps.profiles()).map((p) => p.id));
  const use = sourceUse(sources, profileIds, new Set(listUsageKeys().map((k) => k.profile)));
  const rows: SourceRow[] = sources.map((s) => ({
    name: s.name, url: s.url, maps_to: s.maps_to, key_set: s.has_key, status: use.get(s.name)?.reason ?? "ok",
  }));
  if (json) return deps.log(JSON.stringify({ sources: rows, ...(unreadable ? { problem: unreadable } : {}) }, null, 2));
  if (unreadable) deps.log(unreadable);
  if (!rows.length) return unreadable ? undefined : deps.log("No usage sources. Add one with: cast usage source add <name> <url> --agent <client>");
  const w = (f: (r: SourceRow) => string) => Math.max(...rows.map((r) => f(r).length)) + 2;
  const mapped = (r: SourceRow) => `${r.maps_to.kind} ${r.maps_to.id}`;
  const [nw, uw, mw] = [w((r) => r.name), w((r) => r.url || "(refused)"), w(mapped)];
  for (const r of rows) deps.log(`${r.name.padEnd(nw)}${(r.url || "(refused)").padEnd(uw)}${mapped(r).padEnd(mw)}${r.key_set ? "key set" : "no key"}${r.status === "ok" ? "" : `  (${r.status})`}`);
}
