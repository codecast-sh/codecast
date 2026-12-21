// The one switch for log uploads. Off when the person opted out of telemetry (the server's `telemetry_opt_out`, which
// every heartbeat answer carries and the daemon keeps in its state file so a restart honours it before its first beat)
// or when CODECAST_TELEMETRY_DISABLED is 1 or true. Local logs go to disk either way: only the upload stops.
// A leaf over the state file, loaded by dynamic import, so the daemon and the CLI both ask the same place.
import * as fs from "fs";
import * as path from "path";
import { defaultConfigDir } from "./config/configDir.js";

const ENV_NAME = "CODECAST_TELEMETRY_DISABLED";
const STATE_FILENAME = "daemon.state";
// Every log line asks, so the file read is memoised for a moment, as the daemon's own state read is.
const MEMO_MS = 1_000;

let memo: { file: string; at: number; optOut: boolean } | null = null;

function stateFile(): string {
  return path.join(defaultConfigDir(), STATE_FILENAME);
}

function readState(file: string): Record<string, unknown> {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    return state && typeof state === "object" ? (state as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** CODECAST_TELEMETRY_DISABLED is 1 or true. */
export function envDisablesTelemetry(): boolean {
  const value = process.env[ENV_NAME]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

function storedOptOut(): boolean {
  const file = stateFile();
  if (memo && memo.file === file && Date.now() - memo.at < MEMO_MS) return memo.optOut;
  const optOut = readState(file).telemetryOptOut === true;
  memo = { file, at: Date.now(), optOut };
  return optOut;
}

/** Whether no log may be uploaded right now. */
export function logUploadsOff(): boolean {
  return envDisablesTelemetry() || storedOptOut();
}

/**
 * Takes the flag a heartbeat answer carries into the state file (only a boolean counts: an old server sends none and
 * leaves the stored value alone). When the person has just opted out it also removes `queueFile`, the persisted upload
 * queue, and returns true so the caller empties its in-memory queue: what was logged before the opt-out is not sent
 * after it, nor after a later opt-in.
 */
export function noteHeartbeat(reply: unknown, queueFile: string): boolean {
  const flag = reply && typeof reply === "object" ? (reply as { telemetry_opt_out?: unknown }).telemetry_opt_out : undefined;
  if (typeof flag !== "boolean") return false;
  const file = stateFile();
  const state = readState(file);
  const was = state.telemetryOptOut === true;
  if (flag !== was) {
    if (flag) state.telemetryOptOut = true;
    else delete state.telemetryOptOut;
    try {
      fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
    } catch {}
  }
  memo = { file, at: Date.now(), optOut: flag };
  if (!flag || was) return false;
  try {
    fs.rmSync(queueFile, { force: true });
  } catch {}
  return true;
}

export interface CliLogExtras {
  metadata?: unknown;
  cli_version: string;
  platform?: string;
}

/** POST one line to /cli/log, unless uploads are off. Never throws. */
export async function postCliLog(siteUrl: string, token: string, level: string, message: string, extras: CliLogExtras): Promise<void> {
  if (logUploadsOff()) return;
  try {
    await fetch(`${siteUrl}/cli/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: token, level, message, platform: process.platform, ...extras }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {}
}
