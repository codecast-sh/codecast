import { governor } from "./loadGovernor.js";
import { exec } from "./proc.js";
import { reportMemoryKill } from "./memoryScope.js";
import { ownLines } from "./ownMessages.js";
import { codecastPath } from "./codecastDir.js";
import { clearStoppedRunFiles, removeRunFiles, runTmuxSession, writeRunFiles } from "./triggerRunFiles.js";
import { shellWord } from "@codecast/shared/contracts/checkouts";
import { promisify } from "util";
import * as fs from "fs";
import * as crypto from "crypto";
import { SyncService } from "./syncService.js";
import { isFunctionRefusal } from "./syncRefusals.js";
import { classifyRetryError } from "./retryQueue.js";
import { hasTmux, isTmuxSessionMissingError, tmuxRunAsync } from "./tmux.js";
import { deviceId, isRemoteDevice } from "./remote/device.js";
import { spawnAgentTmux } from "./delivery/spawnAgentTmux.js";
import { placeTranscriptOrProblem } from "./transcriptCopies.js";
import { startableDue } from "./triggerDue.js";
import { lostRunAgent, markTriggerRun, profileRunPane, runAgentMayLive, runPaneFinished } from "./triggerPane.js";
import { RUN_SESSION_TTL_MS, liveRunTasks, noteRunConversation, triggerPromptKey, type RunReceipt } from "./triggerPane.js";
export { forgetTriggerRun, triggerRunTaskId } from "./triggerPane.js";
import type { RegisterTriggerRun } from "./triggerRunRegister.js";
import { launchTokenLedger } from "./launchToken.js";
import type { Config } from "./config/types.js";
import { stableLaunchMode, type AgentDefinitionSpec } from "@codecast/shared/contracts";
import { markClaudeSessionLive } from "./ccLiveGate.js";
import { rememberFixedPin } from "./profileShared.js";
import { definitionGoneReason } from "@codecast/shared/contracts/triggerAgent";
import type { PreparedRunLaunch } from "./triggerRunLaunch.js";
import type { CodexRunHost, ProfileRunRecord } from "./codexTriggerRun.js";
import type { HeldProfileRun, ProfileRuns } from "./codexRunScheduler.js";
import { precheckFingerprint, runTriggerPrecheck } from "./precheckRunner.js";
import { buildTriggerFrame } from "./triggerFrame.js";
import { firesUnderLoad, onlyMessagesSession, precheckAlreadyPassed, formatScheduledTask, watchPrecheckDue, describeTriggerPrecheckFailure, judgeTriggerPrecheck, precheckMessageBlock, triggerFiringSource, triggerPrecheckApplies, triggerPrecheckMode, triggerLifecycleInstructions, STASHED_RUN_NOTE, TRIGGER_ENV, TRIGGER_PRECHECK_STATE_ENV, type TriggerFiringSource, type TriggerPrecheckMode, type TriggerPrecheckResult } from "@codecast/shared/contracts";

const ENRICHED_PATH = [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].filter(Boolean).join(":");
const _execAsync = promisify(exec);
const execAsync = (cmd: string, opts?: Record<string, any>) => _execAsync(cmd, { timeout: 10_000, env: { ...process.env, PATH: ENRICHED_PATH }, ...opts });

const POLL_INTERVAL_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 60_000;
/** Two "finished" readings this far apart end a run; beats delayed by a freeze fire back to back. */
export const FINISH_CONFIRM_MS = 30_000;
/** Due runs being started at once (claim, precheck, then inject or spawn). Each run starts on its own, so one slow
 *  start holds one place, never the queue: on a lossy link (30-55% packet loss, every backend call near its 60s
 *  timeout, 2026-11-12) a serial poll took 8-15 min and every trigger behind it waited (ct-92447). A cap on LIVE runs
 *  is the older form of this mistake: two long runs held every trigger for hours (2026-11-11). Load is the
 *  governor's call (startableDue). Messages to sessions have as many places of their own: a check or a launch can hold
 *  one for minutes, and a stream of messages must not keep older runs waiting. */
const MAX_STARTING = 6;
/** Waits between tries of a trigger write the backend did not answer: all inside the 5 min lease, so an answer lost on
 *  a bad link is retried before the server takes the firing for dead. */
export const UNANSWERED_RETRY_MS = [3_000, 10_000, 30_000];
/** The poll itself only reads the queue; past this, a tick treats a still-pending read as lost and reads again. */
const POLL_STALE_MS = 2 * 60_000;
/** How long a run's launch waits for its session to be registered; past it the run starts and registration goes on. */
const REGISTER_WAIT_MS = 30_000;
/** The most a shutdown waits for the backend to take back the firings that never started. */
const HAND_BACK_MS = 1_500;
export { TRIGGER_STARVE_MS, startableDue } from "./triggerDue.js";

interface TrackedRun {
  taskId: string;
  tmuxSession: string;
  startedAt: number;
  maxRuntimeMs: number;
  // Claude session UUID assigned to this run via `--session-id`, so completion
  // can link the run's conversation back to the task. Undefined for codex runs.
  runSessionUuid?: string;
  /** A run under a Codex profile is a thread in the profile's app-server, not a pane (codexTriggerRun): what is kept of it. */
  appServer?: ProfileRunRecord;
}

interface RunningTask extends TrackedRun {
  heartbeatTimer: ReturnType<typeof setInterval>;
  /** When the pane first read as finished; the run ends only if the next beat agrees. */
  finishedSeenAt?: number;
}

// A run outlives the daemon that spawned it: its tmux pane survives a daemon
// restart, but the lease, the run table and the birth stamp all lived in this
// process. A restarted daemon that forgot them left the live run's conversation
// unstamped (a loose Needs You card), let the lease lapse, and re-claimed the
// trigger into the same tmux name, killing the live run mid-command (tr-1162,
// 2026-09-29). So the scheduler's lease identity and its live runs are kept on
// disk, and a restarted daemon adopts them as its own.
interface SavedRuns {
  daemonId: string;
  runs: TrackedRun[];
  /** Run session uuid -> trigger id, for runs whose conversation may not have synced yet. */
  sessions?: Record<string, RunReceipt>;
}

function readSavedRuns(file: string): SavedRuns | null {
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof saved?.daemonId !== "string" || !Array.isArray(saved.runs)) return null;
    return saved;
  } catch {
    return null;
  }
}

export interface TaskSchedulerConfig {
  syncService: SyncService;
  config: Config;
  log: (msg: string, level?: "debug" | "info" | "warn" | "error") => void;
  /** Where the lease identity and live runs are kept across restarts. */
  runsFile?: string;
  /** Creates the run's session on the server before its agent starts (triggerRunRegister.ts). */
  registerRun?: RegisterTriggerRun;
  /** The daemon's side of a Codex run under a profile; a daemon without it fails such a run. */
  codexRunHost?: () => Promise<CodexRunHost>;
  /** Ends the daemon's own recovery of a Codex conversation's turn. Apart from the host, which needs a running app-server. */
  settleCodexRun?: (conversationId: string) => Promise<void>;
}

export class TaskScheduler {
  private daemonId: string;
  private syncService: SyncService;
  private config: TaskSchedulerConfig["config"];
  private log: TaskSchedulerConfig["log"];
  private running = new Map<string, RunningTask>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  /** Overridable by tests. */
  retryDelaysMs: readonly number[] = UNANSWERED_RETRY_MS;
  registerWaitMs = REGISTER_WAIT_MS;
  private registerRun?: RegisterTriggerRun;
  /** Runs between claim and inject/spawn, so a later tick never starts the same one twice. */
  private starting = new Map<string, boolean>(); // whether it only messages a session
  /** Firings claimed (or being claimed) whose run has not started, with the claim's time once the server gave it. */
  private unstarted = new Map<string, number | undefined>();
  /** The daemon is shutting down: no new claim, no new run. Runs already started keep their record on disk. */
  private closing = false;
  /** When the in-flight queue read began; a tick skips while it is fresh. */
  private pollStartedAt: number | null = null;
  private skipLogged = new Set<string>();
  private runsFile: string;
  private adoptable: TrackedRun[];
  private codexRunHost?: () => Promise<CodexRunHost>;
  private settleCodexRun?: (conversationId: string) => Promise<void>;
  private runs?: Promise<ProfileRuns>;

  constructor({ syncService, config, log, runsFile, registerRun, codexRunHost, settleCodexRun }: TaskSchedulerConfig) {
    this.registerRun = registerRun;
    this.codexRunHost = codexRunHost;
    this.settleCodexRun = settleCodexRun;
    this.runsFile = runsFile ?? codecastPath("trigger-runs.json");
    const saved = readSavedRuns(this.runsFile);
    this.daemonId = saved?.daemonId ?? crypto.randomUUID();
    this.adoptable = saved?.runs ?? [];
    for (const [uuid, entry] of Object.entries(saved?.sessions ?? {})) {
      if (Date.now() - entry.at < RUN_SESSION_TTL_MS) liveRunTasks.set(uuid, entry);
    }
    this.syncService = syncService;
    this.config = config;
    this.log = (msg, level) => log(`[TaskSched] ${msg}`, level);
  }

  /** Adopt the runs a previous daemon left and begin polling. `pollDelayMs`
   * holds the first poll back (a cautious boot, bootPacing.ts) while adoption
   * and its lease renewal still happen now: a run's lease is five minutes, and
   * a delayed renewal would hand the run to reclaimStaleTasks. */
  start(opts: { pollDelayMs?: number } = {}): void {
    this.log(`Started with daemon_id=${this.daemonId.slice(0, 8)}, polling every ${POLL_INTERVAL_MS / 1000}s`);
    // The first heartbeat renews the lease and settles a run whose pane ended
    // while no daemon was watching.
    for (const run of this.adoptable) {
      this.log(`Adopting run of task ${run.taskId} in ${run.tmuxSession}`);
      this.adoptRun(run);
    }
    this.adoptable = [];
    this.saveRuns();
    this.clearRunFiles();
    const beginPolling = () => {
      if (this.stopped) return;
      this.poll();
      this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
    };
    if (opts.pollDelayMs && opts.pollDelayMs > 0) {
      this.log(`First poll held ${Math.round(opts.pollDelayMs / 1000)}s (boot pacing)`);
      setTimeout(beginPolling, opts.pollDelayMs);
    } else {
      beginPolling();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const task of this.running.values()) {
      clearInterval(task.heartbeatTimer);
      markTriggerRun(task, false);
    }
    this.running.clear();
    void this.runs?.then((r) => r.stopAll());
    this.log("Stopped");
  }

  /** The daemon is shutting down: take no new firing. A precheck still going may end and record its skip; one that
   *  would wake a run leaves the firing to handBackUnstarted. */
  beginShutdown(): void {
    this.closing = true;
  }

  /** The end of a shutdown: gives the server back every firing whose run never started, in one request that is waited
   *  for no longer than `budgetMs`, so the next daemon claims them on its first poll. Unanswered, their lease lapses
   *  and the server frees them as it does after a crash. */
  async handBackUnstarted(budgetMs = HAND_BACK_MS): Promise<void> {
    this.closing = true;
    if (this.unstarted.size === 0) return;
    const firings = [...this.unstarted].map(([task_id, claimed_at]) => ({ task_id, ...(claimed_at !== undefined ? { claimed_at } : {}) }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const returned = await Promise.race([
      this.syncService.handBackFirings(firings, this.daemonId).catch((err) => err instanceof Error ? err.message : String(err)),
      new Promise<string>((r) => { timer = setTimeout(() => r(`no answer in ${budgetMs}ms`), budgetMs); }),
    ]);
    clearTimeout(timer);
    if (typeof returned === "number") this.log(`Handed back ${returned} of ${firings.length} firing(s) whose run had not started`);
    else this.log(`Could not hand back ${firings.length} firing(s) (${returned}); their lease frees them`, "warn");
  }

  private async poll(): Promise<void> {
    if (this.stopped || this.closing) return;
    const now = Date.now();
    if (this.pollStartedAt !== null && now - this.pollStartedAt < POLL_STALE_MS) return;
    const startedAt = (this.pollStartedAt = now);
    const starts: Promise<unknown>[] = [];

    try {
      // Over-fetch so ineligible tasks (wrong machine) can't shadow eligible
      // ones sitting just past the concurrency-sized window.
      const dueTasks = await this.syncService.getDueTasks(10);
      if (!dueTasks || dueTasks.length === 0) return;

      // At "over" only messages to sessions, gated watches and the oldest starved run may start.
      const eligible = dueTasks.filter((t) => !this.running.has(t._id) && !this.starting.has(t._id) && this.canServeTask(t));
      const admitted = governor.admit("trigger");
      for (const task of startableDue(eligible, admitted, Date.now())) {
        // Past the cap a run stays due for the next tick.
        if (this.closing) break;
        const message = onlyMessagesSession(task);
        if ([...this.starting.values()].filter((m) => m === message).length >= MAX_STARTING) continue;
        this.starting.set(task._id, message);
        starts.push(
          this.executeTask(task, !admitted && firesUnderLoad(task))
            .catch((err) => this.log(`Run start failed for task ${task._id}: ${err instanceof Error ? err.message : String(err)}`, "warn"))
            .finally(() => this.starting.delete(task._id)),
        );
      }
    } catch (err) {
      this.log(`Poll error: ${err instanceof Error ? err.message : String(err)}`, "warn");
    } finally {
      // The next tick may read the queue now; only the runs this one started are still in flight.
      if (this.pollStartedAt === startedAt) this.pollStartedAt = null;
    }
    await Promise.allSettled(starts);
  }

  /**
   * Device affinity, checked BEFORE claiming: an ineligible daemon must leave
   * the task due so the right Mac claims it on wake (the queue-until-wake rule
   * from deviceRouting.pickOwnerDevice). The old behavior — claim, then spawn
   * in $HOME when the checkout is missing — ran apply-mode tasks blind on the
   * always-awake remote (same bug class as ct-32728/ct-36594).
   *
   * Primary rule: a task runs ONLY on the device it is bound to
   * (created_device_id, stamped by `cast trigger add`: this machine, or the
   * one `--device` names). Web-created and
   * legacy tasks carry no device id and fall back to checkout existence.
   */
  private canServeTask(task: any): boolean {
    let eligible: boolean;
    let reason: string;
    if (task.created_device_id) {
      // A watch whose checkout disappeared must stay due so the server
      // sees the outage instead of a fresh skip every interval.
      eligible = task.created_device_id === deviceId();
      reason = `created on device ${task.created_device_id.slice(0, 8)}, this is ${deviceId().slice(0, 8)}`;
      if (eligible && watchPrecheckDue(task) && task.project_path && !fs.existsSync(task.project_path)) {
        eligible = false;
        reason = `its watch directory ${task.project_path} is missing`;
      }
    } else if (task.originating_conversation_id) {
      // Injection tasks (--context current) only enqueue a message; the
      // server's device routing delivers it, so any daemon can enqueue. A gated
      // one runs its precheck in its checkout, so only a device that has it may
      // claim: elsewhere it would run ungated and wake on every firing.
      eligible = !(task.precheck && task.project_path) || fs.existsSync(task.project_path);
      reason = `its precheck runs in ${task.project_path}, which does not exist on this device`;
    } else if (task.project_path) {
      // Spawn tasks bind to a checkout: only a device that has it may claim.
      eligible = fs.existsSync(task.project_path);
      reason = `project_path ${task.project_path} does not exist on this device`;
    } else {
      // Path-less tasks run in $HOME — fine on the user's own Mac, wrong on a
      // remote box (mirrors the daemon's blank-project start_session gate).
      eligible = !isRemoteDevice();
      reason = "path-less task on a remote device";
    }
    if (!eligible && !this.skipLogged.has(task._id)) {
      this.skipLogged.add(task._id);
      this.log(`Skipping task "${task.title}" (${task._id}): ${reason} — leaving it due for an eligible device`);
    }
    return eligible;
  }

  /** Returns true when it started a fresh agent. */
  private async executeTask(task: any, underLoad = false): Promise<boolean> {
    this.unstarted.set(task._id, undefined);
    // A claim whose answer was lost may have landed: the server takes a retry from the lease holder as the same claim.
    const claimed = await this.untilAnswered(`claim task ${task._id}`, async () =>
      this.closing ? null : this.syncService.claimTask(task._id, this.daemonId, underLoad));
    // Claimed or still unanswered as the shutdown began: it goes back unstarted.
    if (this.closing) {
      if (claimed) this.unstarted.set(task._id, claimed.firing_claimed_at);
      return false;
    }
    if (!claimed) {
      this.unstarted.delete(task._id);
      this.log(`Failed to claim task ${task._id} (already claimed?)`);
      return false;
    }

    this.unstarted.set(task._id, claimed.firing_claimed_at);
    this.log(`Claimed task "${task.title}" (${task._id})`);
    // The firing is the claimed row alone. It is the whole row, and a field the owner took off since the poll (a pin, a
    // precheck, the session it ran in) is absent from it, so nothing of the polled copy is merged back in. Its message
    // is the one this firing carries (claimTask clears an older run's); this firing's gate may set a new one.
    task = { ...claimed };
    if (await this.precheckRefusedRun(task)) return false;
    this.unstarted.delete(task._id);

    // --context current path: inject the prompt into the originating conversation
    // instead of spawning a fresh agent. The daemon's pending_messages subscription
    // + autoResumeSession handle both live (tmux-inject) and stopped (resurrect
    // then inject) sessions uniformly.
    if (task.originating_conversation_id) {
      try {
        // The injected prompt says nothing about permissions: an inject run is another turn in a running session,
        // under the rules it was started with. `mode` governs SPAWNED runs only (below), whose toolset can be narrowed.
        // Wake-time self-knowledge: a stashed session's agent must know nobody is watching, and that its settle
        // declaration is the only way back to the human's eyes. Read fresh at injection (filing may have changed since
        // the last run); machine wakes only. Fails open: unreadable filing → say nothing.
        // The server builds the frame every trigger path delivers (the role's
        // card, the trigger pill, the stashed note); the local wrap below
        // stands in only when it cannot answer (an older server).
        const serverFrame = await this.syncService.getInjectFrame?.(task._id.toString());
        const filing = serverFrame ? null : await this.syncService.getSessionFiling(task.originating_conversation_id.toString());
        const filingNote = filing === "stashed"
          ? STASHED_RUN_NOTE
          : "";
        const wrappedPrompt = serverFrame
          ?? formatScheduledTask({ title: task.title || "", task_id: String(task._id), body: [task.prompt, precheckMessageBlock(task.precheck_message), triggerLifecycleInstructions(task, filing === "stashed")].filter(Boolean).join("\n\n") + filingNote });
        // The injected message becomes a user-row in the messages table once
        // the agent's JSONL is parsed. The UI detects the <scheduled-task>
        // wrapper and renders it as a ScheduledTaskBlock, so we must not
        // also write a system-subtype row here -- that would double-render.
        // origin "scheduler": a machine wake must not clear the user's stash —
        // a stashed session keeps running out of the active queue.
        const messageId = await this.syncService.sendMessageToSession(task.originating_conversation_id, wrappedPrompt, "scheduler", undefined,
          claimed.firing_generation === undefined ? undefined : { task_id: task._id, generation: claimed.firing_generation, daemon_id: this.daemonId });
        if (!messageId) return false;
        this.log(`Injected prompt into conversation ${task.originating_conversation_id.toString().slice(-8)} for task "${task.title}"`);
        await this.syncService.completeTaskRun(
          task._id,
          this.daemonId,
          undefined,
          task.originating_conversation_id,
          undefined,
          claimed.firing_generation,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`Failed to inject into conversation for task "${task.title}": ${msg}`, "error");
        // An unanswered send may already have queued, and an overloaded server decided nothing: both wait for lease recovery.
        if (isFunctionRefusal(msg) && classifyRetryError(msg) !== "overload") {
          await this.syncService.failTaskRun(task._id, this.daemonId, `Injection failed: ${msg}`, undefined, claimed.firing_generation);
        }
      }
      return false;
    }

    const prompt = this.buildPrompt(task);
    // canServeTask gated the claim; this catches the checkout vanishing between
    // poll and spawn. Fail loudly — never fall back to $HOME, which runs the
    // agent (possibly apply-mode) blind in an unrelated directory.
    if (task.project_path && !fs.existsSync(task.project_path)) {
      this.log(`project_path ${task.project_path} missing at spawn time for task "${task.title}"`, "error");
      await this.syncService.failTaskRun(task._id, this.daemonId, `project_path not found on this device: ${task.project_path}`);
      return false;
    }
    const cwd = task.project_path || process.env.HOME || "/tmp";
    // The whole id: triggers made close together can share its end, and the second run would end the first one's window.
    const taskId = task._id.toString();

    let definition: AgentDefinitionSpec | undefined;
    if (task.agent_definition) {
      // A run never starts without the definition it was armed with: it may be what makes the run read-only. A read
      // that fails is retried by the usual path, and a definition that is gone fails the run with the reason.
      let reason: string | undefined;
      try {
        definition = (await this.syncService.resolveAgentDefinition(task.agent_definition)) ?? undefined;
        if (!definition) reason = definitionGoneReason(task.agent_definition);
      } catch (err) {
        reason = `could not read agent definition "${task.agent_definition}" (${err instanceof Error ? err.message : String(err)}), so the run did not start without it`;
      }
      if (reason) {
        this.log(`Cannot launch task "${task.title}": ${reason}`, "error");
        await this.syncService.failTaskRun(task._id, this.daemonId, reason);
        return false;
      }
    }
    // The agent, its flags and the account it runs on are settled before anything is written: a run that cannot be
    // launched as the trigger asks fails here, on the trigger's log, and starts on nothing else.
    let launched: PreparedRunLaunch;
    // Loaded here: the daemon's boot graph does not hold the client table's launch builders.
    const { prepareRunLaunch, runArgsWithMemory } = await import("./triggerRunLaunch.js");
    try {
      launched = await prepareRunLaunch(task, this.config, definition, (msg) => this.log(msg, "warn"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Cannot launch task "${task.title}": ${msg}`, "error");
      await this.syncService.failTaskRun(task._id, this.daemonId, msg);
      return false;
    }
    const { agentBin, extraAgentArgs, runSessionUuid } = launched.launch;
    for (const warning of launched.launch.warnings) this.log(`Task "${task.title}": ${warning}`, "warn");
    const agentType = launched.launch.agent;
    const tmuxSession = runTmuxSession(agentType, taskId);
    // A run is a child of the session that set the trigger and takes its no-memory flag, asked of the server at each run.
    const memory = await (await import("./noMemoryLaunch.js")).triggerRunMemory(this.syncService, task.created_by_conversation_id ?? task.originating_conversation_id, agentType, this.log, stableLaunchMode(this.config?.stable_mode) === null);
    if (memory.refused) { await this.syncService.failTaskRun(task._id, this.daemonId, memory.refused); return false; }
    // A Codex profile's run is a thread in its own app-server: no pane, which would start codex on the machine's own login.
    if (launched.codexProfile) return (await this.profileRuns()).start(task, launched.codexProfile, prompt, cwd, memory);

    const parked = agentType === "claude" ? task.parked_run_session_uuid : undefined;
    const { problem } = parked ? placeTranscriptOrProblem({ sessionId: parked, cwd, log: (line) => this.log(line) }) : {};
    if (problem) return this.syncService.failTaskRun(task._id, this.daemonId, problem).then(() => false);

    if (!hasTmux()) {
      this.log(`tmux not installed, cannot run task "${task.title}"`, "error");
      await this.syncService.failTaskRun(task._id, this.daemonId, "tmux is not installed");
      return false;
    }

    const { ownServerArgs } = await import("./codexOwnServer.js");
    const { beforePrompt } = await import("./launchCommand.js");
    // Files, so neither the prompt's quotes nor its newlines pass through a command line.
    const scriptFile = writeRunFiles(taskId, prompt, {
      agentType: launched.scriptKind,
      agentBin,
      env: memory.env,
      extraAgentArgs: runArgsWithMemory(beforePrompt(extraAgentArgs, await ownServerArgs(agentType, extraAgentArgs, agentBin)), memory),
      runSessionUuid,
      accountPrefix: launched.account.prefix,
      providerKeyPrefix: launched.providerKeyPrefix,
    });

    // Spawn through the shared delivery primitive: it re-validates the cwd and runs tmux via arg-array execFile with
    // `send-keys -l`, so nothing the task carries is ever shell-interpolated by the daemon. No `sessionId` is passed:
    // the warm-restart sweep already picks up a task's `ct-<agent>-<id>` tmux by name.
    const promptKey = triggerPromptKey(prompt);
    liveRunTasks.set(promptKey, { taskId: task._id, at: Date.now() });
    if (runSessionUuid) liveRunTasks.set(runSessionUuid, { taskId: task._id, at: Date.now() });
    this.saveRuns();
    // A parked run resumes a session that has its row.
    if (runSessionUuid && this.registerRun && !task.parked_run_session_uuid) {
      const run = { taskId: task._id, sessionId: runSessionUuid, cwd, prompt };
      // Live from here, not from track(): the run may message its parent, and be answered, while its pane still opens.
      markTriggerRun({ tmuxSession, runSessionUuid }, true);
      const registered = this.untilAnswered(`register the run of task ${task._id}`, () => this.registerRun!(run))
        .then(async (conversationId) => {
          if (conversationId && noteRunConversation(run.sessionId, conversationId)) this.saveRuns();
          if (conversationId && launched.account.pinned) await rememberFixedPin(conversationId, task.claude_profile ? { profile: task.claude_profile } : { account: task.cc_account ?? undefined }); // a resume that cannot read the server still knows, so the pane waits for the write
        })
        .catch(() => {});
      await Promise.race([registered, new Promise((r) => setTimeout(r, this.registerWaitMs))]);
    }
    const spawn = await spawnAgentTmux(
      {
        tmuxSession,
        cwd,
        agentType,
        ccAccount: launched.account.pinned ? launched.account.account ?? undefined : undefined,
        command: `bash ${shellWord(scriptFile)}`,
        // Fences this pane's hook posts to this run: a previous run's agent left
        // alive in the same pane name reports for nothing (ct-49532). A parked run
        // resumes a session another pane last ran: unnamed, its posts lose to that launch.
        launchToken: launchTokenLedger().issue(tmuxSession, runSessionUuid),
      },
      { config: this.config, log: this.log, memoryError: (...news) => {
        this.log(news[0], "warn");
        const id = liveRunTasks.get(runSessionUuid ?? promptKey)?.conversationId;
        if (id) void reportMemoryKill(ownLines(this.syncService), id, ...news).catch(() => {});
      } },
    );
    if (!spawn.ok) {
      removeRunFiles(taskId);
      markTriggerRun({ tmuxSession, runSessionUuid }, false);
      this.log(`Failed to spawn tmux for task "${task.title}": ${spawn.reason}`, "error");
      // Never a parked run's: its row still reads as at the limit, and the server would park it again, uncounted, for good.
      await this.syncService.failTaskRun(task._id, this.daemonId, `Failed to spawn tmux session: ${spawn.reason}`, task.parked_run_session_uuid ? undefined : runSessionUuid);
      return false;
    }
    this.log(`Spawned tmux session ${tmuxSession} for task "${task.title}"${launched.account.pinned ? ` on ${launched.account.pinned}` : ""}`);
    // The OAuth refresh gate learns which account this pane holds, as it does for every pane the daemon starts on a pin.
    if (launched.account.pinned && launched.account.account) markClaudeSessionLive(tmuxSession, launched.account.account);

    this.track({
      taskId: task._id,
      tmuxSession,
      startedAt: Date.now(),
      maxRuntimeMs: task.max_runtime_ms || 10 * 60 * 1000,
      runSessionUuid,
    });
    // Alive and tracked: the beat tells the server a parked run it handed over was taken, which it keeps until then for a launch that fails.
    if (task.parked_run_session_uuid) await this.syncService.renewTaskLease(task._id, this.daemonId).catch(() => null);
    return true;
  }

  /** A run a previous daemon left: held as any run is, and a run under a Codex profile is picked up from its record besides (its beat finds it again if its host is not there yet). */
  private adoptRun(run: TrackedRun): void {
    this.track(run);
    if (run.appServer) void this.profileRuns().then((r) => r.adopt(run as HeldProfileRun)).catch((err) => this.log(`Could not follow the run of task ${run.taskId}: ${err instanceof Error ? err.message : String(err)}`, "warn"));
  }

  private profileRuns(): Promise<ProfileRuns> {
    return this.runs ??= import("./codexRunScheduler.js").then(({ ProfileRuns }) => new ProfileRuns({
      host: async () => { if (!this.codexRunHost) throw new Error("this daemon cannot start a Codex run in its profile's app-server"); return this.codexRunHost(); },
      settle: async (id) => this.settleCodexRun?.(id),
      sync: this.syncService, daemonId: this.daemonId, log: this.log, register: this.registerRun, confirmMs: FINISH_CONFIRM_MS,
      untilAnswered: (what, call) => this.untilAnswered(what, call), release: (id) => this.cleanupTask(id),
      hold: (run) => { // a run the scheduler let go, or never started, is not taken up again by a late answer
      const held = this.running.get(run.taskId);
      if (held) { held.appServer = run.appServer; this.saveRuns(); } else if (this.starting.has(run.taskId)) this.track({ ...run, tmuxSession: profileRunPane(run.taskId) });
    },
      keepLease: (id) => { let lost = false; const timer = setInterval(() => void this.syncService.renewTaskLease(id, this.daemonId).then((ok) => { if (ok === false) lost = true; }, () => null), HEARTBEAT_INTERVAL_MS); return { stop: () => clearInterval(timer), lost: () => lost }; },
    }));
  }

  private track(run: TrackedRun): void {
    const heartbeatTimer = setInterval(() => this.heartbeat(run.taskId), HEARTBEAT_INTERVAL_MS);
    this.running.set(run.taskId, { ...run, heartbeatTimer });
    markTriggerRun(run, true);
    // Link the run's conversation to the task as soon as it syncs (bounded retries), so the schedule strip works DURING
    // the run and the previous completed run of a repeating schedule folds out of the inbox. completeTaskRun backfills
    // the link at run end if every attempt here loses the race.
    if (run.runSessionUuid) {
      liveRunTasks.set(run.runSessionUuid, { ...liveRunTasks.get(run.runSessionUuid), taskId: run.taskId, at: Date.now() });
      this.scheduleRunLink(run.taskId, run.runSessionUuid);
    }
    this.saveRuns();
  }

  private saveRuns(): void {
    // A stopped scheduler leaves its runs on disk for the next daemon to adopt.
    if (this.stopped) return;
    const saved: SavedRuns = {
      daemonId: this.daemonId,
      runs: [...this.running.values()].map(({ heartbeatTimer: _timer, ...run }) => run),
      sessions: Object.fromEntries(
        [...liveRunTasks].filter(([, entry]) => Date.now() - entry.at < RUN_SESSION_TTL_MS),
      ),
    };
    try {
      fs.writeFileSync(this.runsFile, JSON.stringify(saved));
    } catch (err) {
      this.log(`Could not save live runs to ${this.runsFile}: ${err instanceof Error ? err.message : String(err)}`, "warn");
    }
  }

  /**
   * `cast trigger add --precheck "<shell command>"`: run the gate before
   * spending a session, and record a skipped run when it refuses. Returns true
   * when the caller must stop — no agent is spawned and nothing is injected.
   *
   * Event triggers ignore the precheck: a webhook already IS the evidence that
   * something changed, and re-deriving it from a shell command could only
   * disagree with the event that woke the trigger.
   *
   * The runner is fully async (precheckRunner.ts) so a 60s gate parks on a
   * timer rather than stalling the daemon's event loop.
   *
   * When the skip cannot be recorded the trigger still stops here, and its
   * lease expires into reclaimStaleTasks — the gate can never strand a trigger
   * in `running`.
   */
  private async precheckRefusedRun(task: any): Promise<boolean> {
    const gate = task;
    if (!gate.precheck) return false;
    const source = gate.last_run_source ?? triggerFiringSource(task.schedule_type);
    if (!triggerPrecheckApplies(source)) return false;

    // The gate only speaks where it can speak truthfully: run somewhere else and
    // "has this checkout moved?" answers about the wrong directory. When its
    // directory is not on this device it fails closed like any gate that could
    // not run, and the skip names the directory. A trigger bound to one device
    // with another machine's path (tr-18247: the Mac mini, /home/ubuntu) used to
    // run ungated here and wake its session on every firing.
    const cwd = task.project_path || process.env.HOME;
    const mode = triggerPrecheckMode(gate.precheck_mode);
    if (!cwd || !fs.existsSync(cwd)) {
      const missing: TriggerPrecheckResult = {
        command: gate.precheck,
        timedOut: false,
        durationMs: 0,
        error: `its directory ${cwd ?? "(none)"} does not exist on this device`,
      };
      return this.recordPrecheckSkip(task, source, missing, describeTriggerPrecheckFailure(missing), gate.precheck_state, mode);
    }
    if (precheckAlreadyPassed(gate)) {
      this.log(`Running "${task.title}" ungated: it continues a firing its precheck already woke`);
      return false;
    }
    const previous: string | undefined = gate.precheck_state;
    const result = await runTriggerPrecheck({
      command: gate.precheck,
      cwd,
      env: { ...(gate.short_id ? { [TRIGGER_ENV]: gate.short_id } : {}), ...(mode === "state" ? { [TRIGGER_PRECHECK_STATE_ENV]: previous ?? "null" } : {}) },
    });
    const verdict = judgeTriggerPrecheck(mode, result, previous, precheckFingerprint);
    // Nothing of a waking verdict is kept: the firing goes back, and its next precheck must see the change again.
    if (verdict.wake && this.closing) {
      this.log(`Precheck passed for task "${task.title}" during the shutdown; the next daemon runs it`);
      return true;
    }
    if (verdict.wake) {
      // The run starts here: once its state is kept, asking the gate again would answer "unchanged".
      this.unstarted.delete(task._id);
      this.log(`Precheck passed for task "${task.title}" in ${result.durationMs}ms`);
      // The state and message live on the trigger row: the server builds an
      // inject run's frame from it, so it is written before the run starts.
      if (mode !== "exit") {
        const kept = await this.syncService.passTaskPrecheck(task._id, this.daemonId, { command: gate.precheck, mode }, verdict.state, verdict.message);
        if (!kept) this.log(`Could not keep the precheck state for task "${task.title}"; its next firing compares against the old one`, "warn");
      }
      task.precheck_message = verdict.message;
      return false;
    }

    return this.recordPrecheckSkip(task, source, result, verdict.reason ?? describeTriggerPrecheckFailure(result), verdict.state, mode);
  }

  /** Records a firing the gate refused; returns true, the caller's "stop here". */
  private async recordPrecheckSkip(task: any, source: TriggerFiringSource, result: TriggerPrecheckResult, reason: string, state: string | undefined, mode: TriggerPrecheckMode): Promise<true> {
    this.log(`Skipping ${source} run of task "${task.title}": ${reason}`);
    await this.untilAnswered(`record the skip of task ${task._id}`, () =>
      this.syncService.skipTaskRun(task._id, this.daemonId, result, reason, source, state, mode),
    ).then(() => { this.unstarted.delete(task._id); }, () => {});
    return true;
  }

  /** Runs a trigger write until the backend answers, waiting UNANSWERED_RETRY_MS between tries; throws the last error. */
  private async untilAnswered<T>(what: string, call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (err) {
        const wait = this.retryDelaysMs[attempt];
        const msg = err instanceof Error ? err.message : String(err);
        if (wait === undefined) {
          this.log(`Could not ${what} after ${attempt + 1} tries: ${msg}`, "warn");
          throw err;
        }
        this.log(`Backend did not answer (${msg}); will ${what} again in ${wait / 1000}s`, "warn");
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  // Bounded retry chain for linkRunConversation; standalone timers (not tied
  // to the RunningTask entry) so a fast run that completes before the first
  // attempt doesn't orphan the link — the mutation is idempotent either way.
  private scheduleRunLink(taskId: string, runSessionUuid: string, attempt = 0): void {
    const delaysMs = [10_000, 30_000, 90_000];
    if (attempt >= delaysMs.length) return;
    setTimeout(async () => {
      try {
        const result = await this.syncService.linkRunConversation(taskId, runSessionUuid);
        if (result.linked || !result.retry) return;
      } catch {
        // fall through to retry
      }
      this.scheduleRunLink(taskId, runSessionUuid, attempt + 1);
    }, delaysMs[attempt]);
  }

  /** One lease beat. renewTaskLease answers null when the backend did not answer: that says nothing
   *  about the lease, so the monitor stays (after a wake the first calls time out, and stopping here
   *  lets a live run's lease lapse and the trigger refire). Only false, the backend's "lost", stops it. */
  private async heartbeat(taskId: string): Promise<void> {
    const renewed = await this.syncService.renewTaskLease(taskId, this.daemonId);
    if (renewed === false) {
      this.log(`Lease for task ${taskId} lost, stopping monitor`);
      this.cleanupTask(taskId);
    } else if (renewed === null) {
      this.log(`Lease renewal for task ${taskId} unanswered`, "warn");
    }

    await this.checkTaskCompletion(taskId);
  }

  private async checkTaskCompletion(taskId: string): Promise<void> {
    const entry = this.running.get(taskId);
    if (!entry) return;
    if (entry.appServer) {
      if (await (await this.profileRuns()).check(entry as HeldProfileRun)) this.cleanupTask(taskId);
      return;
    }
    if (!entry.runSessionUuid) {
      entry.runSessionUuid = [...liveRunTasks].find(([key, receipt]) =>
        !key.startsWith("prompt:") && receipt.taskId === taskId && receipt.at >= entry.startedAt - 5_000
      )?.[0];
      if (entry.runSessionUuid) { markTriggerRun(entry, true); this.saveRuns(); }
    }

    // The session is gone only when tmux says so. A probe that timed out or failed to start says nothing
    // (tr-1474 ended a live run that way at a high load); the checks below still run, and the runtime cap bounds it.
    const session = await tmuxRunAsync(["has-session", "-t", entry.tmuxSession]);
    let strandedAgentPid: number | null = null;
    if (session.status !== 0 && isTmuxSessionMissingError(session)) {
      const lost = entry.runSessionUuid ? await lostRunAgent(entry.runSessionUuid, entry.tmuxSession, entry.startedAt) : {};
      if (lost.revivedIn) {
        this.log(`tmux session ${entry.tmuxSession} ended for task ${taskId}, but its agent session goes on in ${lost.revivedIn}; following it`);
        Object.assign(entry, { tmuxSession: lost.revivedIn, finishedSeenAt: undefined });
        this.saveRuns();
        return;
      }
      // An agent still running in a server tmux lost ends the run by its own report, its exit, or the runtime
      // cap, whose kill then goes to its pid, since tmux cannot reach it.
      if (!(strandedAgentPid = lost.pid ?? null)) {
        this.log(`tmux session ${entry.tmuxSession} ended for task ${taskId}`);
        await this.syncService.completeTaskRun(taskId, this.daemonId, "Agent session ended", undefined, entry.runSessionUuid);
        this.cleanupTask(taskId);
        return;
      }
      this.log(`tmux says ${entry.tmuxSession} is gone for task ${taskId}, but its agent (pid ${strandedAgentPid}) still runs; watching on`, "warn");
    }
    const elapsed = Date.now() - entry.startedAt;
    if (elapsed > entry.maxRuntimeMs) {
      this.log(`Task ${taskId} exceeded max runtime (${entry.maxRuntimeMs}ms), killing`);
      await tmuxRunAsync(["kill-session", "-t", entry.tmuxSession]);
      if (strandedAgentPid) try { process.kill(strandedAgentPid, "SIGTERM"); } catch {}
      await this.syncService.failTaskRun(taskId, this.daemonId, `Exceeded max runtime (${Math.round(entry.maxRuntimeMs / 60000)}min)`, entry.runSessionUuid);
      this.cleanupTask(taskId);
      return;
    }
    if (strandedAgentPid) return;
    // Detect if the agent has exited: the pane's shell has nothing under it.
    // Killing the pane cannot be undone, so the reading must hold on two beats
    // in a row: one probe that resolved after a 23 s daemon freeze read three
    // live runs as finished and killed them mid-command (tr-15620, 2026-12-08).
    if (!(await runPaneFinished(entry.tmuxSession)) || (entry.runSessionUuid && await runAgentMayLive(entry.runSessionUuid, entry.startedAt))) {
      entry.finishedSeenAt = undefined;
      return;
    }
    if (entry.finishedSeenAt === undefined) {
      entry.finishedSeenAt = Date.now();
      this.log(`Task ${taskId} pane looks finished; confirming on the next beat`);
      return;
    }
    if (Date.now() - entry.finishedSeenAt < FINISH_CONFIRM_MS) return;
    this.log(`Task ${taskId} returned to shell prompt, cleaning up`);
    await tmuxRunAsync(["kill-session", "-t", entry.tmuxSession]);
    await this.syncService.completeTaskRun(taskId, this.daemonId, "Agent exited", undefined, entry.runSessionUuid);
    this.cleanupTask(taskId);
  }

  private cleanupTask(taskId: string): void {
    const entry = this.running.get(taskId);
    if (entry) {
      clearInterval(entry.heartbeatTimer);
      this.running.delete(taskId);
      markTriggerRun(entry, false);
      void this.runs?.then((r) => r.stop(taskId));
      this.saveRuns();
      this.clearRunFiles();
    }
  }

  /** What runs that are over left behind: one that died before its script read its prompt, under this daemon or an earlier one. */
  private clearRunFiles(): void {
    void clearStoppedRunFiles((id) => this.running.has(id) || this.starting.has(id))
      .catch((err) => this.log(`Could not clear run files: ${err instanceof Error ? err.message : String(err)}`, "warn"));
  }

  private buildPrompt(task: any): string {
    return buildTriggerFrame(task, Date.now());
  }

  getRunningCount(): number {
    return this.running.size;
  }
}
