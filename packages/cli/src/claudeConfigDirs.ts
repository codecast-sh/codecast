// Every Claude Code config dir on this machine.
//
// Claude Code keeps a session's transcript, its settings (hooks included) and
// its global config in one config dir: ~/.claude by default, or the dir
// CLAUDE_CONFIG_DIR names. People who run several subscriptions side by side
// often give each its own dir (a shell alias per account that sets
// CLAUDE_CONFIG_DIR=~/.claude-account-N). A session started that way writes its
// transcript under <dir>/projects and reads hooks from <dir>/settings.json, so a
// daemon that only knows ~/.claude neither sees it nor hears its hooks.
//
// Another process's environment is not readable on macOS, so the dirs are found
// on disk. Claude Code writes its global config to <dir>/.claude.json when
// CLAUDE_CONFIG_DIR is set (the default dir keeps it at ~/.claude.json instead),
// so that file marks a dir Claude Code has run in and tells it apart from a
// backup copy of ~/.claude. The search covers the hidden dirs directly under
// $HOME, which is where people put them; the daemon's own CLAUDE_CONFIG_DIR is
// added because every session it launches inherits it. Codecast's private
// config dirs (dry runs, subscription calls) live under run dirs, never
// directly under $HOME, so they stay out.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CACHE_MS = 60_000;
let cache: { key: string; at: number; dirs: string[] } | null = null;

function homeDir(): string {
  return process.env.HOME || os.homedir();
}

export function defaultClaudeConfigDir(home: string = homeDir()): string {
  return path.join(home, ".claude");
}

/** The hidden dirs under `home` that may be config dirs: each needs a .claude.json to count. */
function configDirCandidates(home: string, entries: fs.Dirent[]): string[] {
  return entries
    .filter((e) => e.name.startsWith(".") && e.name !== ".claude" && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => path.join(home, e.name));
}

/** The extra config dirs: the marked candidates plus CLAUDE_CONFIG_DIR, sorted, the default excluded. */
function selectConfigDirs(home: string, marked: string[], envConfigDir?: string): string[] {
  const found = new Set(marked);
  if (envConfigDir) found.add(path.resolve(envConfigDir.replace(/^~(?=$|\/)/, home)));
  found.delete(defaultClaudeConfigDir(home));
  return [...found].sort();
}

/** Extra config dirs found under `home`, sorted, the default dir excluded. */
export function discoverClaudeConfigDirs(home: string, envConfigDir?: string): string[] {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(home, { withFileTypes: true }); } catch {}
  const marked = configDirCandidates(home, entries).filter((dir) => {
    try { return fs.statSync(path.join(dir, ".claude.json")).isFile(); } catch { return false; }
  });
  return selectConfigDirs(home, marked, envConfigDir);
}

async function discoverClaudeConfigDirsAsync(home: string, envConfigDir?: string): Promise<string[]> {
  let entries: fs.Dirent[] = [];
  try { entries = await fs.promises.readdir(home, { withFileTypes: true }); } catch {}
  const marked: string[] = [];
  for (const dir of configDirCandidates(home, entries)) {
    try { if ((await fs.promises.stat(path.join(dir, ".claude.json"))).isFile()) marked.push(dir); } catch {}
  }
  return selectConfigDirs(home, marked, envConfigDir);
}

function cacheKey(home: string): string {
  return `${home}\0${process.env.CLAUDE_CONFIG_DIR || ""}`;
}

function cachedDirs(key: string): string[] | null {
  return cache && cache.key === key && Date.now() - cache.at < CACHE_MS ? cache.dirs : null;
}

/** ~/.claude first, then every other config dir Claude Code has run in. */
export function claudeConfigDirs(home: string = homeDir()): string[] {
  const key = cacheKey(home);
  const hit = cachedDirs(key);
  if (hit) return hit;
  const dirs = [defaultClaudeConfigDir(home), ...discoverClaudeConfigDirs(home, process.env.CLAUDE_CONFIG_DIR || undefined)];
  cache = { key, at: Date.now(), dirs };
  return dirs;
}

/** The projects dir (transcripts) of every config dir, default first. */
export function claudeProjectsDirs(home: string = homeDir()): string[] {
  return claudeConfigDirs(home).map((d) => path.join(d, "projects"));
}

/** claudeConfigDirs through fs.promises, sharing its cache, for callers that
 *  must not block the event loop (the daemon's background refreshes). `fresh`
 *  reads the disk again, for a caller about to act on a dir. */
export async function claudeConfigDirsAsync(home: string = homeDir(), opts: { fresh?: boolean } = {}): Promise<string[]> {
  const key = cacheKey(home);
  let dirs = opts.fresh ? null : cachedDirs(key);
  if (!dirs) {
    dirs = [defaultClaudeConfigDir(home), ...await discoverClaudeConfigDirsAsync(home, process.env.CLAUDE_CONFIG_DIR || undefined)];
    cache = { key, at: Date.now(), dirs };
  }
  return dirs;
}

/** claudeProjectsDirs through claudeConfigDirsAsync. */
export async function claudeProjectsDirsAsync(home: string = homeDir()): Promise<string[]> {
  return (await claudeConfigDirsAsync(home)).map((d) => path.join(d, "projects"));
}

/** Tests only: forget the cached answer. */
export function resetClaudeConfigDirsCache(): void {
  cache = null;
}

// Provider profile config dirs never leave the machine. Daemon log lines and
// error texts are uploaded, and a transcript path or an fs error would name one,
// so every such text passes through here. Profile discovery registers the dirs.
const profileDirs = new Map<string, string>();

export function rememberClaudeProfileDir(dir: string, id: string): void {
  profileDirs.set(dir, id);
  // A path the OS hands back (a process cwd, an fs error) is the resolved one.
  try { profileDirs.set(fs.realpathSync(dir), id); } catch {}
}

/** `text` with each known profile dir replaced by the profile's id. */
export function redactClaudeProfileDirs(text: string): string {
  // Longest first, so a dir that extends another is not cut at the shorter one.
  for (const [dir, id] of [...profileDirs].sort(([a], [b]) => b.length - a.length)) {
    text = text.split(dir).join(`<claude-profile:${id}>`);
  }
  return text;
}
