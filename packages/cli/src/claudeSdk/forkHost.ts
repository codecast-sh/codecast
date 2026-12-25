// A fork of a Claude session opens on the backend of the session it was
// forked from: an SDK parent gives an SDK fork, a tmux parent a tmux fork.
//
// The fork is known by its conversation, never by a session id (a forked-...
// id is rebuilt or copied under a UUID inside the resume). The command that
// asks for it is recorded per conversation (noteForkCommand, from the batch of
// commands, before any command runs), so whichever resume of the conversation
// reaches the decision first, a command's own or a delivery's, sees it.
//
// The daemon calls startForkInSdk from inside autoResumeSessionInner, where
// the tmux launch would start: the live pane was looked for, a missing
// transcript was rebuilt (and the session id may have changed), the folder is
// settled. One start per conversation runs and every resume of it joins the
// outcome, whatever session id it carries. A start that is refused or does not
// come up leaves the fork to the tmux launch right below the call, unless the
// resume may no longer go on ("stopped": nothing runs, and no pane opens). A
// host that cannot be stopped after a failed start is left alone, with no pane
// beside it. The account gate is not held while the host starts (a start can take
// minutes, and a queued account switch would block every launch behind it); start_session
// and a backend switch hold nothing either.

import { createHash } from "node:crypto";
import { fromConvexAgentType } from "@codecast/shared/contracts";
import type { Config } from "../config/types.js";
import type { ClaudeProfileChoice } from "../claudeProfileLaunch.js";
import { buildLaunchArgs, claudePermissionFlagsFor, getConfiguredAgentArgs, getDefaultParamFlags } from "../launchCommand.js";
import { latestJsonlPermissionModeFromFile } from "../resumeCommand.js";
import type { ClaudeSdkBackend } from "./backend.js";
import { noteForkAccount, noteForkFallback } from "./forkNotice.js";
import { chooseClaudeBackend, type ClaudeBackend } from "./select.js";

export interface SdkStartArgs {
  conversationId: string;
  sessionId: string;
  cwd: string;
  binary: string;
  binaryArgs: string[];
  account?: string;
  accountPinBy?: "machine";
  claudeProfile?: ClaudeProfileChoice;
  transcriptPath?: string;
}

/** What a resume of an existing Claude session in an SDK host takes from the daemon. */
export interface SdkResumeDeps {
  config: Config;
  profile: (conversationId: string) => Promise<ClaudeProfileChoice | null>;
  /** `["--model", x]` as the tmux resume of a profile session would carry it. */
  profileModel: (transcriptPath: string | undefined, model: string | undefined) => string[];
  pin: (conversationId: string) => Promise<{ cc_account: string | null; cc_account_auto?: boolean } | null | undefined>;
  sanitize: (args: string[]) => string[];
  start: (o: SdkStartArgs) => Promise<void>;
}

/**
 * The pin a launch of a conversation runs on: the server's answer (accountSwitch.pinForResume), and
 * when that cannot be had, the one on the conversation's row, as the tmux resume falls back. Never
 * the default account while the row names another.
 */
export async function pinOrRow(
  server: { pinForResume(c: string): Promise<{ cc_account: string | null; cc_account_auto?: boolean } | null>; getProjectInfo(c: string, o?: { strict?: boolean }): Promise<{ cc_account: string | null; cc_account_auto?: boolean } | null> } | null | undefined,
  conversationId: string,
): Promise<{ cc_account: string | null; cc_account_auto?: boolean } | null> {
  const pin = await server?.pinForResume(conversationId).catch(() => null);
  if (pin) return pin;
  const row = await server?.getProjectInfo(conversationId, { strict: true }).catch(() => null);
  return row ? { cc_account: row.cc_account ?? null, ...(row.cc_account_auto ? { cc_account_auto: true } : {}) } : null;
}

/**
 * Resume an existing Claude session in an SDK host: the argv of the tmux
 * launch (configured args, permission flags, default params), the profile and
 * the account the resume runs on. The host picks the model and effort the
 * transcript last ran; `effort` is the conversation's own, kept when the
 * transcript names none, as the tmux resume does.
 */
export async function resumeClaudeInSdk(
  d: SdkResumeDeps,
  o: { conversationId: string; sessionId: string; cwd: string; binary: string; permissionMode?: string; effort?: string; transcriptPath?: string },
): Promise<void> {
  const profile = await d.profile(o.conversationId);
  const { binaryArgs } = buildLaunchArgs({
    agentType: "claude",
    modelAlias: profile ? d.profileModel(o.transcriptPath, profile.model)[1] : undefined,
    requestedEffort: o.effort,
    configuredArgs: getConfiguredAgentArgs("claude", d.config),
    permFlags: claudePermissionFlagsFor(o.permissionMode, d.config),
    defaultFlags: getDefaultParamFlags("claude", d.config),
    assignedClaudeSessionId: o.sessionId,
    hasCodexPermissionMode: false,
  });
  const pin = await d.pin(o.conversationId);
  await d.start({
    conversationId: o.conversationId,
    sessionId: o.sessionId,
    cwd: o.cwd,
    binary: o.binary,
    binaryArgs: d.sanitize(binaryArgs),
    account: pin?.cc_account ?? undefined,
    claudeProfile: profile ?? undefined,
    ...(pin?.cc_account_auto ? { accountPinBy: "machine" as const } : {}),
    transcriptPath: o.transcriptPath,
  });
}

/**
 * Where a fork runs. The parent's own binding decides (live or saved, found
 * by its session id). A parent whose transcript is on this machine and has
 * no binding runs in tmux. A fork that names no parent (another agent's
 * session, or a server older than this), or whose parent is on another
 * machine, takes this machine's default.
 */
export function forkBackend(a: {
  parentSessionId: string | undefined;
  backend: Pick<ClaudeSdkBackend, "conversationForSession">;
  parentOnThisMachine: (sessionId: string) => boolean;
  machineDefault: ClaudeBackend;
}): ClaudeBackend {
  if (!a.parentSessionId) return a.machineDefault;
  if (a.backend.conversationForSession(a.parentSessionId)) return "sdk";
  return a.parentOnThisMachine(a.parentSessionId) ? "tmux" : a.machineDefault;
}

/**
 * The fork a command asks for. Only a plain Claude fork qualifies: a restart, an agent switch and a
 * fork into another agent resume as they always did.
 */
export function forkResumeOption(command: { fork?: unknown; switch_agent?: unknown; parent_session_id?: unknown; fork_of_session_id?: unknown }, agent: string): { sdkFork?: { parentSessionId?: string } } {
  if (command.fork !== true || command.switch_agent || agent !== "claude") return {};
  // The fast path names the parent as parent_session_id; any other plain fork, under a name older daemons ignore.
  const parent = [command.parent_session_id, command.fork_of_session_id].find((id) => typeof id === "string" && id);
  return { sdkFork: { parentSessionId: parent as string | undefined } };
}

// A fork is known by its conversation, whose id never changes: the session id does (a forked-... id
// is rebuilt or copied under a UUID mid-resume), and so does the resume that carries it (a delivery
// can start the resume before the fork command reaches this daemon). Per conversation, the daemon
// keeps what the command asked for until the fork settles, and one start that every resume of the
// fork joins.
const INTENT_MS = 10 * 60_000;
const intents = new Map<string, { parentSessionId?: string; at: number }>();
const flights = new Map<string, Promise<ForkStart>>();
// Forks that settled in this process. A fork settles once: the resume_session the server sends when
// its copy completes names the parent again, and must not bring the record back.
const settled = new Set<string>();

/** Record the fork a command asks for, as it arrives (the batch of commands calls it before any command runs). */
export function noteForkCommand(command: { command?: string; args?: string }, now = Date.now()): void {
  noteForkAccount(command, now);
  if ((command.command !== "fork_session" && command.command !== "resume_session") || !command.args) return;
  let args: Record<string, unknown>;
  try { args = JSON.parse(command.args); } catch { return; }
  if (typeof args?.conversation_id !== "string" || !args.conversation_id || settled.has(args.conversation_id)) return;
  const fork = forkResumeOption(args, fromConvexAgentType(args.agent_type as string | undefined)).sdkFork;
  if (fork) intents.set(args.conversation_id, { ...fork, at: now });
}

/** What the conversation's fork asked for, while it has not settled. A record nobody used does not outlive INTENT_MS. */
export function forkIntentOf(conversationId: string, now = Date.now()): { parentSessionId?: string } | undefined {
  const intent = intents.get(conversationId);
  if (intent && now - intent.at >= INTENT_MS) intents.delete(conversationId);
  const live = intents.get(conversationId);
  return live && { parentSessionId: live.parentSessionId };
}

export interface SdkForkDeps extends SdkResumeDeps {
  backend: Pick<ClaudeSdkBackend, "owns" | "conversationForSession" | "stop" | "sessionFor" | "deliver">;
  /** The claude this machine's tmux launch runs, and why the SDK cannot use it (sdkBackendRefusal). */
  binary: () => string;
  refusal: (binary: string) => Promise<string | null>;
  /** A session's transcript on this machine (findSessionFile): where the fork's parent runs. */
  findSession: (sessionId: string) => unknown;
  /** The conversation's own effort, for a transcript that names none. */
  effort: (conversationId: string) => Promise<string | undefined>;
  /** A pane of this conversation that runs now (resolveLiveTmuxTarget). */
  livePane: (conversationId: string, sessionId: string) => Promise<boolean>;
  /** The resume's own transfer wrapper (ResumeOptions.duringTransfer): it keeps the resume's in-flight entry fresh while a step takes its time, and answers "closed" or "superseded" instead when the resume may no longer go on (a kill, another resume took over, the conversation is retired). Absent outside a resume. */
  duringTransfer?: <T>(run: () => Promise<T>) => Promise<T | "superseded" | "closed">;
  log: (line: string) => void;
}

/** Content a resume carries, sent to the conversation's SDK host. Without a message id the content names the send, so a repeated resume does not send it twice. */
export async function sendToSdkHost(backend: Pick<ClaudeSdkBackend, "sessionFor" | "deliver">, conversationId: string, sessionId: string, content: string, messageId?: string): Promise<void> {
  const session = backend.sessionFor(conversationId) ?? sessionId;
  if (content) await backend.deliver(conversationId, messageId ?? `resume-${createHash("sha1").update(`${session}\n${content}`).digest("hex").slice(0, 16)}`, content);
}

/**
 * "started": the fork runs in a host. "owned": a host already ran it. "stopped": the resume may no
 * longer go on, so nothing runs (the caller ends the resume, it does not open tmux). "pane": a
 * terminal already runs the fork (the caller uses it). "tmux": the fork opens in a terminal, as
 * before.
 */
export type ForkStart = "started" | "owned" | "tmux" | "pane" | "stopped";

export interface ForkStartInput {
  conversationId: string;
  /** The session the resume runs now: after a rebuild or a UUID copy, the new id. */
  sessionId: string;
  cwd: string;
  /** The transcript the resume settled on, after the copy and the relocation (its permission mode is the session's). */
  transcriptPath: string;
  /** What the resume was asked to say to the session, and the id it goes under; sent to the host once it runs. */
  content: string;
  messageId?: string;
  /** The mode a backend switch carries; else the one the transcript last ran in. */
  permissionMode?: string;
}

/**
 * Start a fork's host when its parent ran on the SDK. Every resume of the fork calls it from the
 * point where it would launch tmux; the first one starts, the others wait for its outcome (then
 * send their own text, or go on to tmux when the fork is a terminal one). A start that was stopped
 * settles nothing: a resume that waited for it (a restart) asks for itself. The fork's intent is
 * cleared for good once it has settled, so a person who later moves it to the terminal is never
 * pulled back.
 */
export async function startForkInSdk(d: SdkForkDeps, o: ForkStartInput): Promise<ForkStart> {
  const send = () => sendToSdkHost(d.backend, o.conversationId, o.sessionId, o.content, o.messageId);
  const running = flights.get(o.conversationId);
  if (running) {
    const outcome = await running;
    if (outcome === "stopped") return startForkInSdk(d, o);
    if (outcome === "started" || outcome === "owned") await send();
    return outcome;
  }
  // A host already runs the fork: it resumes there, never beside it.
  if (d.backend.owns(o.conversationId)) {
    settleFork(o.conversationId);
    noteForkFallback(o.conversationId, undefined);
    await send();
    return "owned";
  }
  const intent = forkIntentOf(o.conversationId);
  if (!intent) return "tmux";
  const flight = runFork(d, o, intent.parentSessionId, send);
  flights.set(o.conversationId, flight);
  try {
    const outcome = await flight;
    if (outcome !== "stopped") settleFork(o.conversationId);
    return outcome;
  } finally {
    flights.delete(o.conversationId);
  }
}

/** The fork's backend is decided: it runs, or a person switched it by hand. */
export function settleFork(conversationId: string): void {
  intents.delete(conversationId);
  settled.add(conversationId);
}

async function runFork(d: SdkForkDeps, o: ForkStartInput, parentSessionId: string | undefined, send: () => Promise<void>): Promise<ForkStart> {
  const short = o.conversationId.slice(0, 12);
  // Each attempt says its own outcome: what an earlier one noted is stale once this one decides.
  noteForkFallback(o.conversationId, undefined);
  const machineDefault = chooseClaudeBackend(undefined, process.env, d.config.claude_backend);
  if (forkBackend({ parentSessionId, backend: d.backend, parentOnThisMachine: (id) => !!d.findSession(id), machineDefault }) !== "sdk") return "tmux";
  const binary = d.binary();
  const refusal = await d.refusal(binary);
  if (refusal) {
    d.log(`[claude-sdk] fork ${short} starts in tmux: ${refusal}`);
    noteForkFallback(o.conversationId, refusal);
    return "tmux";
  }
  const guard = <T>(run: () => Promise<T>) => (d.duringTransfer ? d.duringTransfer(run) : run());
  let pane = false;
  try {
    // The awaits above can outlast a kill: ask again right before the host is started.
    if (await guard(async () => true) !== true) return "stopped";
    const effort = await d.effort(o.conversationId);
    // Another resume may have launched a pane meanwhile: look once more, right before the start.
    const start = async (a: SdkStartArgs) => { pane = await d.livePane(o.conversationId, o.sessionId); if (!pane) await d.start(a); };
    const started = await guard(() => resumeClaudeInSdk({ ...d, start }, { conversationId: o.conversationId, sessionId: o.sessionId, cwd: o.cwd, binary, permissionMode: o.permissionMode ?? latestJsonlPermissionModeFromFile(o.transcriptPath), effort, transcriptPath: o.transcriptPath }));
    if (started === "closed" || started === "superseded") {
      // The resume ended while the host came up: nothing is left running.
      await d.backend.stop(o.conversationId, { forget: true }).catch(() => {});
      return "stopped";
    }
    if (pane) return "pane";
  } catch (err) {
    d.log(`[claude-sdk] host for fork ${short} did not start: ${err instanceof Error ? err.message : String(err)}`);
    // A throw skips the closing checks of the guard: ask whether the resume may go on, now.
    const may = await guard(async () => true).catch(() => undefined);
    // A throw after the host came up (the binding step) leaves a host without its binding. The tmux
    // resume is the complete path, so the host is stopped for it; one that will not stop is left
    // alone and no pane opens beside it.
    if (d.backend.owns(o.conversationId)) {
      await d.backend.stop(o.conversationId, { forget: true }).catch(() => false);
      if (d.backend.owns(o.conversationId)) return "stopped";
    }
    if (may !== true) return "stopped";
    // Only here does the fork go to a terminal: a host that stayed up, or a resume that may not go on, leaves no word.
    noteForkFallback(o.conversationId, err instanceof Error ? err.message : String(err));
    return "tmux";
  }
  noteForkFallback(o.conversationId, undefined);
  d.log(`[claude-sdk] fork ${short} (${o.sessionId.slice(0, 8)}) runs on the SDK backend, as its parent does`);
  await send();
  return "started";
}
