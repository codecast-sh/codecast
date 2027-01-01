// The scheduler's side of a run under a Codex profile (codexTriggerRun): starting it, following it, and ending its firing.
// The scheduler keeps the lease, the heartbeat and the record on disk, and hands the Codex side to this.
// Loaded by dynamic import, so the daemon's boot graph does not hold it.
import { codexHomeOfKind } from "./codexProfileInventory.js";
import { ProfileRunStartError, RunProgress, THREAD_BACK_MS, resumeProfileRun, sendRunPrompt, startProfileRun, watchRun, withoutHome, type CodexRunHost, type ProfileRunRecord, type ProfileRunStart, type RunVerdict } from "./codexTriggerRun.js";
import type { RegisterTriggerRun } from "./triggerRunRegister.js";
import type { SyncService } from "./syncService.js";
import { readRunPrompt, removeRunFiles, writeRunPrompt } from "./triggerRunFiles.js";

/** A run the scheduler holds: what it keeps on disk and watches by its lease. */
export interface HeldProfileRun {
  taskId: string;
  startedAt: number;
  maxRuntimeMs: number;
  appServer: ProfileRunRecord;
}

export interface ProfileRunsDeps {
  host: () => Promise<CodexRunHost>;
  /** Ends the daemon's own recovery of the conversation's turn, as a remote Escape does, so a failed run is not continued. */
  settle(conversationId: string): Promise<void>;
  sync: Pick<SyncService, "completeTaskRun" | "failTaskRun" | "sendMessageToSession" | "cancelPendingMessage">;
  daemonId: string;
  log: (msg: string, level?: "debug" | "info" | "warn" | "error") => void;
  register?: RegisterTriggerRun;
  untilAnswered<T>(what: string, call: () => Promise<T>): Promise<T>;
  /** The scheduler holds the run (the first time) or keeps its new record. */
  hold(run: HeldProfileRun): void;
  /** The scheduler lets go of a run it holds (its heartbeat, its record). */
  release(taskId: string): void;
  /** How long an end of the run's turn must stand before it counts. */
  confirmMs: number;
  /** Keeps the firing's lease while the run starts, before the scheduler holds it. `lost`: the server took the firing back. */
  keepLease(taskId: string): { stop(): void; lost(): boolean };
}

/** How long past its runtime cap a run waits for the server to answer a withdrawal of its prompt, before it is failed anyway. */
const WITHDRAW_GRACE_MS = 5 * 60_000;

interface Watch extends HeldProfileRun {
  progress: RunProgress;
  /** When this daemon took the run up. */
  openedAt: number;
  /** Not there until the daemon's host answers (an adopted run). */
  host?: CodexRunHost;
  /** The host is being asked for now. */
  asking?: boolean;
  /** Why the host did not answer the last time it was asked. */
  noHost?: string;
  stop?: () => void;
  /** The prompt is being sent now. */
  busy?: boolean;
  /** Why the run cannot go on, found before it could be followed. */
  failure?: string;
}

/** Every home the profile can run in on this machine, so a Codex error that quotes one is shown without it. */
function withoutHomes(text: string, profileId: string): string {
  let out = text;
  for (const kind of ["profile", "machine"] as const) {
    try { out = withoutHome(out, { home: codexHomeOfKind(profileId, kind) }); } catch { /* no such home */ }
  }
  return out;
}

export class ProfileRuns {
  private watches = new Map<string, Watch>();

  constructor(private d: ProfileRunsDeps) {}

  private open(run: HeldProfileRun, adopted: boolean, host?: CodexRunHost): Watch {
    const w: Watch = { ...run, openedAt: Date.now(), progress: new RunProgress(run.appServer, run.startedAt, Date.now(), adopted) };
    this.watches.set(run.taskId, w);
    if (host) this.attach(w, host);
    return w;
  }

  /** Listens to the thread, from before its prompt is sent. */
  private attach(w: Watch, host: CodexRunHost): void {
    w.host = host;
    w.stop = watchRun(host, w.appServer.threadId, w.progress, () => this.keep(w, { ...w.appServer, ...w.progress.state() }));
  }

  /** The one place a run's record changes: the watch and the scheduler both take the new one. */
  private keep(w: Watch, record: ProfileRunRecord): void {
    if (this.watches.get(w.taskId) !== w) return; // a run let go is not held again by a late answer
    if (record.prompt === "queued" && w.appServer.prompt !== "queued") w.progress.queued(Date.now());
    w.appServer = record;
    this.d.hold({ taskId: w.taskId, startedAt: w.startedAt, maxRuntimeMs: w.maxRuntimeMs, appServer: record });
  }

  /** Starts the run. True once it is held and its prompt is sent, or sent again at the next beat (an answer lost on the way).
   *  Otherwise the firing is failed here with the reason, or let go when the server took it back. A run parked at a usage limit
   *  continues in its own thread, and a thread that cannot be taken up fails the firing: it is never started over. */
  async start(task: { _id: string; max_runtime_ms?: number; firing_generation?: number; parked_run_session_uuid?: string; parked_run_conversation_id?: string; parked_run_refusal?: string }, codex: NonNullable<import("./triggerRunLaunch.js").PreparedRunLaunch["codexProfile"]>, prompt: string, cwd: string, memory: ProfileRunStart["memory"]): Promise<boolean> {
    const taskId = String(task._id);
    const startedAt = Date.now();
    const maxRuntimeMs = task.max_runtime_ms || 10 * 60 * 1000;
    const { profile } = codex;
    const lease = this.d.keepLease(taskId); // the scheduler beats for a run only once it holds it
    let w: Watch | undefined;
    writeRunPrompt(taskId, prompt);
    try {
      const host = await this.d.host();
      const run: ProfileRunStart = {
        taskId, profile, cwd, prompt, sandbox: codex.sandbox, approvalPolicy: codex.approvalPolicy, model: codex.model, effort: codex.effort, memory,
        register: (sessionId) => this.d.untilAnswered(`register the run of task ${taskId}`, async () => this.d.register?.({ taskId, sessionId, cwd, prompt, codex: { profile: profile.id, model: codex.model } })),
        send: (conversationId, text, clientId) => this.d.untilAnswered(`queue the prompt of task ${taskId}`, () => this.d.sync.sendMessageToSession(conversationId, text, "scheduler", clientId)),
        record: (rec) => { w ??= this.open({ taskId, startedAt, maxRuntimeMs, appServer: rec }, false, host); this.keep(w, rec); },
      };
      if (task.parked_run_refusal) throw new Error(task.parked_run_refusal);
      const { parked_run_session_uuid: threadId, parked_run_conversation_id: conversationId } = task;
      if (threadId && !conversationId) throw new ProfileRunStartError("The server did not say which session the run continues in, so it was not continued and nothing was started in its place");
      await (threadId ? resumeProfileRun(host, run, { conversationId: conversationId!, threadId, generation: task.firing_generation }) : startProfileRun(host, run));
      if (lease.lost()) {
        this.d.log(`The firing of task ${taskId} was taken back while its run started, so its prompt was not sent`, "warn");
        removeRunFiles(taskId);
        this.stop(taskId);
        this.d.release(taskId);
        return false;
      }
      // A refusal queued nothing. An answer that never came may have: the prompt stays, and the next beat sends it again.
      await this.queue(w!).catch((err) => { if (err instanceof ProfileRunStartError) throw err; });
      return true;
    } catch (err) {
      const reason = withoutHome(err instanceof Error ? err.message : String(err), profile);
      this.d.log(`Cannot launch task "${taskId}" under its Codex profile: ${reason}`, "error");
      removeRunFiles(taskId);
      this.stop(taskId);
      await this.d.sync.failTaskRun(taskId, this.d.daemonId, reason, w && this.namedThread(w));
      this.d.release(taskId);
      return false;
    } finally {
      lease.stop();
    }
  }

  /** Follows a run a previous daemon left. Its thread comes back through the daemon's own recovery, so this only watches. */
  async adopt(run: HeldProfileRun): Promise<void> {
    if (this.watches.has(run.taskId)) return;
    await this.pickUp(this.open(run, true));
  }

  /** Asks for the daemon's host and follows the run on it. Codex can be slow to be ready after a boot, so each beat asks again. */
  private async pickUp(w: Watch): Promise<void> {
    if (w.host || w.asking) return;
    w.asking = true;
    try {
      const host = await this.d.host();
      if (this.watches.get(w.taskId) !== w) return; // let go while it was asked
      this.attach(w, host);
      await this.queue(w);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!w.host) w.noHost = reason;
      this.d.log(w.host ? `The prompt of task ${w.taskId} could not be queued yet: ${reason}` : `The run of task ${w.taskId} is not followed yet: ${reason}`, "warn");
    } finally {
      w.asking = false;
    }
  }

  /** A run whose host never came is failed at its runtime cap, and not sooner than a lost thread would be. */
  private hostOverdue(w: Watch): boolean {
    return !w.asking && !!w.noHost && Date.now() > Math.max(w.startedAt + w.maxRuntimeMs, w.openedAt + THREAD_BACK_MS);
  }

  /** Sends the prompt if its message may not be queued: it has one fixed id, so sending it again can only find the first. */
  private async queue(w: Watch): Promise<void> {
    if (w.appServer.prompt === "queued" || w.busy || !w.host) return;
    const prompt = readRunPrompt(w.taskId);
    if (!prompt) {
      w.failure = "The daemon restarted before the run's prompt was known to be queued, and it could not tell whether it was, so the run was not continued";
      return;
    }
    w.busy = true;
    try {
      const send = (conversationId: string, text: string, clientId: string) => this.d.untilAnswered(`queue the prompt of task ${w.taskId}`, () => this.d.sync.sendMessageToSession(conversationId, text, "scheduler", clientId));
      await sendRunPrompt({ taskId: w.taskId, send, record: (rec) => this.keep(w, rec) }, w.appServer, prompt);
      removeRunFiles(w.taskId);
    } finally {
      w.busy = false;
    }
  }

  /** One beat: adopt, send the prompt, read the verdict, end the firing. True when the run is over. */
  async check(run: HeldProfileRun): Promise<boolean> {
    const w = this.watches.get(run.taskId);
    if (!w) { void this.adopt(run); return false; }
    if (!w.host && !this.hostOverdue(w)) { void this.pickUp(w); return false; }
    await this.queue(w).catch((err) => this.d.log(`The prompt of task ${w.taskId} could not be queued yet: ${err instanceof Error ? err.message : String(err)}`, "warn"));
    const verdict = await this.verdictOf(w);
    return verdict.kind === "running" ? false : this.end(w, verdict);
  }

  private async verdictOf(w: Watch): Promise<RunVerdict> {
    if (w.failure) return { kind: "fail", reason: w.failure };
    const { host } = w;
    if (!host) return { kind: "fail", reason: `The run could not be picked up after the daemon restarted (${w.noHost})` };
    // A resumed thread's turns before its own first one are the limit that parked it, not the run.
    const ours = !w.appServer.resumed || !!w.progress.state().seen;
    const over = ours ? host.recoveredEnd(w.appServer.conversationId) : null;
    if (over) this.learned(w, () => w.progress.settled(over));
    const read = () => w.progress.verdict(Date.now(), { maxRuntimeMs: w.maxRuntimeMs, confirmMs: this.d.confirmMs, live: host.live(w.appServer.conversationId) });
    const verdict = read();
    if (verdict.kind !== "fail" || !verdict.unknown || !ours) return verdict;
    const last = await host.lastTurn(w.appServer.conversationId).catch(() => null);
    if (!last) return verdict;
    this.learned(w, () => w.progress.learn(last, Date.now()));
    return read();
  }

  /** What the watch was told of the thread's turns goes into the record too. */
  private learned(w: Watch, tell: () => void): void {
    tell();
    this.keep(w, { ...w.appServer, ...w.progress.state() });
  }

  /** The thread a failure names, so the server parks the run again or retries it on a new one. A resume that saw no turn of its own
   *  names none, whether or not its frame could be taken back (it may have landed, or been refused after the run was recorded): the
   *  parked thread stays on the trigger for the retry, which may put a second frame into it (the thread reads its own history). */
  private namedThread(w: Watch): string | undefined {
    return w.appServer.resumed && !w.progress.state().seen ? undefined : w.appServer.threadId;
  }

  private async end(w: Watch, verdict: Exclude<RunVerdict, { kind: "running" }>): Promise<boolean> {
    const { threadId, profile } = w.appServer;
    if (verdict.kind === "complete") {
      this.d.log(`Task ${w.taskId} run ended with its turn`);
      await this.d.sync.completeTaskRun(w.taskId, this.d.daemonId, verdict.summary, undefined, threadId);
    } else {
      if (w.progress.undelivered() && !(await this.withdrawn(w))) return false;
      await this.quiet(w);
      this.d.log(`Task ${w.taskId} run failed: ${verdict.reason}`, "warn");
      await this.d.sync.failTaskRun(w.taskId, this.d.daemonId, withoutHomes(verdict.reason, profile), this.namedThread(w));
    }
    this.stop(w.taskId);
    return true;
  }

  /** True when the run may be failed: its prompt is taken back, refused for good, or not worth waiting for any longer. */
  private async withdrawn(w: Watch): Promise<boolean> {
    const id = w.appServer.messageId;
    // A send never answered leaves no known message, and no read finds one by its client id: sending again would only risk a turn.
    if (!id) return true;
    try {
      const done = await this.d.sync.cancelPendingMessage(id);
      if (!done.skipped || done.status === "cancelled") return true;
      w.progress.delivered(Date.now());
      return false;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (/Message not found|Unauthorized/.test(reason)) return true;
      this.d.log(`The prompt of task ${w.taskId} could not be withdrawn yet: ${reason}`, "warn");
      return Date.now() > w.startedAt + w.maxRuntimeMs + WITHDRAW_GRACE_MS;
    }
  }

  /** Before a run is failed: ends the daemon's own recovery of its turn, and interrupts a turn that is still going. */
  private async quiet(w: Watch): Promise<void> {
    const { host } = w;
    const { conversationId, threadId } = w.appServer;
    await this.d.settle(conversationId).catch(() => {});
    const turns = w.progress.activeTurns();
    if (!host || turns.length === 0 || !host.live(conversationId)) return; // a thread that is not live would be resumed only to be interrupted
    const server = await host.serverOf(conversationId).catch(() => null);
    for (const turn of turns) await server?.turnInterrupt(threadId, turn).catch(() => {});
  }

  /** The firing is over, or the lease lost: nothing more to watch. */
  stop(taskId: string): void {
    this.watches.get(taskId)?.stop?.();
    this.watches.delete(taskId);
  }

  stopAll(): void {
    for (const taskId of [...this.watches.keys()]) this.stop(taskId);
  }
}
