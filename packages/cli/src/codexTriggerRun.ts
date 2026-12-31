// A trigger's run under a Codex profile: a thread in the profile's own Codex app-server, never a terminal pane, which
// would start codex on the machine's own login. It starts through the one start a session uses (codexThreadStart.ts),
// its prompt goes in as the first message of its conversation (the delivery every message takes), and it ends when its
// turn does. The scheduler holds the lease and the record; this module knows the Codex side.
import { PIN_NEVER_FALLS_BACK } from "@codecast/shared/contracts/triggerAgent";
import type { ApprovalPolicy, CodexAppServer, SandboxMode } from "./codexAppServer.js";
import type { ResolvedCodexProfile } from "./codexProfileLaunch.js";
import { bindCodexThread, createCodexThread, type CodexThreadBindDeps, type CodexThreadStartDeps } from "./codexThreadStart.js";

/** After its prompt was queued, a run whose first turn has not started this long is failed: its delivery did not happen. */
export const FIRST_TURN_MS = 2 * 60_000;
/** How long a run's thread may be gone from the daemon (a new sign-in in the profile's home, a server restart) before the run is failed. */
export const THREAD_BACK_MS = 2 * 60_000;

/** What of the daemon this needs: the pieces of the shared thread start, the profile's server, and the thread events. */
export interface CodexRunHost {
  thread: CodexThreadStartDeps;
  bind: CodexThreadBindDeps;
  /** The profile's server for the conversation, binding the conversation to it, or null. Never the machine's own login. */
  ready(conversationId: string | undefined, profile: ResolvedCodexProfile): Promise<Pick<CodexAppServer, "turnInterrupt"> | null>;
  /** The server a conversation's live thread runs in (its own pin's), or null. */
  serverOf(conversationId: string): Promise<Pick<CodexAppServer, "turnInterrupt"> | null>;
  events: Pick<CodexAppServer, "on" | "off">;
  /** The conversation has a live thread in this daemon. */
  live(conversationId: string): boolean;
  log(line: string): void;
}

/** What the scheduler keeps of a run across a restart (trigger-runs.json). `prompt` says whether its first message is
 *  queued: the one step a restart could interrupt. */
export interface ProfileRunRecord {
  conversationId: string;
  threadId: string;
  profile: string;
  prompt: "created" | "queued";
  /** The queued prompt's message, to withdraw it when the run is failed before it was delivered. */
  messageId?: string;
}

/** The run's own prompt message is the same row however often it is sent: the server answers a repeat with the first. */
export const promptClientId = (taskId: string, threadId: string): string => `run-prompt:${taskId}:${threadId}`;

/** A failure that reached no agent: the pin was not honored, so the run did not start on another login. */
export class ProfileRunStartError extends Error {
  constructor(reason: string) {
    super(`${reason}. ${PIN_NEVER_FALLS_BACK}`);
    this.name = "ProfileRunStartError";
  }
}

/** The text with the profile's home taken out wherever it stands (a Codex error can quote a path it could not read). */
export function withoutHome(text: string, profile: Pick<ResolvedCodexProfile, "home">): string {
  return text.split(profile.home).join("<home>");
}

export interface ProfileRunStart {
  taskId: string;
  profile: ResolvedCodexProfile;
  cwd: string;
  prompt: string;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  model?: string;
  effort?: string;
  /** Creates the run's conversation under its thread id and returns its id, or nothing when it may not have one. Throws when the server did not answer. */
  register(threadId: string): Promise<string | undefined>;
  /** Queues the prompt as the conversation's first message under `clientId`, and returns its id (null: refused). */
  send(conversationId: string, prompt: string, clientId: string): Promise<string | null>;
  /** The record changed: the scheduler keeps it. Called before the prompt is sent, so a restart finds the run. */
  record(record: ProfileRunRecord): Promise<void> | void;
}

/**
 * Starts the run: the thread under the profile, its conversation, then its prompt. Throws ProfileRunStartError, with the
 * reason the trigger's log shows, for whatever stops it before the prompt is queued, and then nothing was spent.
 */
export async function startProfileRun(host: CodexRunHost, run: ProfileRunStart): Promise<ProfileRunRecord> {
  const { profile } = run;
  const started = await createCodexThread(host.thread, { profile, cwd: run.cwd, sandbox: run.sandbox, approvalPolicy: run.approvalPolicy, model: run.model, effort: run.effort });
  if (!started.ok) {
    throw new ProfileRunStartError(started.profileError ? withoutHome(started.profileError, profile).replace(/\.$/, "") : `Codex profile "${profile.id}" could not start a thread on this machine`);
  }
  // The conversation is named by its thread, so it exists only now. Without it nothing is sent: a turn nobody can see is spent for nothing.
  const conversationId = await run.register(started.threadId).catch((err) => { throw new ProfileRunStartError(`The run's session could not be created on the server (${err instanceof Error ? err.message : String(err)}), so its prompt was not sent`); });
  if (!conversationId) throw new ProfileRunStartError("The run's session could not be created (its folder is not synced on this machine), so its prompt was not sent");
  // The conversation now runs under the profile in the daemon too: its pin is bound to it, as a start_session binds it.
  const server = await host.ready(conversationId, profile).catch(() => null);
  if (!server) throw new ProfileRunStartError(`Codex profile "${profile.id}" could not be started on this machine`);
  bindCodexThread(host.bind, { conversationId, threadId: started.threadId, cwd: run.cwd, approvalPolicy: run.approvalPolicy, sandbox: run.sandbox, managedSessionId: started.threadId });
  const record: ProfileRunRecord = { conversationId, threadId: started.threadId, profile: profile.id, prompt: "created" };
  await run.record(record);
  return record;
}

/** Queues the run's prompt. Safe to repeat: the message has a fixed id on the conversation, so a second call finds the first. */
export async function sendRunPrompt(run: Pick<ProfileRunStart, "taskId" | "send" | "record">, record: ProfileRunRecord, prompt: string): Promise<ProfileRunRecord> {
  const id = await run.send(record.conversationId, prompt, promptClientId(run.taskId, record.threadId));
  if (!id) throw new ProfileRunStartError("The run's prompt could not be queued, so the run did not start");
  const queued = { ...record, prompt: "queued" as const, messageId: id };
  await run.record(queued);
  return queued;
}

export type RunVerdict =
  | { kind: "running" }
  | { kind: "complete"; summary: string }
  | {
    kind: "fail";
    reason: string;
    /** Its turn, if one runs (or comes back), is to be interrupted: the run is over, its work is not wanted. */
    interrupt?: true;
    /** No turn of the run has been seen: its prompt may still be waiting for delivery, and must be withdrawn before the run is failed. */
    pending?: true;
  };

const RUNNING: RunVerdict = { kind: "running" };

/** How a run's thread went, read from the events of the thread alone. Each way a run ends is one condition below, and the
 *  order they are asked in is the order of `verdict`. */
export class RunProgress {
  private active = new Set<string>();
  private turns = 0;
  private ended?: { status: string; message?: string; at: number };
  private queuedAt?: number;
  /** The prompt is known to be delivered (it could not be withdrawn), so a missing first turn is not an undelivered prompt. */
  private deliveredSeen = false;
  /** When the thread was last seen gone from the daemon, until it is back. */
  private lostSince?: number;
  /** When an adopted run's thread was first seen live in this daemon. */
  private liveSince?: number;

  /** `now` is when this watch began: a start, or an adoption after a restart. */
  constructor(private record: ProfileRunRecord, private startedAt: number, now: number, private adopted: boolean) {
    if (record.prompt === "queued") this.queuedAt = now;
  }

  queued(now: number): void { this.queuedAt = now; this.record = { ...this.record, prompt: "queued" }; }

  /** The prompt could not be withdrawn, so it was delivered: its turn gets another wait to show. */
  delivered(now: number): void { this.deliveredSeen = true; this.queuedAt = now; }

  /** The turns still going, to interrupt when the run is failed. */
  activeTurns(): string[] { return [...this.active]; }

  started(turnId: string): void {
    this.active.add(turnId);
    this.turns++;
    this.ended = undefined; // a turn that follows (a person's reply into the run) is part of it
  }

  completed(turnId: string, status: string, message: string | undefined, now: number): void {
    this.active.delete(turnId);
    if (this.active.size === 0) this.ended = { status, message, at: now };
  }

  /** What the run is now. `live`: its thread is registered in this daemon. `confirmMs`: how long an end must stand before it counts. */
  verdict(now: number, opts: { maxRuntimeMs: number; confirmMs: number; live: boolean }): RunVerdict {
    if (!opts.live) this.lostSince ??= now;
    else { this.lostSince = undefined; this.liveSince ??= now; }
    return this.turnEnded(now, opts.confirmMs) ?? this.pastRuntimeCap(now, opts.maxRuntimeMs) ?? this.noTurnStarted(now) ?? this.threadLost(now) ?? RUNNING;
  }

  private fail(reason: string, how: { interrupt?: true } = {}): RunVerdict {
    return { kind: "fail", reason, ...how, ...(this.turns === 0 && !this.deliveredSeen ? { pending: true as const } : {}) };
  }

  /** The turn ended, and has stood so for the confirm time: a turn a person starts in the conversation before that is part of the run. */
  private turnEnded(now: number, confirmMs: number): RunVerdict | undefined {
    if (!this.ended || this.active.size > 0) return undefined;
    if (now - this.ended.at < confirmMs) return RUNNING;
    const { status, message } = this.ended;
    if (status === "completed") return { kind: "complete", summary: "Agent exited" };
    if (status === "failed") return { kind: "fail", reason: message || "Codex turn failed without an error message" };
    return { kind: "fail", reason: "The run was stopped before it finished" };
  }

  private pastRuntimeCap(now: number, maxRuntimeMs: number): RunVerdict | undefined {
    return now - this.startedAt > maxRuntimeMs ? this.fail(`Exceeded max runtime (${Math.round(maxRuntimeMs / 60000)}min)`, { interrupt: true }) : undefined;
  }

  /** The prompt is queued and no turn has come in time. The wait counts from when it was queued, or for an adopted run from when
   *  its thread is live again here (its turn may have ended while the daemon was down), and again from when it was found delivered. */
  private noTurnStarted(now: number): RunVerdict | undefined {
    const since = this.adopted && !this.deliveredSeen ? this.liveSince : this.queuedAt;
    if (this.turns > 0 || this.record.prompt !== "queued" || since === undefined || now - since <= FIRST_TURN_MS) return undefined;
    return this.fail(this.deliveredSeen
      ? "The run's prompt was delivered, but no turn of it was seen, so its outcome is not known"
      : "The run's first turn did not start: its prompt was not delivered to the thread", { interrupt: true });
  }

  /** The thread has been gone from this daemon for longer than it takes to come back (a new sign-in in the profile's home, a server restart). */
  private threadLost(now: number): RunVerdict | undefined {
    return this.lostSince !== undefined && now - this.lostSince > THREAD_BACK_MS ? this.fail("Agent session ended", { interrupt: true }) : undefined;
  }
}

/** Follows one run's thread events from before its prompt is sent, so a turn that ends at once is not missed. */
export function watchRun(host: CodexRunHost, record: ProfileRunRecord, startedAt: number, adopted: boolean, now = Date.now()): { progress: RunProgress; stop(): void } {
  const progress = new RunProgress(record, startedAt, now, adopted);
  const onStart = (threadId: string, turnId: string) => { if (threadId === record.threadId) progress.started(turnId); };
  const onEnd = (threadId: string, turnId: string, _messages: unknown, status: string, error?: { message?: string } | null) => {
    if (threadId === record.threadId) progress.completed(turnId, status, error?.message, Date.now());
  };
  host.events.on("turnStarted", onStart as never);
  host.events.on("turnCompleted", onEnd as never);
  return { progress, stop: () => { host.events.off("turnStarted", onStart as never); host.events.off("turnCompleted", onEnd as never); } };
}
