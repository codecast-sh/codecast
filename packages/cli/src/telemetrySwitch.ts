// The one switch for log uploads. Off when the person opted out of telemetry (the server's `telemetry_opt_out`, which
// every heartbeat answer carries and the daemon keeps in its state file so a restart honours it before its first beat)
// or when CODECAST_TELEMETRY_DISABLED is 1 or true, here or in the shell that last ran `cast start` or `cast restart`
// (saved as `telemetryEnvDisabled`, since a launchd or systemd daemon never sees that shell). Local logs go to disk
// either way: only the upload stops.
// A leaf over the state file, loaded by dynamic import, so the daemon and the CLI both ask the same place.
import * as fs from "fs";
import * as path from "path";
import { defaultConfigDir } from "./config/configDir.js";
import { envDisablesTelemetry } from "./telemetryEnv.js";

export { envDisablesTelemetry };

const STATE_FILENAME = "daemon.state";
// Every log line asks, so the file read is memoised for a moment, as the daemon's own state read is.
const MEMO_MS = 1_000;

let memo: { file: string; at: number; stored: boolean } | null = null;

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

const storedOff = (state: Record<string, unknown>) => state.telemetryOptOut === true || state.telemetryEnvDisabled === true;

function storedOptOut(): boolean {
  const file = stateFile();
  if (memo && memo.file === file && Date.now() - memo.at < MEMO_MS) return memo.stored;
  const stored = storedOff(readState(file));
  memo = { file, at: Date.now(), stored };
  return stored;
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
  memo = { file, at: Date.now(), stored: storedOff(state) };
  if (!flag || was) return false;
  try {
    fs.rmSync(queueFile, { force: true });
  } catch {}
  return true;
}

/**
 * What `cast start`, `cast restart` and first-run onboarding do with the shell's CODECAST_TELEMETRY_DISABLED: save it in
 * the state file as `telemetryEnvDisabled` (the daemon's own environment may never hold it), or remove the field when
 * it is not set there. No other command calls this, and a heartbeat never touches the field. Turning it on also removes
 * `queueFile`, the persisted upload queue: lines logged before are not sent after it. Returns which way the saved choice
 * flipped ("on" for uploads off, "off" for uploads back on), or null when it did not, so the caller can say so.
 * Best effort, like every state write.
 */
export function saveEnvChoice(queueFile: string, env: NodeJS.ProcessEnv = process.env): "on" | "off" | null {
  const file = stateFile();
  const state = readState(file);
  const was = state.telemetryEnvDisabled === true;
  const now = envDisablesTelemetry(env);
  if (now === was) return null;
  if (now) state.telemetryEnvDisabled = true;
  else delete state.telemetryEnvDisabled;
  try {
    fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch {
    return null;
  }
  memo = { file, at: Date.now(), stored: storedOff(state) };
  if (!now) return "off";
  try {
    fs.rmSync(queueFile, { force: true });
  } catch {}
  return "on";
}

// The account's opt-out (telemetryOptOut, from the server) keeps uploads off whatever the shell says, so with it on
// neither line may say the variable alone decides.
const ENV_CHOICE_NOTICE = {
  on: "Log uploads are now off because CODECAST_TELEMETRY_DISABLED is set. Unset it and run cast restart to turn them back on.",
  off: "Log uploads are back on because CODECAST_TELEMETRY_DISABLED is not 1 or true in this shell. To keep them off, export CODECAST_TELEMETRY_DISABLED=1 and run cast restart.",
  onAccount: "Log uploads are off because CODECAST_TELEMETRY_DISABLED is set. Your account's telemetry opt-out also keeps them off.",
  offAccount: "CODECAST_TELEMETRY_DISABLED is not 1 or true in this shell, but log uploads stay off because your account's telemetry opt-out is on.",
};

/** Saves the shell's choice and prints one line when it flipped, so a restart from another shell never changes it silently. */
export function saveEnvChoiceAndSay(queueFile: string, env: NodeJS.ProcessEnv = process.env, say: (line: string) => void = console.log): void {
  const change = saveEnvChoice(queueFile, env);
  if (!change) return;
  const account = readState(stateFile()).telemetryOptOut === true;
  say(ENV_CHOICE_NOTICE[account ? (change === "on" ? "onAccount" : "offAccount") : change]);
}

export interface CliLogExtras {
  metadata?: unknown;
  cli_version: string;
  platform?: string;
}

/** POST one line to /cli/log with secrets redacted, unless uploads are off. Never throws. */
export async function postCliLog(siteUrl: string, token: string, level: string, message: string, extras: CliLogExtras): Promise<void> {
  if (logUploadsOff()) return;
  try {
    const { redactSecrets, redactSecretsDeep } = await import("./redact.js");
    await fetch(`${siteUrl}/cli/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: token, level, message: redactSecrets(message), platform: process.platform, ...redactSecretsDeep(extras) }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {}
}
