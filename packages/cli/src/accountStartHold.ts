/**
 * A new spawn that names an account is refused when the account cannot be used here (startAccountProblem). The refusal
 * ends its start_session, but the spawn's first message is still waiting: a delivery that finds no session starts one
 * itself, and only the start_session said the account was required, so it came up on the machine's default login.
 *
 * A blank start would lose more than the account: the worktree, the model, the effort and the definition with its tool
 * policy ride only in the start_session. So a refused start is saved whole, a delivery holds the message for as long as
 * the account cannot be used, and once it can, the saved start is run again and takes the message. A machine on the
 * shared account pool does not wait: its store moved off the named account, so the start runs on what it carries now.
 *
 * The saved start is kept until a start of the conversation is up, or the session is deleted. A later start that does not
 * require the account replaces it: a switched session falls back to the default login and comes up, with what the saved
 * start says and the switch does not (carriedStart).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { START_STILL_ENDING, START_STOPPED, carryStartArgs } from "@codecast/shared/contracts";
import { heldStartArgs, startAccountProblem } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { StartUnderWayHoldError } from "./pendingDeliveryAdmission.js";
import { BlankStartHoldError } from "./terminalHold.js";

/** A start_session command as it came: its id, and its args as sent. `at`: when it was refused. A start saved before that
 *  was kept has waited for its account since, long enough for its brief to be stale, so it goes on waiting for that one. */
export interface RefusedStart { id: string; args: string; at?: number }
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
/**
 * Conversations whose saved start is running again: it stays saved until that one is up. `stopped`: it must open nothing.
 * `opening`: it is past that check. `deleted`: its session is gone, so nothing of it is saved again.
 */
const replaying = new Map<string, { id: string; stopped: boolean; opening: boolean; deleted: boolean; done: Promise<void> }>();
/** How many kills found a saved start, by conversation: a delivery one of them came in the middle of starts nothing. */
const kills = new Map<string, number>();
/** How long a kill or a switch waits for a replay to stop: worktree setup has no time limit of its own. Tests shorten it. */
export const replayStop = { waitMs: 30_000 };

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
  const replay = replaying.get(conversationId);
  // A stopped replay saves nothing: its start is saved already, or a switch's took its place, or the session is deleted.
  if (replay?.stopped && start?.id === replay.id) return;
  if (!start && (replay || !refusedStart(conversationId))) return;
  save(conversationId, start);
}

/** A start_session came up: its saved start is spent. The answer is its result, with the account it was moved off (heldStartArgs). */
export function startUp(args: string | undefined, result: string): string {
  const { conversation_id, cc_account_left } = JSON.parse(args || "{}");
  recordAccountStart(conversation_id, null);
  return cc_account_left ? JSON.stringify({ ...JSON.parse(result), cc_account_left }) : result;
}

function save(conversationId: string, start: RefusedStart | null): void {
  recorded.set(conversationId, start);
  try {
    fs.mkdirSync(path.dirname(refusedFile()), { recursive: true });
    writeFileAtomic(refusedFile(), JSON.stringify(readRefused())); // 0600: a definition's prompt is in there
  } catch {
    // Held in memory until this daemon restarts.
  }
}

/** What a start_session runs with: while a refused start is saved, what that one says and this one does not (carryStartArgs). */
export function carriedStart(args: string | undefined): Record<string, any> {
  const next = JSON.parse(args || "{}");
  const saved = next.conversation_id ? refusedStart(next.conversation_id) : null;
  return saved ? carryStartArgs(next, JSON.parse(saved.args)) : next;
}

/** Stop a saved start that is running again, and wait for it to end: it opens nothing more. False: it has not ended yet. */
async function stopReplay(conversationId: string): Promise<boolean> {
  const replay = replaying.get(conversationId);
  if (!replay) return true;
  replay.stopped = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), replayStop.waitMs); });
  const ended = await Promise.race([replay.done.then(() => true), late]);
  clearTimeout(timer);
  return ended;
}

/**
 * The args start_session `id` runs with (carriedStart), once a replay it takes the place of has stopped. When the replay does
 * not end in time, or a kill comes during the wait, it starts nothing and becomes the saved start, so what runs next is what
 * was last asked for. A session deleted during the wait starts nothing and keeps nothing.
 */
export async function startArgs(id: string, args: string | undefined, sync: SessionErrors): Promise<Record<string, any>> {
  const conversationId = JSON.parse(args || "{}").conversation_id;
  const replay = replaying.get(conversationId);
  if (!replay || replay.id === id) return carriedStart(args);
  const killsBefore = accountStartKills(conversationId);
  const ended = await stopReplay(conversationId);
  if (replay.deleted) throw new Error(START_STOPPED);
  const next = carriedStart(args);
  const killed = accountStartKills(conversationId) !== killsBefore;
  if (ended && !killed) return next;
  recordAccountStart(conversationId, { id, args: JSON.stringify(next), at: Date.now() });
  const why = killed ? START_STOPPED : START_STILL_ENDING;
  sync?.setSessionError(conversationId, `Not started: ${why}`).catch(() => {});
  throw new Error(why);
}

/** Asked just before a start opens its session: throws when a kill or a newer start stopped it. */
export function requireNotStopped(conversationId: string | undefined): void {
  const replay = conversationId ? replaying.get(conversationId) : undefined;
  if (replay?.stopped) throw new Error("stopped before it opened");
  if (replay) replay.opening = true;
}

/**
 * Before a kill tears `conversationId` down: stop a replay, so the kill never reports success with a pane still to open. The
 * answer is the kill's error. A restart's kill leaves the replay alone, since that is the start it asks for. A replay that
 * hangs once its session is opening does not hold the kill up: what it opened is torn down. A deleted session's saved start
 * goes first, and neither an ending replay nor a switch waiting for one saves it again.
 */
export async function killAccountStart(conversationId: string, cause: unknown): Promise<string | undefined> {
  const replay = replaying.get(conversationId);
  if (replay && (cause === "restart" || cause === "repair")) return new StartUnderWayHoldError().message;
  if (refusedStart(conversationId)) {
    kills.set(conversationId, accountStartKills(conversationId) + 1);
    if (cause === "delete") save(conversationId, null);
  }
  if (replay && cause === "delete") replay.deleted = true;
  return (await stopReplay(conversationId)) || replay?.opening ? undefined : START_STILL_ENDING;
}

/** The session is up elsewhere: forget the saved start if it is one of `ids`, and open nothing from it. A newer one stays. */
export function dropAccountStart(conversationId: string, ids: string[]): void {
  const replay = replaying.get(conversationId);
  if (replay && ids.includes(replay.id)) replay.stopped = true;
  if (ids.includes(refusedStart(conversationId)?.id as string)) save(conversationId, null);
}

/** Read as a delivery begins, for releaseAccountStart to see a kill that came since. */
export function accountStartKills(conversationId: string): number {
  return kills.get(conversationId) ?? 0;
}

/** What a session's readers are told of a refused start: a trigger's pin is its owner's, so it names no account (the log keeps it). */
const shownProblem = (args: Record<string, unknown>, problem: string): string => (args.cc_pin_fixed === true ? "the account this trigger is pinned to is not available on this machine" : problem);

/** Why start_session refuses this start, saved for later and said on the session, or undefined for one that goes ahead. */
export function refuseAccountStart(id: string, args: Record<string, unknown>, conversationId: string | undefined, sync: SessionErrors, log: (line: string) => void): string | undefined {
  const problem = startAccountProblem(args);
  if (!problem) return undefined;
  if (conversationId) recordAccountStart(conversationId, { id, args: JSON.stringify(args), at: Date.now() });
  log(`[REMOTE] start_session refused: ${problem}`);
  if (conversationId) sync?.setSessionError(conversationId, `Not started: ${shownProblem(args, problem)}`).catch(() => {});
  return `Not started: ${shownProblem(args, problem)}`;
}

/**
 * Keep a start_session that could not go ahead for a reason that may pass (the no-memory flag could not be learned), as it
 * was asked: a delivery runs it again, whole, once it can. Says why on the session, and returns the command's error.
 */
export function keepStart(id: string, args: Record<string, unknown>, conversationId: string | undefined, error: string, sync: SessionErrors): string {
  if (!conversationId) return error;
  recordAccountStart(conversationId, { id, args: JSON.stringify(args) });
  sync?.setSessionError(conversationId, error).catch(() => {});
  return error;
}

/**
 * A delivery or a restart found no session for `conversationId`. When its start was refused for an account, run that start again
 * and answer true once it is up, or throw the hold that keeps the message waiting. False: no start was refused. `killsBefore`:
 * accountStartKills as the delivery began. Nothing is awaited between that check and the replay a later kill can stop.
 */
export async function releaseAccountStart(conversationId: string, sync: SessionErrors, daemon: StartRunner, killsBefore = accountStartKills(conversationId)): Promise<boolean> {
  if (replaying.has(conversationId)) throw new StartUnderWayHoldError();
  if (accountStartKills(conversationId) !== killsBefore) throw new BlankStartHoldError("claude", START_STOPPED, "it is tried again within 5 minutes");
  const start = refusedStart(conversationId);
  if (!start) return false;
  const saved = JSON.parse(start.args);
  // A trigger's pin says who pays, so its run waits for that account wherever the machine's store has moved to.
  const ready = heldStartArgs(saved, start.at !== undefined && saved.cc_pin_fixed !== true);
  if ("problem" in ready) {
    sync?.setSessionError(conversationId, `Not started: ${shownProblem(saved, ready.problem)}`).catch(() => {});
    throw new BlankStartHoldError("claude", shownProblem(saved, ready.problem), "it is sent within 5 minutes of the account being ready here");
  }
  const config = daemon.readConfig();
  const { promise: done, resolve: settle } = Promise.withResolvers<void>();
  replaying.set(conversationId, { id: start.id, stopped: false, opening: false, deleted: false, done });
  try {
    // Its refusal was reported under this id, so the server would grant no claim on it: it runs without one. Its new
    // result replaces the refusal, and stamps the worktree on the conversation.
    daemon.forgetProcessedCommand(start.id);
    daemon.primedClaims.set(start.id, Promise.resolve(null));
    if (config) await daemon.executeCommandBatch([{ id: start.id, command: "start_session", args: JSON.stringify({ ...ready.args, owner_only: true }) }], config, "REFUSED START");
  } finally {
    daemon.primedClaims.delete(start.id);
    replaying.delete(conversationId);
    settle();
  }
  // The start said on the session why it did not come up.
  if (!daemon.started(conversationId)) throw new BlankStartHoldError("claude", "its start did not come up", "it is tried again within 5 minutes");
  // A switch gave up waiting while this start's session was opening: it takes that session's place now, unless a kill came since.
  const latest = refusedStart(conversationId);
  if (latest && latest.id !== start.id) return releaseAccountStart(conversationId, sync, daemon, killsBefore);
  recordAccountStart(conversationId, null);
  return true;
}
