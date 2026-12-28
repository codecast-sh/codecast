// Which session folders the known-value redaction never lists on the event loop, and how it looks into them instead.
// One listing of a Mac's own temp folder took 46 s on the loop; KnownValueStore (knownValueRedaction.ts) lists such
// folders only in the background and looks at their usual .env names directly.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A folder whose listing is left off the loop: a temp folder, or one whose entry is very large. One listing of a Mac's
 * own temp folder (/var/folders/<x>/<y>/T) took 46 s on the loop. Its usual .env names are looked at directly with stat
 * instead, so a session's first message is covered for them; the full listing runs in the background, at most every
 * FULL_LISTING_EVERY_MS.
 */
export const USUAL_ENV_NAMES: readonly string[] = [".env", ".env.local", ...["development", "dev", "production", "prod", "staging", "test", "preview"].flatMap((n) => [`.env.${n}`, `.env.${n}.local`])];
/** st_size of a folder at which it counts as large. An ext4 folder of 5,000 entries reads 132 KiB with short names
 *  (about 11 characters) and 252 KiB with a temp folder's longer ones, so 5,000 entries of any name reach this. */
export const LARGE_DIR_BYTES = 128 * 1024;
/** On macOS a folder's nlink counts its entries too; 5,000 of them make it large. */
export const LARGE_DIR_ENTRIES = 5_000;
/** How often a folder listed only in the background is listed in full; its usual names are looked at on every pass. */
export const FULL_LISTING_EVERY_MS = 10 * 60_000;

const noTrailingSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const withoutPrivate = (p: string) => (p.startsWith("/private/") ? p.slice("/private".length) : p);
/** A Mac's per-user temp folder, whatever TMPDIR the daemon started with (launchd and tmux may give none). */
const MAC_TEMP_RE = /^\/var\/folders\/[^/]+\/[^/]+\/T$/;

/** Every spelling of `p` this compares: as written and by real path, each without a trailing slash and without /private. */
function spellings(p: string): string[] {
  const out = new Set([withoutPrivate(noTrailingSlash(p))]);
  try { out.add(withoutPrivate(noTrailingSlash(fs.realpathSync(p)))); } catch { /* gone, or not readable: as written */ }
  return [...out];
}

/** Whether `dir` is a temp folder: os.tmpdir(), /tmp or /var/tmp by any spelling, or a Mac's own /var/folders/<x>/<y>/T. */
export function isTempFolder(dir: string, tmpdir: string = os.tmpdir()): boolean {
  const temps = new Set([tmpdir, "/tmp", "/var/tmp"].flatMap(spellings));
  return spellings(dir).some((d) => temps.has(d) || MAC_TEMP_RE.test(d));
}

/** Whether a folder's own stat says it has very many entries. A size that says nothing (a small number) leaves it as any other. */
export function isLargeFolder(st: { size: number; nlink: number }, platform: NodeJS.Platform = process.platform): boolean {
  return st.size >= LARGE_DIR_BYTES || (platform === "darwin" && st.nlink >= LARGE_DIR_ENTRIES);
}

/** Whether `dir` is listed only in the background (isTempFolder, isLargeFolder): one stat, never a listing. */
export function listsInBackground(dir: string): boolean {
  if (isTempFolder(dir)) return true;
  try { const st = fs.statSync(dir); return st.isDirectory() && isLargeFolder(st); } catch { return false; }
}

/** The usual .env files in `dir` that are there, looked at one by one with stat, never by listing it. */
export function usualEnvFiles(dir: string): string[] {
  return USUAL_ENV_NAMES.map((n) => path.join(dir, n)).filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}

/** The folder's real path, as written when it cannot be resolved: one key for every spelling of one folder. */
export async function realFolder(dir: string): Promise<string> {
  return fs.promises.realpath(dir).catch(() => dir);
}
