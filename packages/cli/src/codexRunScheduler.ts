// The scheduler's side of a run under a Codex profile (codexTriggerRun): starting it, following it, and ending its trigger
// firing. The scheduler keeps the lease, the heartbeat and the record on disk, and hands the Codex side to this. Loaded by
// dynamic import, so the daemon's boot graph does not hold it.
import { codexHomeOfKind } from "./codexProfileInventory.js";
import { sendRunPrompt, startProfileRun, watchRun, withoutHome, type CodexRunHost, type ProfileRunRecord, type ProfileRunStart, type RunProgress } from "./codexTriggerRun.js";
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
  sync: Pick<SyncService, "completeTaskRun" | "failTaskRun" | "sendMessageToSession">;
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
}

interface Watch { host: CodexRunHost; record: ProfileRunRecord; progress: RunProgress; stop(): void }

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

  constructor(private d: ProfileRunsDeps) {}

  private watch(host: CodexRunHost, taskId: string, record: ProfileRunRecord, startedAt: number, adopted: boolean): Watch {
    const w: Watch = { host, record, ...watchRun(host, record, startedAt, adopted) };
    this.watches.set(taskId, w);
    return w;
  }

  /** Starts the run. Returns true once its prompt is queued; otherwise the trigger's firing is failed here, with the reason. */
  async start(task: { _id: string; max_runtime_ms?: number }, codex: NonNullable<import("./triggerRunLaunch.js").PreparedRunLaunch["codexProfile"]>, prompt: string, cwd: string): Promise<boolean> {
    const taskId = String(task._id);
    const startedAt = Date.now();
    const maxRuntimeMs = task.max_runtime_ms || 10 * 60 * 1000;
    const { profile } = codex;
    let threadId: string | undefined;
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
      await sendRunPrompt(run, await startProfileRun(host, run), prompt);
      removeRunFiles(taskId);
      return true;
    } catch (err) {
      const reason = withoutHome(err instanceof Error ? err.message : String(err), profile);
      this.d.log(`Cannot launch task "${taskId}" under its Codex profile: ${reason}`, "error");
      removeRunFiles(taskId);
      this.stop(taskId);
      await this.d.sync.failTaskRun(taskId, this.d.daemonId, reason, threadId);
      this.d.release(taskId);
      return false;
    }
  }

  /** Follows a run a previous daemon left. Its thread comes back through the daemon's own recovery, which continues an open turn, so this
   *  only watches; the one step it may finish is the prompt, when the restart came before it was queued. */
  async adopt(run: HeldProfileRun): Promise<void> {
    const { taskId, appServer: record } = run;
    if (this.watches.has(taskId)) return;
    try {
      const w = this.watch(await this.d.host(), taskId, record, run.startedAt, true);
      if (record.prompt === "queued") return;
      // Queued or not is unknown, and the message has one fixed id on the conversation: sending it again can only find the first.
      const prompt = readRunPrompt(taskId);
      if (!prompt) {
        this.lost.set(taskId, "The daemon restarted before the run's prompt was known to be queued, and it could not tell whether it was, so the run was not continued");
        return;
      }
      const resend = { taskId, send: (conversationId: string, text: string, clientId: string) => this.d.untilAnswered(`queue the prompt of task ${taskId}`, () => this.d.sync.sendMessageToSession(conversationId, text, "scheduler", clientId)), record: (rec: ProfileRunRecord) => { w.progress.queued(Date.now()); w.record = rec; this.d.hold({ ...run, appServer: rec }); } };
      await sendRunPrompt(resend, record, prompt);
      removeRunFiles(taskId);
    } catch (err) {
      this.lost.set(taskId, `The run could not be picked up after the daemon restarted (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /** One beat. Ends the trigger's firing when the run is over, and says so by returning true. */
  async check(run: HeldProfileRun): Promise<boolean> {
    const { taskId, appServer: record } = run;
    const w = this.watches.get(taskId);
    const gone = this.lost.get(taskId);
    if (!w && !gone) return false; // still being picked up
    const verdict = gone ? { kind: "fail" as const, reason: gone } : w!.progress.verdict(Date.now(), { maxRuntimeMs: run.maxRuntimeMs, confirmMs: this.d.confirmMs, live: w!.host.live(record.conversationId) });
    if (verdict.kind === "running") return false;
    if (verdict.kind === "complete") {
      this.d.log(`Task ${taskId} run ended with its turn`);
      await this.d.sync.completeTaskRun(taskId, this.d.daemonId, verdict.summary, undefined, record.threadId);
    } else {
      if ("interrupt" in verdict && w) {
        const server = await w.host.serverOf(record.conversationId).catch(() => null);
        for (const turn of w.progress.activeTurns()) await server?.turnInterrupt(record.threadId, turn).catch(() => {});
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
