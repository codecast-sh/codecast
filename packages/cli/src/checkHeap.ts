// The heap a tsc watcher runs with, and how a watcher that died of a full heap
// says so. Pure; check.ts spawns the watcher and reads its log.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installCommandFor } from "./proc.js";

/**
 * A big program needs more heap than node's default. A watch pass holds the
 * old program beside the new one, so it needs well over a full pass: web's
 * full pass reached ~4.1 GB and its incremental passes aborted at 6 GB
 * (2026-11-05). The cap only bites when tsc would otherwise crash. A project
 * that outgrows it gets a larger one in `[heap_gb]` of `.codecast/check.toml`.
 */
export const TSC_HEAP_MB = 8192;
/**
 * Carries an asker's larger heap cap to the watcher: a launchd job keeps only
 * CAST_* and a few other variables (launchdJob.ts), never NODE_OPTIONS.
 */
export const CHECK_HEAP_ENV = "CAST_CHECK_HEAP_MB";
const HEAP_FLAG = /^--max[-_]old[-_]space[-_]size=(\d+)$/;

/** The heap cap, in MB, a NODE_OPTIONS string sets; undefined when it sets none. */
export function heapCapMb(nodeOptions: string | undefined): number | undefined {
  let cap: number | undefined;
  for (const tok of (nodeOptions ?? "").split(/\s+/)) {
    const n = Number(tok.match(HEAP_FLAG)?.[1]);
    if (n > 0) cap = n;
  }
  return cap;
}

/**
 * NODE_OPTIONS for tsc: the caller's own flags, with a heap cap no lower than
 * TSC_HEAP_MB. An agent's `NODE_OPTIONS=--max-old-space-size=7168` once
 * replaced the default outright and lowered the cap the program needs.
 */
export function tscNodeOptions(inherited: string | undefined, extraMb?: string | number): string {
  const cap = Math.max(TSC_HEAP_MB, heapCapMb(inherited) ?? 0, Number(extraMb) || 0);
  const rest = (inherited ?? "").split(/\s+/).filter((t) => t && !HEAP_FLAG.test(t));
  return [...rest, `--max-old-space-size=${cap}`].join(" ");
}

/** A line of a native stack trace (`55: 0x1039d4ef0 Builtins_...`), which V8 prints after a fatal error. */
export const isNativeFrame = (line: string): boolean => /^\s*\d+: 0x[0-9a-f]+ /.test(line);
/** V8's own line for a heap exhaustion: `FATAL ERROR: ... JavaScript heap out of memory`. */
export const isHeapFatal = (line: string): boolean => /heap out of memory|heap limit|FATAL ERROR: .*Allocation failed/i.test(line);

/**
 * The line a watcher ends its log with when tsc died of a full heap, or
 * undefined when it died some other way. An asker reads it as the reason.
 */
export function heapDeath(opts: { project: string; signal: string | null; fatal: string | null; nodeOptions: string; totalBytes?: number }): string | undefined {
  if (!opts.fatal || (opts.signal && opts.signal !== "SIGABRT" && opts.signal !== "SIGTRAP")) return undefined;
  const capMb = heapCapMb(opts.nodeOptions) ?? TSC_HEAP_MB;
  const gb = (mb: number): string => String(Math.round((mb / 1024) * 10) / 10);
  const total = Math.round(((opts.totalBytes ?? os.totalmem()) / 2 ** 30) * 10) / 10;
  return `tsc ran out of memory on ${opts.project} at its ${gb(capMb)} GB heap cap (${opts.fatal.trim()}). ` +
    `Asking again starts a new watcher from the last finished pass; if it hits the cap again, raise it for one check: ` +
    `NODE_OPTIONS=--max-old-space-size=${capMb + 4096} cast check --fresh ${opts.project} (this machine has ${total} GB), ` +
    `or for good: ${opts.project} = ${Math.ceil((capMb + 4096) / 1024)} under [heap_gb] in .codecast/check.toml`;
}

// ---------------------------------------------------------------------------
// The node a tsc watcher runs on. tsc's bin is `#!/usr/bin/env node`, and a watcher inherits the PATH of whatever
// asked: a daemon or flow runner launched with a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin) finds no node even on a
// Mac that has one under Homebrew or a version manager, and every watcher dies at once with
// "env: node: No such file or directory" (a Ship run's Check on Alexander's MacBook, 2026-12-21).
// ---------------------------------------------------------------------------

/** Where node is commonly installed when a bare PATH lacks it, in the order they are tried. */
export function nodeDirs(home = os.homedir(), readdir: (dir: string) => string[] = safeReaddir): string[] {
  // nvm keeps one folder per version: the newest first.
  const nvm = path.join(home, ".nvm/versions/node");
  const versions = readdir(nvm)
    .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => compareVersions(b, a))
    .map((v) => path.join(nvm, v, "bin"));
  return ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".volta/bin"), ...versions, path.join(home, ".local/share/fnm/aliases/default/bin"), path.join(home, ".asdf/shims"), path.join(home, ".local/share/mise/shims")];
}

/**
 * The PATH for tsc: unchanged when a folder on it holds node, else with the first common install folder that does
 * appended. `found` is false when no node is anywhere it looked.
 */
export function pathWithNode(pathEnv: string | undefined, opts: { home?: string; isFile?: (p: string) => boolean; readdir?: (dir: string) => string[] } = {}): { path: string; found: boolean } {
  const isFile = opts.isFile ?? isExecutable;
  const current = (pathEnv ?? "").split(path.delimiter).filter(Boolean);
  if (current.some((dir) => isFile(path.join(dir, "node")))) return { path: current.join(path.delimiter), found: true };
  const extra = nodeDirs(opts.home, opts.readdir).find((dir) => isFile(path.join(dir, "node")));
  return extra ? { path: [...current, extra].join(path.delimiter), found: true } : { path: current.join(path.delimiter), found: false };
}

/**
 * What to do about a machine with no node, in this machine's own words: its package manager's command (Homebrew's
 * `node`; apt, dnf, yum, pacman and apk all call it `nodejs`), or plainly "install Node" when it has none codecast knows.
 * Watchers also run on Linux check hosts (`cast check --elsewhere`), where there is no brew.
 */
export function installNodeWords(): string {
  const cmd = installCommandFor(process.platform === "darwin" ? "node" : "nodejs");
  return cmd ? `install Node (\`${cmd}\`)` : "install Node";
}

/** The start of the line a watcher logs when tsc found no node, which an asker reads as the reason (deathKind: "no-node"). */
export const NO_NODE_PREFIX = "tsc did not start: no node to run it";

/** The whole line, ending with this machine's install words. */
export function noNodeLine(): string {
  const fix = installNodeWords();
  return `${NO_NODE_PREFIX}, on PATH or in ${nodeDirs("~", () => []).filter((d) => !d.includes(".nvm")).join(", ")} or ~/.nvm. ${fix[0]!.toUpperCase()}${fix.slice(1)}, then ask again`;
}

/** Whether tsc's own last words say `env` found no node. */
export const isNoNode = (lines: string[]): boolean => lines.some((l) => /env: ['‘]?node['’]?: No such file or directory/.test(l));

function compareVersions(a: string, b: string): number {
  const pa = a.slice(1).split(".").map(Number);
  const pb = b.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
