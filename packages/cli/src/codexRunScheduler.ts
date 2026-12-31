// The scheduler's side of a run under a Codex profile (codexTriggerRun): starting it, following it, and ending its trigger
// firing. The scheduler keeps the lease, the heartbeat and the record on disk, and hands the Codex side to this. Loaded by
// dynamic import, so the daemon's boot graph does not hold it.
import { codexHomeOfKind } from "./codexProfileInventory.js";
import { ProfileRunStartError, sendRunPrompt, startProfileRun, watchRun, withoutHome, type CodexRunHost, type ProfileRunRecord, type ProfileRunStart, type RunProgress } from "./codexTriggerRun.js";
import type { RegisterTriggerRun } from "./triggerRunRegister.js";
import type { SyncService } from "./syncService.js";
import type { TriggerRunCodexProfile } from "./triggerPins.js";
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
  /** Keeps the firing's lease while the run starts, before the scheduler holds it. Returns the stop. */
  keepLease(taskId: string): () => void;
}

/** After a run is failed with its turn interrupted, a turn that still comes in its thread (the daemon's own recovery continues an open one) is interrupted too, for this long. */
const GUARD_MS = 10 * 60_000;

interface Watch {
  host: CodexRunHost;
  record: ProfileRunRecord;
  progress: RunProgress;
  stop(): void;
  /** Its prompt is being sent now. */
  sending?: boolean;
  /** Its prompt was withdrawn: the server will not deliver it. */
  withdrawn?: boolean;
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
  /** Runs that cannot go on, and why: found at adoption, said at the next beat. */
  private lost = new Map<string, string>();
  private adopting = new Set<string>();

  constructor(private d: ProfileRunsDeps) {}

  private watch(host: CodexRunHost, taskId: string, record: ProfileRunRecord, startedAt: number, adopted: boolean): Watch {
    const w: Watch = { host, record, ...watchRun(host, record, startedAt, adopted) };
    this.watches.set(taskId, w);
    return w;
  }

  /** Starts the run. Returns true once the run is held and its prompt is sent or being sent (an answer lost on the way is sent again at the
   *  next beat, under the same id); otherwise the trigger's firing is failed here, with the reason. */
  async start(task: { _id: string; max_runtime_ms?: number }, codex: NonNullable<import("./triggerRunLaunch.js").PreparedRunLaunch["codexProfile"]>, prompt: string, cwd: string): Promise<boolean> {
    const taskId = String(task._id);
    const startedAt = Date.now();
    const maxRuntimeMs = task.max_runtime_ms || 10 * 60 * 1000;
    const { profile } = codex;
    let threadId: string | undefined;
    // The scheduler beats for a run only once it holds it: the profile's server, its thread and the registration come first.
    const stopLease = this.d.keepLease(taskId);
    writeRunPrompt(taskId, prompt);
    try {
      const host = await this.d.host();
      const record: ProfileRunStart["record"] = (rec) => {
        threadId = rec.threadId;
        const w = this.watches.get(taskId) ?? this.watch(host, taskId, rec, startedAt, false); // before the prompt is sent, so a turn that ends at once is seen
        if (rec.prompt === "queued") w.progress.queued(Date.now());
        w.record = rec;
        this.d.hold({ taskId, startedAt, maxRuntimeMs, appServer: rec });
      };
      const run: ProfileRunStart = {
        taskId, profile, cwd, prompt, sandbox: codex.sandbox, approvalPolicy: codex.approvalPolicy, model: codex.model, effort: codex.effort,
        register: (sessionId) => this.d.untilAnswered(`register the run of task ${taskId}`, async () => this.d.register?.({ taskId, sessionId, cwd, prompt, codex: { profile: profile.id, model: codex.model } })),
        send: (conversationId, text, clientId) => this.d.untilAnswered(`queue the prompt of task ${taskId}`, () => this.d.sync.sendMessageToSession(conversationId, text, "scheduler", clientId)),
        record,
      };
      const started = await startProfileRun(host, run);
      try {
        await sendRunPrompt(run, started, prompt);
        removeRunFiles(taskId);
      } catch (err) {
        // A refusal queued nothing. An answer that never came may have: the prompt stays, and the next beat sends it again under its one id.
        if (err instanceof ProfileRunStartError) throw err;
        this.d.log(`The prompt of task ${taskId} was sent without an answer (${err instanceof Error ? err.message : String(err)}), and goes again at the next beat`, "warn");
      }
      return true;
    } catch (err) {
      const reason = withoutHome(err instanceof Error ? err.message : String(err), profile);
      this.d.log(`Cannot launch task "${taskId}" under its Codex profile: ${reason}`, "error");
      removeRunFiles(taskId);
      this.stop(taskId);
      await this.d.sync.failTaskRun(taskId, this.d.daemonId, reason, threadId);
      this.d.release(taskId);
      return false;
    } finally {
      stopLease();
    }
  }

  /** Follows a run a previous daemon left. Its thread comes back through the daemon's own recovery, which continues an open turn, so this
   *  only watches; the one step it may finish is the prompt, when the restart came before it was queued. */
  async adopt(run: HeldProfileRun): Promise<void> {
    const { taskId, appServer: record } = run;
    if (this.watches.has(taskId) || this.adopting.has(taskId)) return;
    this.adopting.add(taskId);
    try {
      const w = this.watch(await this.d.host(), taskId, record, run.startedAt, true);
      await this.queue(run, w).catch((err) => this.d.log(`The prompt of task ${taskId} could not be queued yet: ${err instanceof Error ? err.message : String(err)}`, "warn"));
    } catch (err) {
      this.lost.set(taskId, `The run could not be picked up after the daemon restarted (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      this.adopting.delete(taskId);
    }
  }

  /** Sends the prompt of a run whose message may not be queued: the message has one fixed id on the conversation, so sending it again can only find the first. */
  private async queue(run: HeldProfileRun, w: Watch): Promise<void> {
    const { taskId } = run;
    if (w.record.prompt === "queued" || w.sending) return;
    const prompt = readRunPrompt(taskId);
    if (!prompt) {
      this.lost.set(taskId, "The daemon restarted before the run's prompt was known to be queued, and it could not tell whether it was, so the run was not continued");
      return;
    }
    w.sending = true;
    try {
      const send = (conversationId: string, text: string, clientId: string) => this.d.untilAnswered(`queue the prompt of task ${taskId}`, () => this.d.sync.sendMessageToSession(conversationId, text, "scheduler", clientId));
      await sendRunPrompt({ taskId, send, record: (rec) => { w.progress.queued(Date.now()); w.record = rec; this.d.hold({ ...run, appServer: rec }); } }, w.record, prompt);
      removeRunFiles(taskId);
    } finally {
      w.sending = false;
    }
  }

  /** Takes the run's prompt back from the server before the run is failed, so it is not delivered later on a firing that is over.
   *  False when the run is not over: the prompt was delivered after all (its turn gets another wait to show), or the server did not answer. */
  private async withdraw(run: HeldProfileRun, w: Watch): Promise<boolean> {
    if (w.withdrawn) return true;
    try {
      await this.queue(run, w); // a prompt that may not be queued is sent once more to learn its message
      const id = w.record.messageId;
      if (!id) return true; // nothing is known to be waiting
      if (!(await this.d.sync.cancelPendingMessage(id)).skipped) return (w.withdrawn = true);
      w.progress.delivered(Date.now());
    } catch (err) {
      this.d.log(`The prompt of task ${run.taskId} could not be withdrawn yet: ${err instanceof Error ? err.message : String(err)}`, "warn");
    }
    return false;
  }

  /** A turn that comes in the thread of a run that was failed is interrupted, for a while. */
  private guard(w: Watch): void {
    const { threadId, conversationId } = w.record;
    const onStart = (thread: string, turn: string) => { if (thread === threadId) void w.host.serverOf(conversationId).then((server) => server?.turnInterrupt(threadId, turn)).catch(() => {}); };
    w.host.events.on("turnStarted", onStart as never);
    setTimeout(() => w.host.events.off("turnStarted", onStart as never), GUARD_MS).unref();
  }

  /** One beat. Ends the trigger's firing when the run is over, and says so by returning true. */
  async check(run: HeldProfileRun): Promise<boolean> {
    const { taskId, appServer: record } = run;
    const w = this.watches.get(taskId);
    const gone = this.lost.get(taskId);
    if (!w && !gone) { void this.adopt(run); return false; } // still being picked up (or its host was not there yet)
    if (w && !gone) await this.queue(run, w).catch((err) => this.d.log(`The prompt of task ${taskId} could not be queued yet: ${err instanceof Error ? err.message : String(err)}`, "warn"));
    const verdict = this.lost.get(taskId) ? { kind: "fail" as const, reason: this.lost.get(taskId)! } : w!.progress.verdict(Date.now(), { maxRuntimeMs: run.maxRuntimeMs, confirmMs: this.d.confirmMs, live: w!.host.live(record.conversationId) });
    if (verdict.kind === "running") return false;
    if (verdict.kind === "complete") {
      this.d.log(`Task ${taskId} run ended with its turn`);
      await this.d.sync.completeTaskRun(taskId, this.d.daemonId, verdict.summary, undefined, record.threadId);
    } else {
      
      if (w && "pending" in verdict && !(await this.withdraw(run, w))) return false;
      if (w && "interrupt" in verdict) {
        const server = await w.host.serverOf(record.conversationId).catch(() => null);
        for (const turn of w.progress.activeTurns()) await server?.turnInterrupt(record.threadId, turn).catch(() => {});
        this.guard(w);
      }
      this.d.log(`Task ${taskId} run failed: ${verdict.reason}`, "warn");
      await this.d.sync.failTaskRun(taskId, this.d.daemonId, withoutHomes(verdict.reason, record.profile), record.threadId);
    }
    this.stop(taskId);
    return true;
  }

  /** The firing is over, or the lease lost: nothing more to watch. */
  stop(taskId: string): void {
    this.watches.get(taskId)?.stop();
    this.watches.delete(taskId);
    this.lost.delete(taskId);
  }
}
