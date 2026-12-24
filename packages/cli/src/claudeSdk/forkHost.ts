// A fork of a Claude session opens on the backend of the session it was
// forked from: an SDK parent gives an SDK fork, a tmux parent a tmux fork.
// The daemon calls startForkInSdk from inside autoResumeSessionInner, so the
// start runs as the fork's one in-flight resume: after a live pane was looked
// for, after a missing transcript was rebuilt (under its new session id), and
// where the folder is settled, just before the tmux launch it replaces. A
// seed message, the deferred resume_session behind the fast path and a
// redelivered command join that resume, then find the bound host. An SDK start
// that is refused or does not come up leaves the fork to the tmux launch right
// below the call, as a normal start does.

import { createHash } from "node:crypto";
import type { Config } from "../config/types.js";
import type { ClaudeProfileChoice } from "../claudeProfileLaunch.js";
import { buildLaunchArgs, claudePermissionFlagsFor, getConfiguredAgentArgs, getDefaultParamFlags } from "../launchCommand.js";
import { latestJsonlPermissionModeFromFile } from "../resumeCommand.js";
import type { ClaudeSdkBackend } from "./backend.js";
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
 * The resume option that makes a command's resume a fork of a Claude session on its parent's
 * backend. Only a plain Claude fork gets it: a restart, an agent switch and a fork into another
 * agent resume as they always did.
 */
export function forkResumeOption(command: { fork?: unknown; switch_agent?: unknown; parent_session_id?: unknown; fork_of_session_id?: unknown }, agent: string): { sdkFork?: { parentSessionId?: string } } {
  if (command.fork !== true || command.switch_agent || agent !== "claude") return {};
  // The fast path names the parent as parent_session_id; any other plain fork, under a name older daemons ignore.
  const parent = [command.parent_session_id, command.fork_of_session_id].find((id) => typeof id === "string" && id);
  return { sdkFork: { parentSessionId: parent as string | undefined } };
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
  /** The resume's own transfer wrapper (ResumeOptions.duringTransfer): it keeps the resume's in-flight entry fresh while a step takes its time, and answers "closed" or "superseded" instead when the resume may no longer go on (a kill, another resume took over, the conversation is retired). Absent outside a resume. */
  duringTransfer?: <T>(run: () => Promise<T>) => Promise<T | "superseded" | "closed">;
  /** The account gate a launch holds while it reads the login (the tmux launch takes the same). */
  holdAccount: () => Promise<() => void>;
  log: (line: string) => void;
}

/** Content a resume carries, sent to the conversation's SDK host. Without a message id the content names the send, so a repeated resume does not send it twice. */
export async function sendToSdkHost(backend: Pick<ClaudeSdkBackend, "sessionFor" | "deliver">, conversationId: string, sessionId: string, content: string, messageId?: string): Promise<void> {
  const session = backend.sessionFor(conversationId) ?? sessionId;
  if (content) await backend.deliver(conversationId, messageId ?? `resume-${createHash("sha1").update(`${session}\n${content}`).digest("hex").slice(0, 16)}`, content);
}

/**
 * "started": the fork runs in a host. "owned": a host already ran it. "stopped": the resume may no
 * longer go on, so nothing runs (the caller ends the resume, it does not open tmux). "tmux": the
 * fork opens in a terminal, as before.
 */
export type ForkStart = "started" | "owned" | "tmux" | "stopped";

/** Start a fork's host when its parent ran on the SDK. Called by the one resume of the fork, with its transcript and folder settled. */
export async function startForkInSdk(d: SdkForkDeps, o: {
  conversationId: string;
  sessionId: string;
  cwd: string;
  transcriptPath: string;
  /** What the resume was asked to say to the session, and the id it goes under; sent to the host once it runs. */
  content: string;
  messageId?: string;
  parentSessionId?: string;
  /** The mode a backend switch carries; else the one the transcript last ran in. */
  permissionMode?: string;
}): Promise<ForkStart> {
  const short = o.conversationId.slice(0, 12);
  const send = () => sendToSdkHost(d.backend, o.conversationId, o.sessionId, o.content, o.messageId);
  // A host already runs the fork: it resumes there, never beside it.
  if (d.backend.owns(o.conversationId)) {
    await send();
    return "owned";
  }
  const machineDefault = chooseClaudeBackend(undefined, process.env, d.config.claude_backend);
  if (forkBackend({ parentSessionId: o.parentSessionId, backend: d.backend, parentOnThisMachine: (id) => !!d.findSession(id), machineDefault }) !== "sdk") return "tmux";
  const binary = d.binary();
  const refusal = await d.refusal(binary);
  if (refusal) {
    d.log(`[claude-sdk] fork ${short} starts in tmux: ${refusal}`);
    return "tmux";
  }
  const guard = <T>(run: () => Promise<T>) => (d.duringTransfer ? d.duringTransfer(run) : run());
  const release = await d.holdAccount();
  try {
    // The awaits above can outlast a kill: ask again right before the host is started.
    if (await guard(async () => true) !== true) return "stopped";
    const effort = await d.effort(o.conversationId);
    const started = await guard(() => resumeClaudeInSdk(d, { conversationId: o.conversationId, sessionId: o.sessionId, cwd: o.cwd, binary, permissionMode: o.permissionMode ?? latestJsonlPermissionModeFromFile(o.transcriptPath), effort, transcriptPath: o.transcriptPath }));
    if (started === "closed" || started === "superseded") {
      // The resume ended while the host came up: nothing is left running.
      await d.backend.stop(o.conversationId, { forget: true }).catch(() => {});
      return "stopped";
    }
  } catch (err) {
    // The backend dropped the binding when the host did not come up.
    d.log(`[claude-sdk] host for fork ${short} did not start, resuming in tmux instead: ${err instanceof Error ? err.message : String(err)}`);
    return "tmux";
  } finally {
    release();
  }
  d.log(`[claude-sdk] fork ${short} (${o.sessionId.slice(0, 8)}) runs on the SDK backend, as its parent does`);
  await send();
  return "started";
}
