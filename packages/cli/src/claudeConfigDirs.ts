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
import { defaultConfigDir } from "./config/configDir.js";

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

const resolveConfigDir = (home: string, dir: string) => path.resolve(dir.replace(/^~(?=$|\/)/, home));

/** The extra config dirs: the marked candidates plus CLAUDE_CONFIG_DIR, sorted, the default excluded. */
function selectConfigDirs(home: string, marked: string[], envConfigDir?: string): string[] {
  const found = new Set(marked);
  if (envConfigDir) found.add(resolveConfigDir(home, envConfigDir));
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

/** A read that failed for a reason other than "nothing there" (permission, I/O): the answer is unknown, not none. */
function absent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The same dirs as claudeConfigDirs, read fresh, and saying whether any part of the search could not be read. Discovery above drops what it cannot
 *  read in silence, which suits a caller that only wants the dirs it can see. A caller that acts on a file because no dir names it (the cleanup of a
 *  deleted temporary session) must treat `unreadable` as "a dir may be there", so it waits and does not decide on a partial list. */
export function claudeConfigDirsChecked(home: string = homeDir()): { dirs: string[]; unreadable: boolean } {
  let unreadable = false;
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(home, { withFileTypes: true }); } catch (err) { if (!absent(err)) unreadable = true; }
  const marked = configDirCandidates(home, entries).filter((dir) => {
    try { return fs.statSync(path.join(dir, ".claude.json")).isFile(); } catch (err) { if (!absent(err)) unreadable = true; return false; }
  });
  return { dirs: [defaultClaudeConfigDir(home), ...selectConfigDirs(home, marked, process.env.CLAUDE_CONFIG_DIR || undefined)], unreadable };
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

/**
 * Whether `file` is `sessionId`'s own transcript: named for it, and really
 * inside the projects dir of one of this machine's config dirs or provider
 * profiles, with symlinks followed on both sides.
 */
export function isClaudeTranscriptOf(file: string, sessionId: string, home: string = homeDir()): boolean {
  if (!path.isAbsolute(file) || path.basename(file) !== `${sessionId}.jsonl`) return false;
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return null; } };
  // A transcript not written yet is judged by the folder it will be in.
  const at = real(file) ?? real(path.dirname(file));
  if (!at) return false;
  const profiles = [...Object.keys(persistedDirs().dirs), ...profileDirs.keys()].filter((d) => path.isAbsolute(d)).map((d) => path.join(d, "projects"));
  return [...claudeProjectsDirs(home), ...profiles].some((root) => {
    const base = real(root);
    return !!base && at.startsWith(base + path.sep);
  });
}

/** The projects dir a Claude started from this process reads and writes: CLAUDE_CONFIG_DIR's, which it inherits, else the default's. */
export function inheritedClaudeProjectsDir(home: string = homeDir()): string {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(dir ? resolveConfigDir(home, dir) : defaultClaudeConfigDir(home), "projects");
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
// The set is kept on disk too: the harness ledger outlives a daemon restart and
// a renamed or deleted profile dir, and still names the path.
const profileDirs = new Map<string, string>();
const DIRS_FILE = "claude-profile-dirs.json";
let persisted: { file: string; dirs: Record<string, string> } | null = null;

function persistedDirs(): { file: string; dirs: Record<string, string> } {
  const file = path.join(defaultConfigDir(), DIRS_FILE);
  if (persisted?.file !== file) {
    let dirs: Record<string, string> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") dirs = parsed;
    } catch {}
    persisted = { file, dirs };
  }
  return persisted;
}

export function rememberClaudeProfileDir(dir: string, id: string): void {
  const forms = [dir];
  // A path the OS hands back (a process cwd, an fs error) is the resolved one.
  try { forms.push(fs.realpathSync(dir)); } catch {}
  // The harness ledger names a file home-relative, so that form leaves too.
  const home = homeDir();
  if (home && dir.startsWith(home + path.sep)) forms.push("~" + dir.slice(home.length));
  let fresh = false;
  for (const form of forms) {
    if (profileDirs.get(form) !== id) { profileDirs.set(form, id); fresh = true; }
  }
  if (fresh) schedulePersist();
}

// Written off the calling thread (discovery runs on the daemon's): the file is
// read again and merged, so another process's dirs are kept.
let persisting: Promise<void> = Promise.resolve();

function schedulePersist(): void {
  const file = path.join(defaultConfigDir(), DIRS_FILE);
  persisting = persisting.then(async () => {
    try {
      let dirs: Record<string, string> = {};
      try {
        const parsed = JSON.parse(await fs.promises.readFile(file, "utf8"));
        if (parsed && typeof parsed === "object") dirs = parsed;
      } catch {}
      const merged = { ...dirs, ...Object.fromEntries(profileDirs) };
      if (Object.keys(merged).length === Object.keys(dirs).length && Object.entries(merged).every(([k, v]) => dirs[k] === v)) return;
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(merged), { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    } catch {}
  });
}

/** Tests only: resolves once the dirs learned so far are on disk. */
export function claudeProfileDirsPersisted(): Promise<void> {
  return persisting;
}

/** Tests only: forget the dirs this process learned, as a new process would. */
export function resetClaudeProfileDirsForTests(): void {
  profileDirs.clear();
  persisted = null;
}

/** `text` with each known profile dir replaced by the profile's id. */
export function redactClaudeProfileDirs(text: string): string {
  const known = new Map([...Object.entries(persistedDirs().dirs), ...profileDirs]);
  // Longest first, so a dir that extends another is not cut at the shorter one.
  for (const [dir, id] of [...known].sort(([a], [b]) => b.length - a.length)) {
    text = text.split(dir).join(`<claude-profile:${id}>`);
  }
  return text;
}
