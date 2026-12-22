/**
 * A new spawn that names an account is refused when the account cannot be used here (startAccountProblem). The refusal
 * ends its start_session, but the spawn's first message is still waiting: a delivery that finds no session starts one
 * itself, and only the start_session said the account was required, so it came up on the machine's default login.
 *
 * A blank start would lose more than the account: the worktree, the model, the effort and the definition with its tool
 * policy ride only in the start_session. So a refused start is saved whole, a delivery holds the message for as long as
 * the account cannot be used, and once it can, the saved start is run again and takes the message.
 *
 * The saved start is kept until a start of the conversation goes ahead. A later start that does not require the account
 * replaces it: a restarted session falls back to the default login and comes up.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { startAccountProblem } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { PendingDeliveryHeldError } from "./pendingDeliveryAdmission.js";
import { BlankStartHoldError } from "./terminalHold.js";

/** A start_session command as it came: its id, and its args as sent. */
export interface RefusedStart { id: string; args: string }
/** What the daemon runs a command with, for a start that is run again. */
interface StartRunner {
  readConfig(): Config | null;
  forgetProcessedCommand(id: string): void;
  primedClaims: Map<string, Promise<null | object>>;
  executeCommandBatch(cmds: Array<{ id: string; command: string; args?: string }>, config: Config, source: string): Promise<void>;
  started(conversationId: string): boolean;
}
type SessionErrors = { setSessionError(conversationId: string, error: string): Promise<unknown> } | null;

/** This daemon's own answers, for when the file cannot be written. Null: a later start went ahead. */
const recorded = new Map<string, RefusedStart | null>();
/** Conversations whose saved start is running again: it stays saved until that one is up. */
const replaying = new Set<string>();

function refusedFile(): string {
  return codecastPath("refused-account-starts.json");
}

function readRefused(): Record<string, RefusedStart> {
  let saved: Record<string, RefusedStart> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(refusedFile(), "utf-8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) saved = raw;
  } catch {
    // None saved, or the file cannot be read: this daemon's own still hold.
  }
  return Object.fromEntries(Object.entries({ ...saved, ...Object.fromEntries(recorded) }).filter((e): e is [string, RefusedStart] => typeof e[1]?.args === "string"));
}

/** The start `conversationId` was refused, while no later one went ahead. */
export function refusedStart(conversationId: string): RefusedStart | null {
  return readRefused()[conversationId] ?? null;
}

/** Save the start `conversationId` was refused, or null once a start of it goes ahead. */
export function recordAccountStart(conversationId: string, start: RefusedStart | null): void {
  if (!start && (replaying.has(conversationId) || !refusedStart(conversationId))) return;
  recorded.set(conversationId, start);
  try {
    fs.mkdirSync(path.dirname(refusedFile()), { recursive: true });
    writeFileAtomic(refusedFile(), JSON.stringify(readRefused())); // 0600: a definition's prompt is in there
  } catch {
    // Held in memory until this daemon restarts.
  }
}

/** Why start_session refuses this start, saved for later and said on the session, or undefined for one that goes ahead. */
export function refuseAccountStart(start: { id: string; args?: string }, conversationId: string | undefined, sync: SessionErrors, log: (line: string) => void): string | undefined {
  const args = start.args ?? "{}";
  const problem = startAccountProblem(JSON.parse(args));
  if (conversationId) recordAccountStart(conversationId, problem ? { id: start.id, args } : null);
  if (!problem) return undefined;
  log(`[REMOTE] start_session refused: ${problem}`);
  if (conversationId) sync?.setSessionError(conversationId, `Not started: ${problem}`).catch(() => {});
  return `Not started: ${problem}`;
}

/**
 * A delivery or a restart found no session for `conversationId`. When its start was refused for an account, run that start again
 * and answer true once it is up, or throw the hold that keeps the message waiting. False: no start was refused.
 */
export async function releaseAccountStart(conversationId: string, sync: SessionErrors, daemon: StartRunner): Promise<boolean> {
  if (replaying.has(conversationId)) throw new PendingDeliveryHeldError();
  const start = refusedStart(conversationId);
  if (!start) return false;
  const problem = startAccountProblem(JSON.parse(start.args));
  if (problem) {
    sync?.setSessionError(conversationId, `Not started: ${problem}`).catch(() => {});
    throw new BlankStartHoldError("claude", problem, "it is sent within 5 minutes of signing in");
  }
  const config = daemon.readConfig();
  replaying.add(conversationId);
  try {
    // Its refusal was reported under this id, so the server would grant no claim on it: it runs without one. Its new
    // result replaces the refusal, and stamps the worktree on the conversation.
    daemon.forgetProcessedCommand(start.id);
    daemon.primedClaims.set(start.id, Promise.resolve(null));
    if (config) await daemon.executeCommandBatch([{ id: start.id, command: "start_session", args: start.args }], config, "REFUSED START");
  } finally {
    daemon.primedClaims.delete(start.id);
    replaying.delete(conversationId);
  }
  // The start said on the session why it did not come up.
  if (!daemon.started(conversationId)) throw new BlankStartHoldError("claude", "its start did not come up", "it is tried again within 5 minutes");
  recordAccountStart(conversationId, null);
  return true;
}
