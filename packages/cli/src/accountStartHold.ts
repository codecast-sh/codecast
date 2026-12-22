/**
 * A new spawn that names an account is refused when the account cannot be used here (startAccountProblem). The refusal
 * ends its start_session, but the spawn's first message is still waiting: a delivery that finds no session starts one
 * itself, and only the start_session said the account was required, so it came up on the machine's default login.
 *
 * A blank start would lose more than the account: the worktree, the model, the effort and the definition with its tool
 * policy ride only in the start_session. So a refused start is saved whole, a delivery holds the message for as long as
 * the account cannot be used, and once it can, the saved start is run again and takes the message.
 *
 * The saved start is kept until a start of the conversation is up, or the session is deleted. A later start that does not
 * require the account replaces it: a switched session falls back to the default login and comes up, with what the saved
 * start says and the switch does not (carriedStart).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fromConvexAgentType } from "@codecast/shared/contracts";
import { startAccountProblem } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { StartUnderWayHoldError } from "./pendingDeliveryAdmission.js";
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

/** This daemon's own answers, for when the file cannot be written. Null: a later start is up. */
const recorded = new Map<string, RefusedStart | null>();
/** Conversations whose saved start is running again: it stays saved until that one is up. `stopped`: it must open nothing. */
const replaying = new Map<string, { id: string; stopped: boolean; done: Promise<void> }>();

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

/** The start `conversationId` was refused, while no later one is up. */
export function refusedStart(conversationId: string): RefusedStart | null {
  return readRefused()[conversationId] ?? null;
}

/** Save the start `conversationId` was refused, or null once a start of it is up. */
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

/**
 * What a start_session runs with. A model, agent or project switch says nothing of how the session was spawned, so while a
 * refused start is saved its worktree and definition carry over, and for the same agent its model and effort. What the new
 * start names itself wins.
 */
export function carriedStart(args: string | undefined): Record<string, any> {
  const next = JSON.parse(args || "{}");
  const saved = next.conversation_id ? refusedStart(next.conversation_id) : null;
  if (!saved) return next;
  const old = JSON.parse(saved.args);
  const sameAgent = fromConvexAgentType(old.agent_type) === fromConvexAgentType(next.agent_type);
  for (const key of ["isolated", "worktree_name", "definition", ...(sameAgent ? ["model", "effort"] : [])]) next[key] ??= old[key];
  return next;
}

/** Stop a saved start that is running again, and wait until it has: it opens nothing more, or what it opened can be torn down. */
async function stopReplay(conversationId: string): Promise<void> {
  const replay = replaying.get(conversationId);
  if (!replay) return;
  replay.stopped = true;
  await replay.done;
}

/** The args start_session `id` runs with (carriedStart), once a replay it takes the place of has stopped. */
export async function startArgs(id: string, args: string | undefined): Promise<Record<string, any>> {
  const conversationId = JSON.parse(args || "{}").conversation_id;
  if (conversationId && replaying.get(conversationId)?.id !== id) await stopReplay(conversationId);
  return carriedStart(args);
}

/** Asked just before a start opens its session: throws when a kill or a newer start stopped it. */
export function requireNotStopped(conversationId: string | undefined): void {
  if (conversationId && replaying.get(conversationId)?.stopped) throw new Error("stopped before it opened");
}

/**
 * Before a kill tears `conversationId` down: stop a replay, so the kill never reports success with a pane still to open. A
 * restart's kill leaves the replay alone, since that is the start it asks for: the answer is its error. A deleted session's
 * saved start goes with it.
 */
export async function killAccountStart(conversationId: string, cause: unknown): Promise<string | undefined> {
  if (replaying.has(conversationId) && (cause === "restart" || cause === "repair")) return new StartUnderWayHoldError().message;
  await stopReplay(conversationId);
  if (cause === "delete") recordAccountStart(conversationId, null);
  return undefined;
}

/** Why start_session refuses this start, saved for later and said on the session, or undefined for one that goes ahead. */
export function refuseAccountStart(id: string, args: Record<string, unknown>, conversationId: string | undefined, sync: SessionErrors, log: (line: string) => void): string | undefined {
  const problem = startAccountProblem(args);
  if (!problem) return undefined;
  if (conversationId) recordAccountStart(conversationId, { id, args: JSON.stringify(args) });
  log(`[REMOTE] start_session refused: ${problem}`);
  if (conversationId) sync?.setSessionError(conversationId, `Not started: ${problem}`).catch(() => {});
  return `Not started: ${problem}`;
}

/**
 * A delivery or a restart found no session for `conversationId`. When its start was refused for an account, run that start again
 * and answer true once it is up, or throw the hold that keeps the message waiting. False: no start was refused.
 */
export async function releaseAccountStart(conversationId: string, sync: SessionErrors, daemon: StartRunner): Promise<boolean> {
  if (replaying.has(conversationId)) throw new StartUnderWayHoldError();
  const start = refusedStart(conversationId);
  if (!start) return false;
  const problem = startAccountProblem(JSON.parse(start.args));
  if (problem) {
    sync?.setSessionError(conversationId, `Not started: ${problem}`).catch(() => {});
    throw new BlankStartHoldError("claude", problem, "it is sent within 5 minutes of signing in");
  }
  const config = daemon.readConfig();
  const { promise: done, resolve: settle } = Promise.withResolvers<void>();
  replaying.set(conversationId, { id: start.id, stopped: false, done });
  try {
    // Its refusal was reported under this id, so the server would grant no claim on it: it runs without one. Its new
    // result replaces the refusal, and stamps the worktree on the conversation.
    daemon.forgetProcessedCommand(start.id);
    daemon.primedClaims.set(start.id, Promise.resolve(null));
    if (config) await daemon.executeCommandBatch([{ id: start.id, command: "start_session", args: start.args }], config, "REFUSED START");
  } finally {
    daemon.primedClaims.delete(start.id);
    replaying.delete(conversationId);
    settle();
  }
  // The start said on the session why it did not come up.
  if (!daemon.started(conversationId)) throw new BlankStartHoldError("claude", "its start did not come up", "it is tried again within 5 minutes");
  recordAccountStart(conversationId, null);
  return true;
}
