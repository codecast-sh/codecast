// Claude Code's own startup screens, kept off every pane the daemon drives:
// its first-run setup, and its one-time offer to make auto mode the default.
//
// A Claude Code whose global config lacks `hasCompletedOnboarding` opens on
// its first-run setup ("Choose the text style that looks best with
// your terminal") instead of the conversation, even under `--resume`. Nothing
// typed there reaches the agent, so a machine that never ran Claude Code by
// hand (a cloud host that adopts sessions, a fresh team Mac) held every message
// for its sessions: three sessions on a codecast cloud host sat on the picker
// from 2026-12-16 to 12-19, their messages deferred as an unreadable screen
// about 170k times a day, and each pane rebuild drew the picker again.
//
// The screen detector, the relaunch cap and the hold reason live in
// tmuxPaneState.ts, on the daemon's boot graph; this half writes files and is
// loaded with import() when a pane needs it.
//
// So the daemon marks setup done in every config Claude Code may read before
// it launches one, and a pane found on the picker anyway is relaunched once the
// config says so. Only missing keys are written: a theme a person chose stays.
//
// The offer ("Make auto mode your default permission mode?") replaces the
// composer when a session starts or resumes under a user default mode other
// than auto, once Anthropic's flags turn it on for the account. Messages queue
// behind it: five sessions on pl1327-a stood on it for up to an hour on
// 2026-12-23. Claude Code records that it was answered as
// `hasSeenAutoDefaultNudge` in the global config, and "No, keep bypass
// permissions" writes that key and nothing else (2.1.356), so writing it first
// is the same No. An offer already open is answered on its pane
// (isClaudeAutoDefaultOffer in tmuxPaneState.ts). Settings do not stop it:
// `skipAutoPermissionPrompt` does nothing from 2.1.353 on, and
// `disableAutoMode` would take auto mode away.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claudeConfigDirs, defaultClaudeConfigDir } from "./claudeConfigDirs.js";

/** The global config Claude Code reads for a config dir: ~/.claude.json for the default dir, <dir>/.claude.json otherwise. */
export function claudeGlobalConfigPath(configDir: string, home: string = process.env.HOME || os.homedir()): string {
  return path.resolve(configDir) === path.resolve(defaultClaudeConfigDir(home)) ? path.join(home, ".claude.json") : path.join(configDir, ".claude.json");
}

/** The keys this config still lacks, or null when it needs nothing. */
function missingStartupKeys(config: Record<string, unknown>): Record<string, unknown> | null {
  const missing: Record<string, unknown> = {};
  // hasCompletedOnboarding is what gates the picker: Claude Code 2.1.353 with it
  // set and no theme key opens straight on the conversation.
  if (config.hasCompletedOnboarding !== true) {
    missing.hasCompletedOnboarding = true;
    if (typeof config.theme !== "string" || !config.theme) missing.theme = "dark";
  }
  if (config.hasSeenAutoDefaultNudge !== true) missing.hasSeenAutoDefaultNudge = true;
  return Object.keys(missing).length > 0 ? missing : null;
}

/** The parsed config ({} when there is no file), or null when it must be left alone. */
function readGlobalConfig(file: string): { config: Record<string, unknown>; mode: number } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { config: parsed, mode: fs.statSync(file).mode & 0o777 };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { config: {}, mode: 0o600 } : null;
  }
}

// Claude Code writes this file under a `<file>.lock` directory, and every
// session on the machine shares the file. Seeding takes the same lock, so
// neither side drops the other's write. A lock this old was left by a process
// that died: Claude Code clears those itself, so it is passed, never removed.
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 50;

async function withConfigLock(file: string, waitMs: number, write: () => boolean): Promise<boolean> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) return write();
      } catch {} // released between the two calls
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try { return write(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

/**
 * Mark Claude Code's startup screens answered in one global config. Returns
 * true when it wrote. A file that does not parse is left alone: Claude Code may
 * be mid-write, and replacing it would drop its whole state.
 */
export async function seedClaudeStartup(file: string, lockWaitMs = 12_000): Promise<boolean> {
  const before = readGlobalConfig(file);
  if (!before || !missingStartupKeys(before.config)) return false;
  // A symlinked config stays a symlink: its target is written, under the lock
  // Claude Code takes, which sits beside the link (2.1.356).
  let target = file;
  try { target = fs.realpathSync(file); } catch {}
  return withConfigLock(file, lockWaitMs, () => {
    // Read again under the lock: the first read may predate another writer.
    const current = readGlobalConfig(target);
    const missing = current && missingStartupKeys(current.config);
    if (!missing) return false;
    const tmp = `${target}.codecast-${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...current.config, ...missing }, null, 2), { mode: current.mode });
      fs.renameSync(tmp, target);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return false;
    }
  });
}

/** Mark the startup screens answered in every config dir Claude Code runs in here. Returns the files it wrote. */
export async function ensureClaudeOnboarded(home: string = process.env.HOME || os.homedir()): Promise<string[]> {
  const written: string[] = [];
  for (const dir of claudeConfigDirs(home)) {
    const file = claudeGlobalConfigPath(dir, home);
    if (await seedClaudeStartup(file)) written.push(file);
  }
  return written;
}
