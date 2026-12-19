// Claude Code's first-run setup, kept off every pane the daemon drives.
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

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claudeConfigDirs, defaultClaudeConfigDir } from "./claudeConfigDirs.js";

/** The global config Claude Code reads for a config dir: ~/.claude.json for the default dir, <dir>/.claude.json otherwise. */
export function claudeGlobalConfigPath(configDir: string, home: string = process.env.HOME || os.homedir()): string {
  return path.resolve(configDir) === path.resolve(defaultClaudeConfigDir(home)) ? path.join(home, ".claude.json") : path.join(configDir, ".claude.json");
}

/**
 * Mark first-run setup done in one global config. Returns true when it wrote.
 * A file that does not parse is left alone: Claude Code may be mid-write, and
 * replacing it would drop its whole state.
 */
export function seedClaudeOnboarding(file: string): boolean {
  let config: Record<string, unknown> = {};
  let mode = 0o600;
  try {
    const raw = fs.readFileSync(file, "utf-8");
    mode = fs.statSync(file).mode & 0o777;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    config = parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  // hasCompletedOnboarding is what gates the picker: Claude Code 2.1.353 with it
  // set and no theme key opens straight on the conversation.
  if (config.hasCompletedOnboarding === true) return false;
  const next = { ...config, hasCompletedOnboarding: true, theme: typeof config.theme === "string" && config.theme ? config.theme : "dark" };
  // A symlinked config stays a symlink: write its target.
  try { file = fs.realpathSync(file); } catch {}
  const tmp = `${file}.codecast-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

/** Mark setup done in every config dir Claude Code runs in here. Returns the files it wrote. */
export function ensureClaudeOnboarded(home: string = process.env.HOME || os.homedir()): string[] {
  const written: string[] = [];
  for (const dir of claudeConfigDirs(home)) {
    const file = claudeGlobalConfigPath(dir, home);
    if (seedClaudeOnboarding(file)) written.push(file);
  }
  return written;
}
