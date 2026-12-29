import * as fs from "node:fs";
import { mayDelete, numberLog } from "./workspace/recordHold.js";

/** The same limit the Mac watchdog's script uses (supervision.ts ROTATE_LOGS_SH). */
export const MAX_LOG_BYTES = 50 * 1024 * 1024;
export const LOG_ROTATE_CHECK_MS = 10 * 60 * 1000;

/**
 * Moves a log past the limit to `<file>.1`, replacing the last one. Every writer
 * of daemon.log appends by path, so the next line starts a new file. On a held
 * host (workspace/recordHold.ts) every copy keeps a number of its own instead.
 */
export function rotateLog(file: string, maxBytes = MAX_LOG_BYTES): boolean {
  try {
    if (fs.statSync(file).size <= maxBytes) return false;
    if (mayDelete(file)) fs.renameSync(file, `${file}.1`);
    else numberLog(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keeps a daemon's log bounded where nothing else does. On a Mac the launchd
 * watchdog rotates it; a Linux host has no watchdog, and its log only grew
 * (658 MB in four months on one).
 */
export function startLogRotation(file: string, opts: { platform?: string; everyMs?: number; maxBytes?: number } = {}): void {
  if ((opts.platform ?? process.platform) === "darwin") return;
  rotateLog(file, opts.maxBytes);
  setInterval(() => rotateLog(file, opts.maxBytes), opts.everyMs ?? LOG_ROTATE_CHECK_MS).unref?.();
}
