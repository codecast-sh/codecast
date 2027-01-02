import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { defaultConfigDir } from "./config/configDir.js";
import { exec } from "./proc.js";
import { isRecognizedAgentComm, processStartSecFromEtime, registrationPredatesProcess } from "./sessionProcessMatcher.js";
import { isTmuxSessionMissingError, tmuxRunAsync } from "./tmux.js";
import { findTmuxSessionsById } from "./tmuxSessionLookup.js";
import type { CreateConversationParams } from "./syncService.js";

const ENRICHED_PATH = [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].filter(Boolean).join(":");
const execAsync = promisify(exec);
const probe = (cmd: string) => execAsync(cmd, { timeout: 10_000, env: { ...process.env, PATH: ENRICHED_PATH } });

// A run is over when its pane's shell has no child process: the launch
// script and the agent under it are both gone, or the pane itself is. Read
// from the process tree, never from the prompt text: a prompt that ends in
// anything but $, % or # (this machine's ends in ":") left every finished run
// sitting until the 10 min cap, where it filed as "Exceeded max runtime" with
// its work done and cost a retry (tr-887, 2026-09-18). A tmux or pgrep
// failure answers "not yet"; the cap still bounds the run.
export async function runPaneFinished(
  tmuxSession: string,
  childrenOf: (pid: string) => Promise<string | null> = paneChildren,
): Promise<boolean> {
  const panes = await tmuxRunAsync(["list-panes", "-t", tmuxSession, "-F", "#{pane_pid}"], { timeout: 3000 });
  if (panes.status !== 0) return isTmuxSessionMissingError(panes);
  const pids = panes.stdout.trim().split(/\s+/).filter(Boolean);
  if (pids.length === 0) return false;
  for (const pid of pids) {
    const children = await childrenOf(pid);
    if (children === null || children.trim()) return false;
  }
  return true;
}

/**
 * The pids under `pid`, "" when it has none, null when the process table could
 * not say. pgrep exits 1 for no match; a timeout or a failed fork under load is
 * not that answer, and reading it as one ended a live run 88 s after its launch
 * at a load of 500 (tr-1474, 2026-10-17). An empty listing is believed only
 * when the same probe can see the pane's own process: under the 2026-12-08 load
 * listers exited 0 with no output at all (`ps aux` gave 0 lines), and each such
 * burst read live runs as finished and killed them (tr-15620).
 */
export async function paneChildren(pid: string, exec: (cmd: string) => Promise<{ stdout: string }> = probe): Promise<string | null> {
  let children: string;
  try {
    children = (await exec(`pgrep -P ${pid}`)).stdout;
  } catch (err) {
    const e = err as { code?: unknown; killed?: boolean; signal?: unknown };
    if (!(e.code === 1 && !e.killed && !e.signal)) return null;
    children = "";
  }
  if (children.trim()) return children;
  try {
    return (await exec(`ps -o pid= -p ${pid}`)).stdout.trim() === pid ? "" : null;
  } catch {
    return null;
  }
}

/**
 * The tmux session now running a run's agent session, when codecast revived it in another pane. A resume after a
 * reboot or a mid-turn death types the agent into a cc-resume-* pane stamped with @codecast_session_id, so the run
 * goes on there while its own pane is gone. Reading the gone pane as the run's end woke the owner with "ended
 * without reporting" two minutes before the revived run reported (tr-1299, 2026-12-08), and freed the lease for
 * an overlapping firing (ct-106429).
 */
export async function revivedRunPane(sessionUuid: string, gone: string): Promise<string | null> {
  const names = await findTmuxSessionsById(sessionUuid, (args) => tmuxRunAsync(args, { timeout: 5000 }));
  return names.find((n) => n !== gone) ?? null;
}

/**
 * The pid of a run's agent while it still runs, from the claim its SessionStart hook wrote
 * (session-registry/<uuid>.json). tmux can lose a live run: under load a per-session server's socket goes
 * missing while the server and the agent in it go on, and has-session answers "no server running" or "No such
 * file". Reading that as the run's end woke tr-4305's owner with "ended without reporting" at 22:07:17Z while
 * pid 50814 worked on and reported at 22:07:46Z (2026-12-14, ct-106429). Only a claim written since the run
 * started counts, and only while the process holding the pid started before that claim was written: a pid freed
 * by a dead agent and handed to another program (agent-shaped by comm, like the `bun` fixture of 2026-09-07)
 * would keep a dead run open and take the runtime cap's SIGTERM. Null when no claim names a live agent, or when
 * its start time cannot be read.
 */
export async function liveRunAgentPid(
  sessionUuid: string,
  startedAt: number,
  registryDir = path.join(defaultConfigDir(), "session-registry"),
  exec: (cmd: string) => Promise<{ stdout: string }> = probe,
): Promise<number | null> {
  const claim = runAgentClaim(sessionUuid, startedAt, registryDir);
  return claim && (await claimHolder(claim, exec)) === "agent" ? claim.pid : null;
}

type AgentClaim = { pid: number; ts: number };

function runAgentClaim(sessionUuid: string, startedAt: number, registryDir: string): AgentClaim | null {
  let claim: { pid?: unknown; ts?: unknown };
  try {
    claim = JSON.parse(fs.readFileSync(path.join(registryDir, `${sessionUuid}.json`), "utf-8"));
  } catch {
    return null;
  }
  const { pid, ts } = claim;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof ts !== "number" || ts * 1000 < startedAt - 60_000) return null;
  return { pid, ts };
}

/** Who holds a claimed pid now: the agent that wrote the claim, another program, or null when ps could not say. */
async function claimHolder({ pid, ts }: AgentClaim, exec: (cmd: string) => Promise<{ stdout: string }>): Promise<"agent" | "other" | null> {
  let row: string;
  let sampledAt: number;
  try {
    row = (await exec(`ps -o etime=,comm= -p ${pid}`)).stdout.trim();
    sampledAt = Date.now();
  } catch {
    return null;
  }
  const m = /^(\S+)\s+(.+)$/.exec(row);
  if (!m) return null;
  if (!isRecognizedAgentComm(m[2])) return "other";
  const startSec = processStartSecFromEtime(m[1], sampledAt);
  if (startSec === null) return null;
  return registrationPredatesProcess(ts, startSec) ? "other" : "agent";
}

/**
 * Whether a run whose pane reads as finished may still have its agent. pgrep can miss a live child while ps sees the
 * pane, and a stall can hold that across both confirming beats: tr-1405 was killed mid-command that way at a load
 * near 1,000, as the daemon's own full ps came back with 0 lines (2026-12-22). Signal 0 asks the kernel about the one
 * pid the run claimed, with no process listing and no fork. When it exists, only a ps row naming another program
 * says the agent is gone; a ps that cannot answer leaves the run open, and the runtime cap bounds it.
 */
export async function runAgentMayLive(
  sessionUuid: string,
  startedAt: number,
  registryDir = path.join(defaultConfigDir(), "session-registry"),
  exec: (cmd: string) => Promise<{ stdout: string }> = probe,
): Promise<boolean> {
  const claim = runAgentClaim(sessionUuid, startedAt, registryDir);
  if (!claim) return false;
  try {
    process.kill(claim.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  return (await claimHolder(claim, exec)) !== "other";
}

/** Where a run's agent went when tmux no longer knows its session: the pane codecast revived it in, or the pid it
 *  still runs as in a server tmux lost. Neither means the run is over. */
export async function lostRunAgent(sessionUuid: string, gone: string, startedAt: number): Promise<{ revivedIn?: string; pid?: number }> {
  const revivedIn = await revivedRunPane(sessionUuid, gone);
  if (revivedIn) return { revivedIn };
  return { pid: (await liveRunAgentPid(sessionUuid, startedAt)) ?? undefined };
}

/** The tmux session and agent session id of every trigger run this daemon's scheduler is running. Their agent runs in
 *  print mode with no composer, so a message typed into one never lands, and neither its pane nor its process may be torn down for that. */
export const runningTriggerRuns = new Set<string>();

/** The name a run under a Codex profile is held by in place of a tmux session: no pane has it, and tmux reads an empty
 *  name as its current session, which an older daemon that adopts the saved run would then end. */
export const profileRunPane = (taskId: string): string => `codecast-cx-${taskId}-no-pane`;

/** Add a run's keys while the scheduler holds it, remove them when it lets go. */
export function markTriggerRun(run: { tmuxSession: string; runSessionUuid?: string }, live: boolean): void {
  for (const key of [run.tmuxSession, run.runSessionUuid]) if (key) live ? runningTriggerRuns.add(key) : runningTriggerRuns.delete(key);
}

/** What this daemon remembers of a run it started. `conversationId` is the row registered before its agent started
 *  (triggerRunRegister.ts), until its transcript syncs. */
export interface RunReceipt { taskId: string; at: number; conversationId?: string }

// Run session uuid -> trigger id for the runs this daemon has live, so the
// transcript sync creates a run's conversation already stamped as that
// trigger's run (conversations.createConversation agent_task_id), nested from
// its first instant rather than a loose card until linkRunConversation lands.
//
// A run's transcript can sync long after the run ends (tr-1423, 2026-10-09: the
// daemon was frozen for minutes, the lease lapsed, and the row was created 18
// minutes later with no stamp, a loose inbox card nobody owned). So an entry
// outlives its run and the daemon: it is kept on disk until the conversation
// exists (forgetTriggerRun) or RUN_SESSION_TTL_MS passes.
export const RUN_SESSION_TTL_MS = 48 * 3600_000;
export const liveRunTasks = new Map<string, RunReceipt>();
export function triggerPromptKey(prompt: string): string {
  return `prompt:${crypto.createHash("sha256").update(prompt).digest("hex")}`;
}

export function triggerRunTaskId(sessionId: string, prompt?: string): string | undefined {
  const known = liveRunTasks.get(sessionId);
  if (known) return known.taskId;
  const receipt = prompt ? liveRunTasks.get(triggerPromptKey(prompt)) : undefined;
  if (!receipt || Date.now() - receipt.at >= RUN_SESSION_TTL_MS) return undefined;
  liveRunTasks.set(sessionId, { ...receipt });
  return receipt.taskId;
}
/** The run's transcript has its conversation, which carries its stamp; nothing left to remember. */
export function forgetTriggerRun(sessionId: string): void {
  liveRunTasks.delete(sessionId);
}

/** Record the row a run was registered as. False once its transcript has synced, which made the mapping itself. */
export function noteRunConversation(sessionId: string, conversationId: string): boolean {
  const receipt = liveRunTasks.get(sessionId);
  if (receipt) receipt.conversationId = conversationId;
  return !!receipt;
}

/**
 * Whether a message to this conversation must wait for a trigger run's transcript. The row exists before the
 * transcript syncs, so delivery finds no session for it, and would start a blank agent beside the real run and give
 * it the message. True while the run is live, and after it while its transcript is on disk still to sync; the sync
 * then maps the conversation to the run's own session. A run that died without a transcript has nothing to wait for.
 */
export function awaitsRunTranscript(conversationId: string, hasTranscript: (sessionId: string) => boolean): boolean {
  for (const [sessionId, receipt] of liveRunTasks) {
    if (receipt.conversationId === conversationId) return runningTriggerRuns.has(sessionId) || hasTranscript(sessionId);
  }
  return false;
}

/** The trigger a transcript is a run of, as the create call's field: matched by the run's session when the scheduler
 *  knew it, else by the prompt the run was started with, which is the first user message of its transcript. A client
 *  whose session id is unknown up front (everything but Claude) is linked this way. */
export function runLink(sessionId: string, messages: ReadonlyArray<{ role?: string; content?: string }>): { agentTaskId?: string } {
  const first = messages.find((m) => m.role === "user");
  const agentTaskId = triggerRunTaskId(sessionId, first?.content);
  return agentTaskId ? { agentTaskId } : {};
}

/** `syncService.createConversation` for a session the daemon found in a client's own store, naming the trigger it ran for
 *  when its first message is the prompt a trigger run was started with (runLink). */
export function createRunConversation<R>(
  sync: { createConversation: (params: CreateConversationParams) => R },
  messages: ReadonlyArray<{ role?: string; content?: string }>,
  args: CreateConversationParams,
): R {
  return sync.createConversation({ ...args, ...runLink(args.sessionId, messages) });
}
