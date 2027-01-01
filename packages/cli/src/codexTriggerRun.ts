// A trigger's run under a Codex profile: a thread in the profile's own app-server, never a pane (which would start codex on
// the machine's own login). It starts through the session's thread start, its prompt is the first message of its
// conversation, and it ends with its turn. The scheduler holds the lease and the record; this module knows the Codex side.
import { PARKED_THREAD_NOT_CONTINUED, PIN_NEVER_FALLS_BACK, resumeClientId } from "@codecast/shared/contracts/triggerAgent";
import type { ApprovalPolicy, CodexAppServer, SandboxMode } from "./codexAppServer.js";
import type { ResolvedCodexProfile } from "./codexProfileLaunch.js";
import type { CodexTurnEnd } from "./codexTurnRecovery.js";
import { bindCodexThread, createCodexThread, type CodexThreadBindDeps, type CodexThreadStartArgs, type CodexThreadStartDeps } from "./codexThreadStart.js";

/** After its prompt was queued, a run whose first turn has not started this long is failed: its delivery did not happen. */
export const FIRST_TURN_MS = 2 * 60_000;
/** How long a run's thread may be gone from the daemon (a new sign-in in the profile's home, a server restart) before the run is failed. */
export const THREAD_BACK_MS = 2 * 60_000;

/** What of the daemon this needs: the shared thread start, the profile's server, and the thread's events and state. */
export interface CodexRunHost {
  thread: CodexThreadStartDeps;
  bind: CodexThreadBindDeps;
  /** The profile's server for the conversation, binding the conversation to it, or null. Never the machine's own login. */
  ready(conversationId: string | undefined, profile: ResolvedCodexProfile): Promise<Pick<CodexAppServer, "turnInterrupt"> | null>;
  /** The server a conversation's live thread runs in, or null. */
  serverOf(conversationId: string): Promise<Pick<CodexAppServer, "turnInterrupt"> | null>;
  events: Pick<CodexAppServer, "on" | "off">;
  /** The conversation has a live thread in this daemon. */
  live(conversationId: string): boolean;
  /** This daemon holds the conversation's thread, live or saved for its recovery to resume. */
  hasThread(conversationId: string): boolean;
  /** The daemon is shutting down: the turns its child reports as interrupted now are for its recovery to continue. */
  shuttingDown(): boolean;
  /** How the turn a restart cut off ended, when the daemon's recovery resumed the thread and found it over: no event says so. Null once another turn starts. */
  recoveredEnd(conversationId: string): CodexTurnEnd | null;
  /** The last turn of the thread as its server holds it (null: it cannot say). Status as Codex names it, `inProgress` while it runs. */
  lastTurn(conversationId: string): Promise<{ status: string; message?: string } | null>;
  log(line: string): void;
}

export interface RunEnd { status: string; message?: string; at: number }

/** An end that needs no confirming: it is older than any confirm time. */
const LONG_AGO = 0;

/** What the scheduler keeps of a run across a restart (trigger-runs.json). */
export interface ProfileRunRecord {
  conversationId: string;
  threadId: string;
  profile: string;
  /** Whether the first message is queued: the one step a restart could interrupt. */
  prompt: "created" | "queued";
  /** The queued prompt's message, to withdraw it when the run is failed before it was delivered. */
  messageId?: string;
  /** The run continues a thread that stopped at a usage limit: its old turns are not the run's. */
  resumed?: true;
  /** The id the prompt is sent under, when it is not the first run's (a resume's, one for each firing). */
  clientId?: string;
  /** A turn of the run was seen. */
  seen?: true;
  /** How the last turn ended, until another starts. A restart inside the confirm time then still finds it. */
  ended?: RunEnd;
}

/** The run's own prompt message is the same row however often it is sent: the server answers a repeat with the first. */
export const promptClientId = (taskId: string, threadId: string): string => `run-prompt:${taskId}:${threadId}`;

/** A failure that reached no agent. By default the pin was not honored, so the run did not start on another login: the reason names
 *  the profile or what it could not read, and the trigger's owner alone reads it as it stands. With `pin: false` it is a reason that
 *  names no account, profile or path: only this code's own words, never a caught error's text, so every reader gets it as it is.
 *  `detail` (a caught error's text, which can hold a path or a name from the system) goes to the daemon's own log and nowhere else. */
export class ProfileRunStartError extends Error {
  readonly detail?: string;
  constructor(reason: string, opts: { pin?: boolean; detail?: string } = {}) {
    super(opts.pin === false ? reason : `${reason}. ${PIN_NEVER_FALLS_BACK}`);
    this.name = "ProfileRunStartError";
    this.detail = opts.detail;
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
  /** The no-memory flag of the session that set the trigger (triggerRunMemory). */
  memory: CodexThreadStartArgs["memory"];
  /** Creates the run's conversation under its thread id and returns its id, or nothing when it may not have one. Throws when the server did not answer. */
  register(threadId: string): Promise<string | undefined>;
  /** Queues the prompt as the conversation's first message under `clientId`, and returns its id (null: refused). */
  send(conversationId: string, prompt: string, clientId: string): Promise<string | null>;
  /** The record changed: the scheduler keeps it. Called before the prompt is sent, so a restart finds the run. */
  record(record: ProfileRunRecord): Promise<void> | void;
}

/** Starts the run: the thread under the profile, then its conversation. Throws ProfileRunStartError (the reason the
 *  trigger's log shows) for whatever stops it before the prompt is queued, and then nothing was spent. */
export async function startProfileRun(host: CodexRunHost, run: ProfileRunStart): Promise<ProfileRunRecord> {
  const { profile } = run;
  const started = await createCodexThread(host.thread, { profile, cwd: run.cwd, sandbox: run.sandbox, approvalPolicy: run.approvalPolicy, model: run.model, effort: run.effort, memory: run.memory });
  if (!started.ok) {
    throw new ProfileRunStartError(started.profileError ? withoutHome(started.profileError, profile).replace(/\.$/, "") : `Codex profile "${profile.id}" could not start a thread on this machine`);
  }
  // The conversation is named by its thread, so it exists only now. Without it nothing is sent: a turn nobody can see is spent for nothing.
  const conversationId = await run.register(started.threadId).catch((err) => { throw new ProfileRunStartError("The run's session could not be created on the server, so its prompt was not sent", { pin: false, detail: err instanceof Error ? err.message : String(err) }); });
  if (!conversationId) throw new ProfileRunStartError("The run's session could not be created (its folder is not synced on this machine), so its prompt was not sent", { pin: false });
  // The conversation now runs under the profile in the daemon too: its pin is bound to it, as a start_session binds it.
  const server = await host.ready(conversationId, profile).catch(() => null);
  if (!server) throw new ProfileRunStartError(`Codex profile "${profile.id}" could not be started on this machine`);
  bindCodexThread(host.bind, { conversationId, threadId: started.threadId, cwd: run.cwd, approvalPolicy: run.approvalPolicy, sandbox: run.sandbox, managedSessionId: started.threadId });
  const record: ProfileRunRecord = { conversationId, threadId: started.threadId, profile: profile.id, prompt: "created" };
  await run.record(record);
  return record;
}

/** What a run that continues a parked thread is given besides a fresh run's: the thread and conversation it stopped in, and the firing. */
export interface ProfileRunResume { conversationId?: string; threadId: string; generation?: number }

/** Takes up the thread a run stopped in at a usage limit. Throws ProfileRunStartError (shown on the trigger's log) when it cannot
 *  be: no thread of it on this machine, no ready server of its profile, or a thread the server's recovery did not bring back. It never starts a thread in its place: the run
 *  already did part of its work, and a new thread would do it twice. Nothing is sent to the thread until this returns. */
export async function resumeProfileRun(host: CodexRunHost, run: Pick<ProfileRunStart, "taskId" | "profile" | "record">, parked: ProfileRunResume): Promise<ProfileRunRecord> {
  const { conversationId, threadId } = parked;
  if (!conversationId) throw new ProfileRunStartError(`The server did not say which session the run continues in, ${PARKED_THREAD_NOT_CONTINUED}`);
  if (!host.hasThread(conversationId)) throw new ProfileRunStartError(`The run's thread is not on this machine, ${PARKED_THREAD_NOT_CONTINUED}`);
  const server = await host.ready(conversationId, run.profile).catch(() => null);
  if (!server) throw new ProfileRunStartError(`The run's thread could not be brought up in its Codex profile on this machine, ${PARKED_THREAD_NOT_CONTINUED}`);
  // readyCodexAppServer waits for the recovery of a saved thread, so a thread that can come back is live now. One that is not
  // was refused its resume (it is tried again on a clock, and at the retry of this firing): nothing is recorded or sent.
  if (!host.live(conversationId)) throw new ProfileRunStartError(`The run's thread could not be resumed on this machine, ${PARKED_THREAD_NOT_CONTINUED}`);
  const record: ProfileRunRecord = { conversationId, threadId, profile: run.profile.id, prompt: "created", resumed: true, clientId: resumeClientId(run.taskId, threadId, parked.generation) };
  await run.record(record);
  return record;
}

/** Queues the run's prompt. Safe to repeat: the message has a fixed id on the conversation, so a second call finds the first. */
export async function sendRunPrompt(run: Pick<ProfileRunStart, "taskId" | "send" | "record">, record: ProfileRunRecord, prompt: string): Promise<ProfileRunRecord> {
  const id = await run.send(record.conversationId, prompt, record.clientId ?? promptClientId(run.taskId, record.threadId));
  if (!id) throw new ProfileRunStartError("The run's prompt could not be queued, so the run did not start", { pin: false });
  const queued = { ...record, prompt: "queued" as const, messageId: id };
  await run.record(queued);
  return queued;
}

export type RunVerdict =
  | { kind: "running" }
  | { kind: "complete"; summary: string }
  /** `unknown`: no end was seen, so how the turn went may be on its server. */
  | { kind: "fail"; reason: string; unknown?: true };

const RUNNING: RunVerdict = { kind: "running" };

/** How a run's thread went, from its events. Each way a run ends is one condition, asked in the order of `verdict`. */
export class RunProgress {
  private active = new Set<string>();
  private turns: number;
  private ended?: RunEnd;
  private queuedAt?: number;
  /** The prompt could not be withdrawn, so a missing first turn is not an undelivered prompt. */
  private deliveredSeen = false;
  /** When the thread was last seen gone from the daemon, until it is back. */
  private lostSince?: number;
  /** When an adopted run's thread was first seen live in this daemon. */
  private liveSince?: number;

  /** `now` is when this watch began: a start, or an adoption after a restart. */
  constructor(private record: ProfileRunRecord, private startedAt: number, now: number, private adopted: boolean) {
    this.turns = record.seen ? 1 : 0;
    // A kill can come before the shutdown flag, so an interrupted end found at adoption is for the recovery and the server to settle.
    this.ended = adopted && record.ended?.status === "interrupted" ? undefined : record.ended;
    if (record.prompt === "queued") this.queuedAt = now;
  }

  /** What the record keeps of the thread's turns. */
  state(): Pick<ProfileRunRecord, "seen" | "ended"> { return { seen: this.turns > 0 ? true : undefined, ended: this.ended }; }

  queued(now: number): void { this.queuedAt = now; this.record = { ...this.record, prompt: "queued" }; }

  /** The prompt could not be withdrawn: its turn gets another wait to show. */
  delivered(now: number): void { this.deliveredSeen = true; this.queuedAt = now; }

  /** No turn has been seen, and the prompt may still be waiting for delivery. */
  undelivered(): boolean { return this.turns === 0 && !this.deliveredSeen; }

  activeTurns(): string[] { return [...this.active]; }

  started(turnId: string): void {
    this.active.add(turnId);
    this.turns++;
    this.ended = undefined; // a turn that follows (a person's reply into the run) is part of it
  }

  /** A turn that stopped for the daemon's shutdown: not an end, its recovery continues it. */
  dropped(turnId: string): void { this.active.delete(turnId); }

  completed(turnId: string, status: string, message: string | undefined, now: number): void {
    this.active.delete(turnId);
    if (this.active.size === 0) this.ended = { status, message, at: now };
  }

  /** The thread's server named its last turn. Completed and failed are certain ends. Any other state is the daemon's own recovery's. */
  learn(last: { status: string; message?: string }, now: number): void {
    this.turns = Math.max(this.turns, 1);
    if (last.status === "completed" || last.status === "failed") this.settled(last);
    else this.lostSince = now;
  }

  /** The turn is over for certain, whatever its status: nothing continues it. */
  settled(end: { status: string; message?: string }): void {
    this.turns = Math.max(this.turns, 1);
    this.active.clear();
    this.ended = { ...end, at: LONG_AGO };
  }

  /** What the run is now. `live`: its thread is registered in this daemon. `confirmMs`: how long an end must stand before it counts. */
  verdict(now: number, opts: { maxRuntimeMs: number; confirmMs: number; live: boolean }): RunVerdict {
    if (!opts.live) this.lostSince ??= now;
    else { this.lostSince = undefined; this.liveSince ??= now; }
    return this.turnEnded(now, opts.confirmMs) ?? this.pastRuntimeCap(now, opts.maxRuntimeMs) ?? this.noTurnStarted(now) ?? this.threadLost(now) ?? RUNNING;
  }

  /** The turn ended and has stood so for the confirm time. A turn a person starts before that is part of the run. */
  private turnEnded(now: number, confirmMs: number): RunVerdict | undefined {
    if (!this.ended || this.active.size > 0) return undefined;
    if (now - this.ended.at < confirmMs) return RUNNING;
    const { status, message } = this.ended;
    if (status === "completed") return { kind: "complete", summary: "Agent exited" };
    if (status === "failed") return { kind: "fail", reason: message || "Codex turn failed without an error message" };
    return { kind: "fail", reason: "The run was stopped before it finished" };
  }

  /** Past the cap. After an outage longer than it the turn may have ended unseen, so its server is asked first (`unknown`). */
  private pastRuntimeCap(now: number, maxRuntimeMs: number): RunVerdict | undefined {
    return now - this.startedAt > maxRuntimeMs ? { kind: "fail", unknown: true, reason: `Exceeded max runtime (${Math.round(maxRuntimeMs / 60000)}min)` } : undefined;
  }

  /** The prompt is queued and no turn came in time, counted from the queueing (an adopted run: from its thread being live again). */
  private noTurnStarted(now: number): RunVerdict | undefined {
    const since = this.adopted && !this.deliveredSeen ? this.liveSince : this.queuedAt;
    if (this.turns > 0 || this.record.prompt !== "queued" || since === undefined || now - since <= FIRST_TURN_MS) return undefined;
    return this.deliveredSeen
      ? { kind: "fail", unknown: true, reason: "The run's prompt could not be withdrawn, and no turn of it was seen, so its outcome is not known" }
      : { kind: "fail", reason: "The run's first turn did not start: its prompt was not delivered to the thread" };
  }

  private threadLost(now: number): RunVerdict | undefined {
    return this.lostSince !== undefined && now - this.lostSince > THREAD_BACK_MS ? { kind: "fail", unknown: true, reason: "Agent session ended" } : undefined;
  }
}

/** Follows the run's thread events from before its prompt is sent, and tells `changed` after each one. Returns the stop. */
export function watchRun(host: CodexRunHost, threadId: string, progress: RunProgress, changed: () => void): () => void {
  const onStart = (thread: string, turnId: string) => { if (thread === threadId) { progress.started(turnId); changed(); } };
  const onEnd = (thread: string, turnId: string, _messages: unknown, status: string, error?: { message?: string } | null) => {
    if (thread !== threadId) return;
    if (status === "interrupted" && host.shuttingDown()) progress.dropped(turnId);
    else progress.completed(turnId, status, error?.message, Date.now());
    changed();
  };
  host.events.on("turnStarted", onStart as never);
  host.events.on("turnCompleted", onEnd as never);
  return () => { host.events.off("turnStarted", onStart as never); host.events.off("turnCompleted", onEnd as never); };
}
