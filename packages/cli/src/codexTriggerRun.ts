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
/** After a daemon restart, how long the thread has to come back before a run that lost it is failed. */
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
  const queued = { ...record, prompt: "queued" as const };
  await run.record(queued);
  return queued;
}

export type RunVerdict =
  | { kind: "running" }
  | { kind: "complete"; summary: string }
  | { kind: "fail"; reason: string; /** the run is still going: its turn is to be interrupted */ interrupt?: true };

/** How a run's thread went, read from the events of the thread alone. */
export class RunProgress {
  private active = new Set<string>();
  private turns = 0;
  private ended?: { status: string; message?: string; at: number };
  private queuedAt?: number;
  private since: number;

  /** `now` is when this watch began: a start, or an adoption after a restart. */
  constructor(private record: ProfileRunRecord, private startedAt: number, now: number, private adopted: boolean) {
    this.since = now;
    if (record.prompt === "queued") this.queuedAt = now;
  }

  queued(now: number): void { this.queuedAt = now; this.record = { ...this.record, prompt: "queued" }; }

  /** The turns still going, to interrupt at the runtime cap. */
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
    if (this.ended && this.active.size === 0) {
      if (now - this.ended.at < opts.confirmMs) return { kind: "running" };
      const { status, message } = this.ended;
      if (status === "completed") return { kind: "complete", summary: "Agent exited" };
      if (status === "failed") return { kind: "fail", reason: message || "Codex turn failed without an error message" };
      return { kind: "fail", reason: "The run was stopped before it finished" };
    }
    if (now - this.startedAt > opts.maxRuntimeMs) return { kind: "fail", reason: `Exceeded max runtime (${Math.round(opts.maxRuntimeMs / 60000)}min)`, interrupt: true };
    if (this.turns === 0 && this.adopted && this.record.prompt === "queued" && opts.live && now - this.since > THREAD_BACK_MS) {
      return { kind: "fail", reason: "The run's turn ended while the daemon was down, so its outcome is not known" };
    }
    if (this.turns === 0 && this.queuedAt !== undefined && now - this.queuedAt > FIRST_TURN_MS && this.record.prompt === "queued") {
      return { kind: "fail", reason: "The run's first turn did not start: its prompt was not delivered to the thread" };
    }
    if (!opts.live && now - this.since > THREAD_BACK_MS) return { kind: "fail", reason: "Agent session ended" };
    return { kind: "running" };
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
