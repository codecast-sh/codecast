import * as fs from "node:fs";
import * as path from "node:path";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { machineCodexHome } from "./codexAuthDecode.js";
import { execFileAsync, whichBin } from "./proc.js";

/** Launches Codex without the shared server. Every Codex that has the server has the flag. */
const NO_SHARED_SERVER_FLAG = "--no-daemon";

const flagKnown = new Map<string, { mtimeMs: number; known: boolean }>();

async function knowsFlag(binary: string, help: (bin: string) => Promise<string>): Promise<boolean> {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(whichBin(binary, agentSpawnPath()) ?? binary).mtimeMs; } catch {}
  const cached = flagKnown.get(binary);
  if (cached && cached.mtimeMs === mtimeMs) return cached.known;
  try {
    const known = (await help(binary)).includes(NO_SHARED_SERVER_FLAG);
    flagKnown.set(binary, { mtimeMs, known });
    return known;
  } catch {
    // A loaded machine timed out. Asked again next time; a Codex too old for the flag is the rarer case.
    return true;
  }
}

/**
 * The words that keep a Codex terminal codecast opens off the shared server. That server runs every session's commands
 * and hooks with the environment of the shell that first started it. On 2027-01-02 it had been started from another
 * session's shell ten days before: a landing's driver, reopened after a daemon update, read that session's id as its
 * own, took itself for a stranger and parked its landing (ct-123617).
 */
export async function ownServerArgs(
  agentType: string,
  args: readonly string[],
  binary = "codex",
  help: (bin: string) => Promise<string> = async (bin) => (await execFileAsync(bin, ["--help"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: agentSpawnPath() } })).stdout,
): Promise<string[]> {
  const end = args.indexOf("--"); // what follows is the prompt
  if (agentType !== "codex" || (end < 0 ? args : args.slice(0, end)).some((a) => a === NO_SHARED_SERVER_FLAG || a === "--remote" || a.startsWith("--remote="))) return [];
  return (await knowsFlag(binary, help)) ? [NO_SHARED_SERVER_FLAG] : [];
}

/** The shared server lets go of a session 60 seconds after its last terminal closes (measured on 0.180). */
const LOCK_WAIT_MS = 75_000;

/**
 * Whether a Codex has this session open for writing; "unknown" when lsof is missing or was cut short. A Codex that
 * crashed leaves the lock file behind, held by nobody.
 */
export async function sessionLocked(threadId: string): Promise<boolean | "unknown"> {
  const file = path.join(machineCodexHome(), "thread-writer-locks", `${threadId}.lock`);
  if (!fs.existsSync(file)) return false;
  try {
    return (await execFileAsync("lsof", ["-t", "--", file], { encoding: "utf8", timeout: 15_000 })).stdout.trim() !== "";
  } catch (err) {
    return (err as { code?: unknown }).code === 1 ? false : "unknown"; // exit 1 is lsof's "nobody"
  }
}

/**
 * ownServerArgs for reopening a session. A Codex of its own cannot open one the shared server still holds: it shows
 * "This conversation is open in another app" and takes no message. So this waits for the server to let go, and a session
 * still held then (its turn is running there, or a person has it open) is opened through the server. When nobody can say
 * who holds it, it is opened on its own: Codex's open-elsewhere screen ends that resume, to be tried again later.
 */
export async function ownServerResumeArgs(
  agentType: string,
  args: readonly string[],
  binary: string,
  threadId: string,
  log: (line: string) => void,
  deps: { locked?: typeof sessionLocked; waitMs?: number; pollMs?: number; help?: (bin: string) => Promise<string> } = {},
): Promise<string[]> {
  const own = await ownServerArgs(agentType, args, binary, deps.help);
  if (!own.length) return own;
  const locked = deps.locked ?? sessionLocked;
  const start = Date.now();
  while ((await locked(threadId)) === true) {
    if (Date.now() - start >= (deps.waitMs ?? LOCK_WAIT_MS)) {
      log(`Codex session ${threadId.slice(0, 8)} is still open elsewhere; resuming through the shared server`);
      return [];
    }
    await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? 2_000));
  }
  return own;
}
