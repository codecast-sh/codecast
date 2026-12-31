// Restarting one session on the account the machine just switched to: stop its
// process so its next start reads the new login, but never one with live work.
import * as fs from "node:fs";
import type { AgentStatus } from "@codecast/shared/contracts";
import type { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import type { HibernationPassIo } from "./daemon.js";
import { limitDialogOnPane } from "./interactivePrompt.js";
import { isPidAlive } from "./pidAlive.js";
import { snapshotProcessTableAsync } from "./processTable.js";
import { classifyTranscriptTail } from "./transcriptTurnStart.js";

export interface AccountSwitchRestartDeps {
  backend(): ClaudeSdkBackend | null;
  io: HibernationPassIo;
  sessionIdOf(conversationId: string): string | undefined;
  /** The Claude process a terminal runs for the session. */
  processOf(sessionId: string): Promise<{ pid: number; tty: string } | null>;
  transcriptOf(sessionId: string): string | undefined;
  readTail(transcript: string): string;
  tailApiError(tail: string): string | null;
  knownStatus(sessionId: string): AgentStatus | undefined;
  paneOfTty(tty: string): Promise<string | null>;
  validTarget(pane: string): boolean;
  screenOf(pane: string): Promise<string>;
  workRefusal(sessionId: string, transcript: string, processStartMs: number): Promise<string | null>;
  parkStoppedSdkHost(sessionId: string, conversationId: string, io: HibernationPassIo): Promise<string | null>;
  /** Stop the session's process and keep its worktree. `ready` is asked right before the stop; "not_ready" when it said no. */
  stop(conversationId: string, sessionId: string | undefined, ready: (() => boolean) | undefined): Promise<{ result?: string }>;
}

export function createAccountSwitchRestart(d: AccountSwitchRestartDeps) {
  /** Whether a terminal's turn is over: its transcript ends on a finished turn or an API error, or the screen shows a limit dialog. A limit dialog leaves the turn open in the transcript, as a running command does, so only the screen tells them apart. */
  async function terminalTurnStopped(transcript: string, tty: string): Promise<boolean> {
    const tail = d.readTail(transcript);
    if (d.tailApiError(tail) !== null || classifyTranscriptTail(tail, { skipLocalCommands: true }) === "idle") return true;
    const pane = await d.paneOfTty(tty);
    if (!pane || !d.validTarget(pane)) return false;
    return limitDialogOnPane(await d.screenOf(pane));
  }

  /**
   * What a restart onto another account would cut in this session's running
   * process (`held`): a turn, a prompt it waits on, a timer, a subagent or a
   * background job. `ready` is the last look before the stop: the same process,
   * still idle, with nothing written or delivered since this read.
   */
  async function accountSwitchHold(conversationId: string, sessionId: string, io: HibernationPassIo): Promise<{ held?: string; ready: () => boolean }> {
    const backend = d.backend()?.isRunning(conversationId) ? d.backend() : null;
    const no = () => false;
    const host = backend?.hostSnapshot(conversationId);
    if (backend && (host?.status !== "idle" || host.pending.length)) return { held: "mid-turn", ready: no };
    const proc = host ? null : await d.processOf(sessionId);
    if (!host && !proc) return { ready: () => !d.backend()?.isRunning(conversationId) };
    const transcript = host ? io.sdkTranscript?.(sessionId) : d.transcriptOf(sessionId);
    if (!transcript) return { held: "transcript-unknown", ready: no };
    const { size, mtimeMs } = fs.statSync(transcript);
    const status = d.knownStatus(sessionId);
    if (proc && !await terminalTurnStopped(transcript, proc.tty)) return { held: "mid-turn", ready: no };
    const startedAt = host ? host.startedAt : Date.parse((await snapshotProcessTableAsync({ timeout: 3000 })).find((p) => p.pid === proc!.pid)?.startedAt ?? "");
    const held = await d.workRefusal(sessionId, transcript, Number.isFinite(startedAt) ? startedAt : -Infinity);
    return {
      held: held ?? undefined,
      ready: () => {
        if (io.deliveryActive(sessionId, conversationId) || d.knownStatus(sessionId) !== status) return false;
        if (host) {
          const live = backend!.hostSnapshot(conversationId);
          if (!live || live.pid !== host.pid || live.startedAt !== host.startedAt || live.claudeSessionId !== host.claudeSessionId || live.status !== "idle" || live.pending.length) return false;
        } else if (!isPidAlive(proc!.pid)) return false;
        const now = fs.statSync(transcript, { throwIfNoEntry: false });
        return now?.size === size && now.mtimeMs === mtimeMs;
      },
    };
  }

  /**
   * Stop a session parked on the old login, so its next start reads the new one.
   * The session goes on, so programs it runs in its own tmux sessions stay up.
   * Only live work and timers keep it running (`held` says which). Being pinned,
   * open in a terminal or just resumed does not: its process would answer on the
   * old account until it ends. A timer that Codecast can take over moves with the park.
   */
  async function restartForAccountSwitch(conversationId: string, hint?: string, overrides: Partial<HibernationPassIo> = {}): Promise<{ stopped: boolean; held?: string }> {
    const sessionId = d.backend()?.sessionFor(conversationId) ?? hint ?? d.sessionIdOf(conversationId);
    const io = { ...d.io, ...overrides };
    const { held, ready } = sessionId
      ? await accountSwitchHold(conversationId, sessionId, io).catch(() => ({ held: "work-unreadable", ready: () => false }))
      : { held: undefined, ready: undefined };
    if (held) {
      if (held !== "local-timer" || !d.backend()?.isRunning(conversationId)) return { stopped: false, held };
      const refused = await d.parkStoppedSdkHost(sessionId!, conversationId, {
        ...io,
        lifecycle: async (conv, session) => {
          const life = await io.lifecycle(conv, session);
          return life && { ...life, inboxPinnedAt: null, hasPendingMessages: false };
        },
      });
      return refused ? { stopped: false, held: refused } : { stopped: true };
    }
    const { result } = await d.stop(conversationId, sessionId, ready);
    if (result === "not_ready") return { stopped: false, held: "evidence-changed" };
    return { stopped: !!result && result !== "no_process" && result !== "no_session" };
  }

  return restartForAccountSwitch;
}
