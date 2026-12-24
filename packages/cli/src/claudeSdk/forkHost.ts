// A fork of a Claude session opens on the backend of the session it was
// forked from: an SDK parent gives an SDK fork, a tmux parent a tmux fork. The
// daemon calls startForkInSdk before it resumes the fork's transcript. An
// SDK start that is refused or does not come up leaves the fork to the tmux
// resume, as a normal start does. Once the fork's host is bound to its
// conversation, the daemon's ordinary resume reaches it (autoResumeSession),
// so the fork's seed message, the deferred resume_session behind the fast
// path and a redelivered command all land on the one host.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "../config/types.js";
import type { ClaudeProfileChoice } from "../claudeProfileLaunch.js";
import { buildLaunchArgs, claudePermissionFlagsFor, getConfiguredAgentArgs, getDefaultParamFlags } from "../launchCommand.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { readTranscriptCwd } from "../reconciliation.js";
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
export function forkResumeOption(command: { fork?: unknown; switch_agent?: unknown; parent_session_id?: unknown }, agent: string): { sdkFork?: { parentSessionId?: string } } {
  if (command.fork !== true || command.switch_agent || agent !== "claude") return {};
  return { sdkFork: { parentSessionId: typeof command.parent_session_id === "string" ? command.parent_session_id : undefined } };
}

export interface SdkForkDeps extends SdkResumeDeps {
  backend: Pick<ClaudeSdkBackend, "owns" | "conversationForSession">;
  /** May this resume run on this device now (owner, retired conversation)? */
  allowed: () => Promise<boolean>;
  /** A session's transcript on this machine (findSessionFile). */
  findSession: (sessionId: string) => { path: string; agentType: string } | null;
  /** The folder the tmux resume would run in, or null when it refuses (resolveResumeCwdOrRefuse). */
  resolveCwd: (o: { recordedCwd?: string; cwdOverride?: string; conversationId?: string }) => Promise<string | null>;
  /** The claude this machine's tmux launch runs, and why the SDK cannot use it (sdkBackendRefusal). */
  binary: () => string;
  refusal: (binary: string) => Promise<string | null>;
  /** The conversation's own effort, for a transcript that names none. */
  effort: (conversationId: string) => Promise<string | undefined>;
  log: (line: string) => void;
}

/**
 * `claude --resume` reads the project folder of the cwd it runs in. A fork whose folder maps to
 * another checkout (a moved or remapped path) gets its transcript copied there, as the tmux
 * resume does. The copy lands beside the original's projects root, a profile's included.
 */
function transcriptForCwd(file: string, cwd: string, sessionId: string): string {
  const desired = path.join(path.dirname(path.dirname(file)), claudeProjectDirName(cwd), `${sessionId}.jsonl`);
  if (path.resolve(desired) === path.resolve(file)) return file;
  fs.mkdirSync(path.dirname(desired), { recursive: true });
  fs.copyFileSync(file, desired);
  return desired;
}

export type ForkStart = "started" | "owned" | "tmux";

interface ForkInput { conversationId: string; sessionId: string; parentSessionId?: string; cwdOverride?: string }

// A fork's two commands (the fast path and the deferred resume) can reach the daemon together.
const starting = new Map<string, Promise<ForkStart>>();

/** Start a fork's host when its parent ran on the SDK. "tmux": the fork resumes the usual way. */
export function startForkInSdk(d: SdkForkDeps, o: ForkInput): Promise<ForkStart> {
  const running = starting.get(o.conversationId);
  if (running) return running;
  const run = start(d, o).finally(() => starting.delete(o.conversationId));
  starting.set(o.conversationId, run);
  return run;
}

async function start(d: SdkForkDeps, o: ForkInput): Promise<ForkStart> {
  const short = o.conversationId.slice(0, 12);
  // A host already runs the fork (a redelivered command, the deferred resume): it resumes there, never beside it.
  if (d.backend.owns(o.conversationId)) return "owned";
  const machineDefault = chooseClaudeBackend(undefined, process.env, d.config.claude_backend);
  if (forkBackend({ parentSessionId: o.parentSessionId, backend: d.backend, parentOnThisMachine: (id) => !!d.findSession(id), machineDefault }) !== "sdk") return "tmux";
  // Nothing to resume yet (a rebuilt fork writes its transcript later): the caller comes back with it.
  const found = d.findSession(o.sessionId);
  if (found?.agentType !== "claude" || !(await d.allowed())) return "tmux";
  const binary = d.binary();
  const refusal = await d.refusal(binary);
  if (refusal) {
    d.log(`[claude-sdk] fork ${short} starts in tmux: ${refusal}`);
    return "tmux";
  }
  const cwd = await d.resolveCwd({ recordedCwd: readTranscriptCwd(found.path), cwdOverride: o.cwdOverride, conversationId: o.conversationId });
  if (!cwd) return "tmux";
  try {
    const transcriptPath = transcriptForCwd(found.path, cwd, o.sessionId);
    await resumeClaudeInSdk(d, { conversationId: o.conversationId, sessionId: o.sessionId, cwd, binary, permissionMode: latestJsonlPermissionModeFromFile(transcriptPath), effort: await d.effort(o.conversationId), transcriptPath });
    d.log(`[claude-sdk] fork ${short} (${o.sessionId.slice(0, 8)}) runs on the SDK backend, as its parent does`);
    return "started";
  } catch (err) {
    // The backend dropped the binding when the host did not come up.
    d.log(`[claude-sdk] host for fork ${short} did not start, resuming in tmux instead: ${err instanceof Error ? err.message : String(err)}`);
    return "tmux";
  }
}
