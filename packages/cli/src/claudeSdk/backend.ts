// The daemon's Claude SDK backend: which conversations run through an SDK host
// instead of a tmux pane, and the five things the daemon asks of one (start,
// deliver, interrupt, stop, reattach). daemon.ts owns everything codecast-wide
// (the status sink, the permission card pipeline, server writes) and passes it
// in as deps, so this module only knows hosts.
//
// One home per fact: the conversation → session binding and the launch spec
// live in conversations.json beside the hosts' own files, so a daemon that
// restarts knows an SDK conversation even when its host has died, and resumes
// it on the next delivery instead of starting a tmux pane.

import * as fs from "node:fs";
import * as path from "node:path";
import { stopLaunchdJob } from "../launchdJob.js";
import { attachSdkHost, cleanupDeadHost, hostProcessAlive, launchSdkHost, readHostState, type SdkHostClient } from "./client.js";
import type { SdkLaunchSpec } from "./options.js";
import { sdkHostDir, sdkHostPaths, writeFileAtomic } from "./paths.js";
import type { MemoryNews } from "../memoryScope.js";
import { resumePin, type AccountPinBy } from "./resumePin.js";
import { keepInSlices, keepRecordText, keepSecondNames } from "../workspace/recordHold.js";
import { askAnswerFromPoll, AUTO_ALLOW_TOOLS, planAnswerFromPoll, QUESTION_TOOLS } from "./pollAnswer.js";
import type { SdkActivity, SdkImage, SdkPermissionAnswer, SdkPermissionRequest, SdkTurnError } from "./protocol.js";
import { MINIMUM_CLAUDE_VERSION, versionAtLeast } from "./session.js";
import { claudeTooOld, plainStartTrouble, SdkStartError } from "./startFailure.js";
import { parsePollMessage } from "../pollMessage.js";
import { answerSentAt, clearResumeFailures, noteResumeFailure, resumeFailureCause, resumeParkRemainingMs } from "../pendingPromptHold.js";
import { descendantRows, snapshotProcessTableAsync } from "../processTable.js";
import type { LivenessVerdict } from "@codecast/shared/contracts";
import { SDK_QUESTION_HOLD_REASON } from "@codecast/shared/contracts/deliveryHold";

/**
 * A rebuild ordered into a folder other than the one this SDK session runs in
 * (a folder move, ct-103570). Its transcript can't be resumed there, so the
 * daemon drops the binding and reconstitutes the session in the new folder.
 * The same folder by another spelling (a symlink) is not a move.
 */
export function resumeLeavesSdkFolder(bindingCwd: string | undefined, projectPath: unknown, forceReconstitute: boolean): boolean {
  if (!forceReconstitute || !bindingCwd || typeof projectPath !== "string" || !projectPath) return false;
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(bindingCwd) !== real(projectPath);
}

/** The longest a machine waits between tries at a session that keeps failing to start, so one whose cause was fixed is soon back. */
export const START_PAUSE_MAX_MS = 10 * 60_000;

/** Shift+Tab's cycle in Claude Code. */
const PERMISSION_MODE_CYCLE = ["default", "acceptEdits", "plan", "bypassPermissions", "auto"];

/**
 * A message a machine sent reached a session whose agent is waiting on the person's answer. It
 * must neither answer nor dismiss that question, so the daemon holds it (as it holds a message a
 * terminal dialog refuses) and delivers it once the question is closed.
 */
export class SdkQuestionOpenError extends Error {
  readonly holdReason = SDK_QUESTION_HOLD_REASON;
  constructor() {
    super("the agent is waiting for a human answer to its question");
  }
}

export interface ClaudeSdkBackendDeps {
  log: (line: string) => void;
  /** argv that runs cast itself (resolveCastInvocation). */
  castArgv: () => string[];
  /** The account and provider-key prefix a tmux launch line would start with. */
  shellPrefix: (account: string | undefined, agent: "claude" | "grok", pinBy?: AccountPinBy, spec?: SdkLaunchSpec) => string | Promise<string>;
  /** What the status hook would have posted. */
  activity: (conversationId: string, sessionId: string, activity: SdkActivity, launchToken: string | undefined) => void;
  /**
   * Open the web card for a permission prompt (or bind to `request.cardId`, the
   * card a previous daemon opened) and resolve with the person's answer, or null
   * when the wait ends unanswered. `settled` aborts when the prompt ends without
   * the card; `opened` records the card's id on the host.
   */
  permission: (conversationId: string, sessionId: string, request: SdkPermissionRequest, settled: AbortSignal, opened: (cardId: string) => void) => Promise<SdkPermissionAnswer | null>;
  memoryError?: (conversationId: string, ...news: MemoryNews) => void;
  turnError: (conversationId: string, sessionId: string, error: SdkTurnError) => void;
  /** The host is gone: Claude exited, or the host died. The binding stays, so the next delivery resumes. `abandonedCards` are cards it left open that nothing can answer now. */
  stopped: (conversationId: string, sessionId: string, reason: string, abandonedCards?: string[]) => void;
  /**
   * The account a resume runs on: the server's answer (after a usage limit it re-points a
   * conversation at the account this device continues on), else the one the session started on.
   * `pinBy: "machine"` when the machine chose that pin, so a spent account yields to one with room.
   */
  resumeAccount: (conversationId: string, saved: string | undefined) => Promise<{ account?: string; pinBy?: AccountPinBy }>;
  /** The environment a new host for this conversation starts with: the saved spec's, with what must come from the server's row at every launch asked again (the session's no-memory flag). Throws when it cannot be told. */
  launchEnv?: (conversationId: string, spec: SdkLaunchSpec) => Promise<SdkLaunchSpec["env"]>;
  /** May this conversation's session come back in a new host now (the resume gate: lifecycle, owner)? */
  mayResume: (conversationId: string, sessionId: string, userInitiated: boolean) => Promise<boolean>;
  /**
   * The model and effort a resume continues with, read from the transcript as the tmux resume reads
   * them (a `/model` or effort change made mid-session lives there, not in the start's argv).
   * Each as `["--model", "x"]`, empty when the transcript names none.
   */
  resumeModelEffort: (sessionId: string, cwd: string, claudeProfile?: SdkLaunchSpec["claudeProfile"]) => { model: string[]; effort: string[] };
  /**
   * Where a new host runs when the folder the session ran in is gone: the folder the tmux resume
   * would place it in (resolveResumeCwdOrRefuse: a torn-down worktree maps to its checkout), else a
   * refusal naming why. Claude cannot start in a missing folder, so launching there fails every retry.
   */
  resumeCwd: (conversationId: string, sessionId: string, cwd: string) => Promise<{ cwd: string } | { refused: string }>;
  /** Has the agent written a transcript for this session? A session nobody typed into has none, and starts fresh. */
  transcriptExists: (sessionId: string, cwd: string, agent: "claude" | "grok") => boolean;
  /** Puts the newest of the session's transcripts where a Claude resumed in `cwd` reads it; throws when it would resume an older one. */
  placeTranscript: (conversationId: string, sessionId: string, cwd: string, claudeProfile?: SdkLaunchSpec["claudeProfile"]) => Promise<void>;
  /** Does the session's transcript already hold this prompt, written since `since` (ms)? Guards a resend of a message already sent. */
  /** Whether Claude already recorded the user line it was sent under `uuid` (a retried delivery after a host death or daemon restart). */
  transcriptHas: (sessionId: string, uuid: string) => Promise<boolean>;
  /** Claude moved to a new session in the same host (a /clear): the conversation now follows `next`. */
  sessionChanged: (conversationId: string, previous: string, next: string) => void;
  /** A new host took the session up again after the old one stopped. The server may have reaped its row in the meantime, so it registers again. */
  resumed: (conversationId: string, sessionId: string) => void;
  /** A start the person asked for failed, or starts keep failing and machines now wait between tries: show them `told`. */
  unableToStart?: (conversationId: string, told: string) => void;
  /** The session has no question open any more (answered, interrupted, or the host is gone): a message held for it can go. */
  questionClosed?: (conversationId: string) => void;
  /** Claude Code is older than the backend needs; the daemon falls back to tmux. */
  tooOld: (conversationId: string, sessionId: string, version: string | null, minimum: string) => void;
}

interface Binding {
  /** The Claude session the conversation is in now, and the one a new host resumes. */
  sessionId: string;
  /** The session the running host was started for: its socket and state files carry this id. */
  hostId: string;
  /**
   * When each recent message was first sent, by message id. A host acknowledges a send once it is in
   * its own queue, before Claude has taken it, so a message the daemon retries (a host that died, a
   * row the server put back) is sent again only when the transcript does not hold it.
   */
  sentAt?: Record<string, number>;
  spec: SdkLaunchSpec;
  account?: string;
  /** Who chose `account` (chooseLaunchAccount): absent is a person. */
  accountPinBy?: AccountPinBy;
}

interface Live {
  client: SdkHostClient;
  prompts: Map<string, AbortController>;
  /** Some activity reached the daemon live; until then the host's snapshot is the only record of it. */
  heard: boolean;
}

/** Image tags the daemon writes into a message for each attachment it downloaded: `[Image /path]`. The path starts at the home folder, whose name may hold a space. */
const IMAGE_TAG = /\[Image (\/[^\]\r\n]+)\]/g;
const MEDIA_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/**
 * An image the API takes inline: 5 MB once base64-encoded. A bigger one (a phone photo) or a type
 * it does not take (HEIC) rides its tag alone, as on tmux, and Claude's Read tool opens and resizes it.
 */
const MAX_INLINE_IMAGE_BYTES = 3_500_000;

/** The images a message's tags name, read for the SDK. The text keeps the tags, as the tmux paste does. */
export function imagesFromTags(text: string, read: (p: string) => Buffer = (p) => fs.readFileSync(p)): SdkImage[] {
  const out: SdkImage[] = [];
  for (const m of text.matchAll(IMAGE_TAG)) {
    const mediaType = MEDIA_TYPES[path.extname(m[1]).toLowerCase()];
    if (!mediaType) continue;
    try {
      const bytes = read(m[1]);
      if (bytes.length <= MAX_INLINE_IMAGE_BYTES) out.push({ mediaType, data: bytes.toString("base64") });
    } catch {}
  }
  return out;
}

/** `args` with `flag`'s occurrences replaced by `replacement` (a flag and its value); unchanged when it is empty. */
export function withFlags(args: string[], flag: string, replacement: string[]): string[] {
  if (!replacement.length) return args;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) { i++; continue; }
    if (args[i].startsWith(`${flag}=`)) continue;
    out.push(args[i]);
  }
  return [...out, ...replacement];
}

/** Resolves true once the host's Claude answered initialize, false if the host stops or `ms` pass first. */
function initialized(client: SdkHostClient, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (v: boolean) => {
      clearTimeout(timer);
      client.off("state", check);
      client.off("gone", check);
      resolve(v);
    };
    const check = () => {
      if (client.gone || client.state?.status === "stopped") settle(false);
      else if (client.state?.init) settle(true);
    };
    const timer = setTimeout(() => settle(false), ms);
    client.on("state", check);
    client.on("gone", check);
    check();
  });
}

export class ClaudeSdkBackend {
  private readonly bindings = new Map<string, Binding>();
  private readonly live = new Map<string, Live>();
  /** Each conversation's start, attach, resume and stop run one at a time, in order. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Conversations whose start is queued or running: the SDK owns them before their binding exists. */
  private readonly starting = new Set<string>();
  private readonly tooOldHosts = new WeakSet<SdkHostClient>();
  private readonly registry: string;

  constructor(private readonly deps: ClaudeSdkBackendDeps, private readonly dir: string = sdkHostDir(), private readonly launchOpts: { noLaunchd?: boolean; startTimeoutMs?: number; initTimeoutMs?: number; attachTimeoutMs?: number } = {}) {
    this.registry = path.join(dir, "conversations.json");
    try {
      const saved = JSON.parse(fs.readFileSync(this.registry, "utf-8")) as Record<string, Binding>;
      for (const [conv, b] of Object.entries(saved)) if (b?.sessionId && b.spec) {
        const { spawnPrefix: _legacy, ...spec } = b.spec;
        this.bindings.set(conv, { ...b, spec, hostId: b.hostId ?? b.sessionId });
      }
    } catch {}
  }

  private save(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.registry, JSON.stringify(Object.fromEntries(this.bindings)));
  }

  /** Does this conversation run on the SDK backend? */
  owns(conversationId: string): boolean {
    return this.bindings.has(conversationId) || this.starting.has(conversationId);
  }

  /**
   * Does a resume still run on the SDK? A forced rebuild into another folder
   * (a folder move, ct-103570) drops the binding first, so the session is
   * rebuilt there instead of restarting from the binding in the old folder.
   */
  async ownsIn(conversationId: string, projectPath: unknown, forceReconstitute: boolean): Promise<boolean> {
    if (!this.owns(conversationId)) return false;
    if (!resumeLeavesSdkFolder(this.specFor(conversationId)?.cwd, projectPath, forceReconstitute)) return true;
    this.deps.log(`[claude-sdk] ${conversationId.slice(0, 12)} moved to ${String(projectPath)}: dropping its SDK binding to rebuild it there`);
    await this.stop(conversationId, { forget: true }).catch((err) => this.deps.log(`[claude-sdk] stop failed: ${err instanceof Error ? err.message : String(err)}`));
    return false;
  }

  /** The conversation an SDK session belongs to. */
  conversationForSession(sessionId: string): string | undefined {
    for (const [conv, b] of this.bindings) if (b.sessionId === sessionId) return conv;
    return undefined;
  }

  specFor(conversationId: string): SdkLaunchSpec | undefined {
    return this.bindings.get(conversationId)?.spec;
  }

  /** The mode the running session last reported. */
  permissionModeFor(conversationId: string): string | null {
    return this.live.get(conversationId)?.client.state?.init?.permissionMode ?? null;
  }

  sessionFor(conversationId: string): string | undefined {
    return this.bindings.get(conversationId)?.sessionId;
  }

  isRunning(conversationId: string): boolean {
    const l = this.live.get(conversationId);
    return !!l && !l.client.gone;
  }

  /**
   * Is the conversation's host process there? A start, attach or resume in
   * progress cannot answer yet. A host pid is definitive, unlike a pane probe:
   * no state file, or a pid that is gone, is an observed exit.
   */
  async hostVerdict(conversationId: string): Promise<LivenessVerdict> {
    if (this.isRunning(conversationId)) return "live";
    if (this.locks.has(conversationId) || this.starting.has(conversationId)) return "unverifiable";
    const b = this.bindings.get(conversationId);
    if (!b) return "exited";
    const state = readHostState(b.hostId, this.dir);
    // Claude exited inside the host: the host says so and is on its way out.
    if (!state || state.status === "stopped") return "exited";
    return await hostProcessAlive(state.pid, b.hostId, this.dir) ? "live" : "exited";
  }

  /**
   * Run `fn` after every earlier start, attach, resume or stop of this
   * conversation has finished. A delivery that arrives while a host boots
   * then waits for that host instead of reading its missing state file as a
   * dead host, and a start never races a resume into two hosts.
   */
  private withLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(conversationId) ?? Promise.resolve()).catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.locks.set(conversationId, tail);
    void tail.then(() => { if (this.locks.get(conversationId) === tail) this.locks.delete(conversationId); });
    return run;
  }

  /** Start a fresh or resumed session for a conversation, replacing any host it had. */
  start(conversationId: string, launch: SdkLaunchSpec, account?: string, accountPinBy?: AccountPinBy): Promise<SdkHostClient> {
    this.starting.add(conversationId);
    return this.withLock(conversationId, async () => {
      await this.stopHost(conversationId);
      // A start that continues a session Claude already wrote (a switch from tmux, a start naming an
      // old session) keeps the model and effort the session last ran, as every resume does.
      const { spawnPrefix: _legacy, ...current } = launch;
      const spec = current.resume ? this.withResumeModelEffort(current) : current;
      this.bindings.set(conversationId, { sessionId: spec.sessionId, hostId: spec.sessionId, spec, account, ...(accountPinBy ? { accountPinBy } : {}), sentAt: {} });
      this.save();
      try {
        const client = await this.launch(conversationId, spec, await this.deps.shellPrefix(account, spec.agent ?? "claude", accountPinBy, spec));
        clearResumeFailures(conversationId, this.deps.log);
        return client;
      } catch (err) {
        // A start that did not come up leaves nothing behind for a queued delivery to resume.
        this.forget(conversationId);
        throw err;
      }
    }).finally(() => this.starting.delete(conversationId));
  }

  /** The model and effort the transcript last ran replace the launch's (an empty answer keeps them). */
  private withResumeModelEffort(spec: SdkLaunchSpec): SdkLaunchSpec {
    // Grok keeps its model and effort in the session it loads; only Claude's resume reads them back.
    if (spec.agent === "grok") return spec;
    const { model, effort } = this.deps.resumeModelEffort(spec.sessionId, spec.cwd, spec.claudeProfile);
    return { ...spec, args: withFlags(withFlags(spec.args, "--model", model), "--effort", effort) };
  }

  private async launch(conversationId: string, spec: SdkLaunchSpec, shellPrefix: string): Promise<SdkHostClient> {
    if (spec.resume && spec.agent !== "grok") await this.deps.placeTranscript(conversationId, spec.sessionId, spec.cwd, spec.claudeProfile);
    const client = await launchSdkHost(spec, { memoryError: (...news) => this.deps.memoryError?.(conversationId, ...news), castArgv: this.deps.castArgv(), shellPrefix, dir: this.dir, log: this.deps.log, noLaunchd: this.launchOpts.noLaunchd, startTimeoutMs: this.launchOpts.startTimeoutMs });
    this.adopt(conversationId, client);
    // Up means Claude answered initialize. A Claude that never does (a stuck MCP server, a login
    // wait) is a failed start, so the caller falls back to tmux or retries, instead of every
    // delivery waiting on it forever.
    const ready = await initialized(client, this.launchOpts.initTimeoutMs ?? 180_000);
    // The host reports its Claude before it stops an old one, and that report can be the last this client hears.
    const version = client.state?.init?.version ?? null;
    if (spec.agent !== "grok" && (client.goneReason === "too_old" || (version && !versionAtLeast(version, MINIMUM_CLAUDE_VERSION)))) {
      this.refuseTooOld(conversationId, client, version, MINIMUM_CLAUDE_VERSION);
      await this.stopHost(conversationId);
      this.forget(conversationId);
      clearResumeFailures(conversationId, this.deps.log);
      throw new Error(claudeTooOld(version, MINIMUM_CLAUDE_VERSION));
    }
    if (!ready) {
      const reason = client.goneReason;
      await this.stopHost(conversationId);
      throw new Error(`${spec.agent === "grok" ? "Grok" : "Claude Code"} did not finish starting in its host${reason ? `: ${reason}` : ""}`);
    }
    // The start's own boundary can be reported before this client connected; the snapshot holds it.
    const live = this.live.get(conversationId);
    const snapshot = client.state?.activity;
    if (live && !live.heard && snapshot) this.deps.activity(conversationId, this.bindings.get(conversationId)?.sessionId ?? client.sessionId, snapshot, spec.env.CODECAST_LAUNCH_TOKEN);
    return client;
  }

  /** Claude Code is older than this backend needs: drop the session from it and say so, once a host. */
  private refuseTooOld(conversationId: string, client: SdkHostClient, version: string | null, minimum: string): void {
    if (this.tooOldHosts.has(client)) return;
    this.tooOldHosts.add(client);
    this.deps.log(`[claude-sdk] Claude Code ${version ?? "?"} is older than ${minimum}; ${conversationId.slice(0, 12)} falls back to tmux`);
    const sessionId = this.bindings.get(conversationId)?.sessionId ?? client.sessionId;
    void this.stop(conversationId, { forget: true });
    this.deps.tooOld(conversationId, sessionId, version, minimum);
  }

  /** Wire a connected host's events into the daemon. */
  private adopt(conversationId: string, client: SdkHostClient): void {
    // Read at each event: a /clear moves the conversation to a new session mid-host.
    const current = () => this.bindings.get(conversationId)?.sessionId ?? client.sessionId;
    const follow = (claudeSessionId: string) => {
      const b = this.bindings.get(conversationId);
      if (!b || b.sessionId === claudeSessionId) return;
      this.bindings.set(conversationId, { ...b, sessionId: claudeSessionId, spec: { ...b.spec, sessionId: claudeSessionId } });
      this.save();
      this.deps.log(`[claude-sdk] ${conversationId.slice(0, 12)} moved from ${b.sessionId.slice(0, 8)} to ${claudeSessionId.slice(0, 8)}`);
      this.deps.sessionChanged(conversationId, b.sessionId, claudeSessionId);
    };
    client.on("session", follow);
    client.on("state", (st) => { if (st.claudeSessionId) follow(st.claudeSessionId); });
    const prompts = new Map<string, AbortController>();
    const previous = this.live.get(conversationId);
    if (previous && previous.client !== client) previous.client.close();
    const live: Live = { client, prompts, heard: false };
    this.live.set(conversationId, live);
    const openPrompt = (request: SdkPermissionRequest) => {
      if (QUESTION_TOOLS.has(request.toolName) || prompts.has(request.requestId)) return;
      if (AUTO_ALLOW_TOOLS.has(request.toolName)) {
        prompts.set(request.requestId, new AbortController());
        void client.answer(request.requestId, { behavior: "allow" });
        return;
      }
      const settled = new AbortController();
      prompts.set(request.requestId, settled);
      const opened = (cardId: string) => void client.annotate(request.requestId, cardId);
      void this.deps.permission(conversationId, current(), request, settled.signal, opened).then(async (answer) => {
        if (settled.signal.aborted || client.gone) return;
        // No card and no answer: the session has no terminal dialog to fall back on, so it must not wait forever.
        const final = answer ?? { behavior: "deny" as const, message: "codecast could not show this permission request; ask again or do it another way." };
        const r = await client.answer(request.requestId, final);
        if (!r.ok) this.deps.log(`[claude-sdk] answer for ${request.toolName} ${request.requestId.slice(0, 8)} not taken: ${r.error}`);
      }).catch((err) => this.deps.log(`[claude-sdk] permission card failed: ${(err as Error).message}`));
    };
    client.on("activity", (a) => {
      live.heard = true;
      this.deps.activity(conversationId, current(), a, this.bindings.get(conversationId)?.spec.env.CODECAST_LAUNCH_TOKEN);
    });
    client.on("permission", openPrompt);
    // A prompt that ended without its card (the turn was interrupted, Claude moved on) closes the card.
    client.on("permission_settled", (requestId, by) => {
      if (by === "abort") prompts.get(requestId)?.abort();
      prompts.delete(requestId);
      if (!client.state?.pending.some((p) => QUESTION_TOOLS.has(p.toolName))) this.deps.questionClosed?.(conversationId);
    });
    client.on("result", (r) => {
      if (r.isError && r.error) this.deps.turnError(conversationId, current(), r.error);
    });
    client.on("too_old", (version, minimum) => this.refuseTooOld(conversationId, client, version, minimum));
    client.on("gone", (reason) => {
      for (const c of prompts.values()) c.abort();
      prompts.clear();
      this.deps.questionClosed?.(conversationId);
      if (this.live.get(conversationId)?.client === client) this.live.delete(conversationId);
      this.deps.log(`[claude-sdk] host for ${conversationId.slice(0, 12)} (${current().slice(0, 8)}) gone: ${reason}`);
      this.deps.stopped(conversationId, current(), reason);
    });
    // A reattached host may hold prompts a previous daemon opened cards for; its state lists them.
    const replay = () => { for (const request of client.state?.pending ?? []) openPrompt(request); };
    replay();
    client.on("state", replay);
  }

  /**
   * On a held machine, the files of a host this daemon did not start. One started before 1.1.766 deletes its spec and
   * state when its session ends, hold or not. reattachAll and stopHost give them second names in kept (keepHostFiles);
   * here they get them again as it says it is ending, which it does after writing its last state and before it deletes
   * anything, so a hold set meanwhile counts too. A state gone by then is kept as the daemon received it. A host on newer
   * code sets its own files aside, and its names here point at the same files.
   */
  private keepFilesOf(client: SdkHostClient): void {
    try {
      const { spec, state, log } = client.paths;
      let last = client.state;
      client.on("state", (s) => { last = s; });
      client.once("gone", () => {
        try {
          if (keepSecondNames([spec, state, log], "claude-sdk", this.deps.log).includes(state) && last) keepRecordText(state, JSON.stringify(last), "claude-sdk", this.deps.log);
        } catch {}
      });
    } catch {}
  }

  /** On a held machine, second names in kept for a host's spec, state and log, attached or not (keepFilesOf). */
  private keepHostFiles(hostId: string): void {
    try { keepSecondNames(this.hostFiles(hostId), "claude-sdk", this.deps.log); } catch {}
  }
  private hostFiles(hostId: string): string[] {
    const p = sdkHostPaths(hostId, this.dir);
    return [p.spec, p.state, p.log];
  }

  /** Count a start that failed; past the threshold machines wait longer after each (noteResumeFailure). */
  private startFailed(conversationId: string, raw: string, why: { missing?: string; asked?: boolean } = {}): SdkStartError {
    const { missing, asked } = why;
    const reason = missing ? `its folder ${missing} is not on this machine` : plainStartTrouble(raw, this.bindings.get(conversationId)?.spec.agent);
    this.deps.log(`[claude-sdk] ${conversationId.slice(0, 12)} did not start: ${raw}`);
    // A binding dropped meanwhile (a Claude too old for this backend) has nothing left to start here.
    if (!this.bindings.has(conversationId)) return new SdkStartError(reason, raw, raw);
    const waits = noteResumeFailure(conversationId, reason, this.deps.log, Date.now(), { maxMs: START_PAUSE_MAX_MS, ...(missing ? { fixed: () => fs.existsSync(missing) } : {}) }) > 0;
    // A missing folder was told by resumeCwd, with what to do about it.
    if (missing) return new SdkStartError(reason, raw, raw);
    const failed = new SdkStartError(reason, raw);
    if (waits || asked) this.deps.unableToStart?.(conversationId, failed.told);
    return failed;
  }

  /**
   * The running host for a conversation: the live one, a host a previous daemon started, or a resumed one.
   * While starts keep failing, only a person's try (`userInitiated`, or `person` for a message they sent) starts another.
   */
  async ensure(conversationId: string, opts: { userInitiated?: boolean; person?: boolean } = {}): Promise<SdkHostClient | null> {
    const l = this.live.get(conversationId);
    if (l && !l.client.gone && !this.locks.has(conversationId)) return l.client;
    return this.withLock(conversationId, async () => {
      const current = this.live.get(conversationId);
      if (current && !current.client.gone) return current.client;
      const binding = this.bindings.get(conversationId);
      if (!binding) return null;
      const attached = await attachSdkHost(binding.hostId, this.dir, this.launchOpts.attachTimeoutMs);
      if (attached) {
        this.keepFilesOf(attached);
        this.adopt(conversationId, attached);
        // What happened while no daemon listened (a turn ended, a prompt opened) is in the host's
        // snapshot, not in a frame: report it once, so the session is filed where it stands.
        const activity = attached.state?.activity;
        if (activity) this.deps.activity(conversationId, this.bindings.get(conversationId)?.sessionId ?? attached.sessionId, activity, binding.spec.env.CODECAST_LAUNCH_TOKEN);
        return attached;
      }
      if (!opts.userInitiated && !opts.person && resumeParkRemainingMs(conversationId) > 0) throw new SdkStartError(resumeFailureCause(conversationId)!);
      // Decided here, under the lock, so a message that queued behind a kill cannot bring the session back.
      if (!await this.deps.mayResume(conversationId, binding.sessionId, !!opts.userInitiated)) {
        throw new Error(`the Claude SDK session for ${conversationId} may not be resumed now`);
      }
      cleanupDeadHost(binding.hostId, this.dir);
      const resume = this.deps.transcriptExists(binding.sessionId, binding.spec.cwd, binding.spec.agent ?? "claude");
      this.deps.log(`[claude-sdk] ${resume ? "resuming" : "starting"} ${binding.sessionId.slice(0, 8)} for ${conversationId.slice(0, 12)} in a new host`);
      const placed = fs.existsSync(binding.spec.cwd) ? { cwd: binding.spec.cwd } : await this.deps.resumeCwd(conversationId, binding.sessionId, binding.spec.cwd);
      if ("refused" in placed) throw this.startFailed(conversationId, placed.refused, { missing: binding.spec.cwd });
      if (placed.cwd !== binding.spec.cwd) this.deps.log(`[claude-sdk] ${binding.sessionId.slice(0, 8)} ran in ${binding.spec.cwd}, which is gone; resuming in ${placed.cwd}`);
      // The transcript and its model and effort are found under the folder the session ran in.
      const base = { ...binding.spec, sessionId: binding.sessionId, resume };
      const planned = { ...(resume ? this.withResumeModelEffort(base) : base), cwd: placed.cwd };
      const spec = this.deps.launchEnv ? { ...planned, env: await this.deps.launchEnv(conversationId, planned) } : planned;
      const { account, accountPinBy } = resumePin(await this.deps.resumeAccount(conversationId, binding.account), binding);
      const { accountPinBy: _held, ...rest } = binding;
      this.bindings.set(conversationId, { ...rest, hostId: spec.sessionId, spec, account, ...(accountPinBy ? { accountPinBy } : {}) });
      this.save();
      // Outside the count: what it refuses (a profile that is not on this machine) is no failed start, and says itself what to do.
      const shellPrefix = await this.deps.shellPrefix(account, spec.agent ?? "claude", accountPinBy, spec);
      const client = await this.launch(conversationId, spec, shellPrefix).catch((err) => { throw this.startFailed(conversationId, err instanceof Error ? err.message : String(err), { asked: opts.userInitiated }); });
      clearResumeFailures(conversationId, this.deps.log);
      this.deps.resumed(conversationId, this.bindings.get(conversationId)?.sessionId ?? spec.sessionId);
      return client;
    });
  }

  /**
   * Deliver a message. A poll answer goes to the question Claude is blocked on;
   * prose sent while a question is open answers it in the person's words, as
   * typing at the terminal does. Anything else is a user turn (priority "next"
   * while a turn runs). Throws when the host cannot take it, so the daemon retries.
   * While a question is open, a message a machine sent (`machine`) is neither: it throws
   * SdkQuestionOpenError and the daemon holds it, unless `forced` (the person chose to send it anyway).
   * So is a "Send again" of a refused answer (`lateResend`): its words are no answer to whatever is open now,
   * and answering with them would deny a question the person never saw.
   */
  /** `uuid` is the id Claude records the user line under (deliveryEchoLedger): the echo settles the send by it. */
  async deliver(conversationId: string, messageId: string, text: string, uuid?: string, from: { machine?: boolean; lateResend?: boolean; forced?: boolean } = {}): Promise<"sent" | "answered" | "dropped"> {
    const client = await this.ensure(conversationId, { person: !from.machine || from.forced });
    if (!client) throw new Error(`no Claude SDK session for ${conversationId}`);
    const poll = parsePollMessage(text);
    const questions = (client.state?.pending ?? []).filter((p) => QUESTION_TOOLS.has(p.toolName));
    // Two can be open at once: the one the answer names, else the first.
    const question = questions.find((p) => p.toolUseId === poll?.tool_use_id) ?? questions[0];
    // An answer presses nothing unless the call it answers is the one waiting (lateAnswer.ts).
    const late = poll && (await import("../lateAnswer.js")).lateSdkAnswer(poll, client.state?.pending ?? [], question, answerSentAt(messageId), this.bindings.get(conversationId)?.spec.agent);
    if (late) throw late;
    if (question && !poll && (from.machine || from.lateResend) && !from.forced) throw new SdkQuestionOpenError();
    if (question) {
      // Prose instead of an answer closes the question, as typing at the terminal does, and then goes
      // in as the person's own message, so the transcript holds it and the pending row is acknowledged.
      const answer = poll
        ? question.toolName === "AskUserQuestion" ? askAnswerFromPoll(question.input, poll) : planAnswerFromPoll(poll, question.modeBeforePlan)
        : { behavior: "deny" as const, message: "The user replied in chat instead of answering; their message follows." };
      // A pick that names nothing on this question (a stray Enter, the menu's own "type something"
      // row) dismisses it: left open, Claude would wait on it forever.
      const typed = (poll?.text ?? "").trim();
      const final = answer ?? (poll
        ? typed
          ? { behavior: "deny" as const, message: `The user answered in their own words instead of picking an option: ${typed}` }
          : { behavior: "deny" as const, message: "The user dismissed the question without picking an option." }
        : null);
      if (final) {
        const r = await client.answer(question.requestId, final);
        if (r.ok && poll) return "answered";
        if (!r.ok) this.deps.log(`[claude-sdk] ${question.toolName} answer not taken: ${r.error}`);
      }
    }
    // A poll answer for a question that is no longer open delivers its prose, never its keys.
    const body = poll ? (poll.text ?? "").trim() : text;
    if (!body) {
      this.deps.log(`[claude-sdk] dropped a stale menu answer for ${conversationId.slice(0, 12)}`);
      return "dropped";
    }
    // Kept in the binding, so the guard outlives a daemon restart as well as a host death.
    const sentAt = { ...(this.bindings.get(conversationId)?.sentAt ?? {}) };
    const triedAt = sentAt[messageId];
    if (triedAt !== undefined && uuid && await this.deps.transcriptHas(this.bindings.get(conversationId)?.sessionId ?? client.sessionId, uuid)) {
      this.setSentAt(conversationId, messageId, undefined);
      this.deps.log(`[claude-sdk] msg ${messageId.slice(0, 8)} already reached Claude; not sending it again`);
      return "sent";
    }
    if (triedAt === undefined) this.setSentAt(conversationId, messageId, Date.now());
    const r = await client.send(messageId, body, imagesFromTags(body), uuid);
    if (!r.ok) throw new Error(`Claude SDK host refused the message: ${r.error}`);
    return "sent";
  }

  private setSentAt(conversationId: string, messageId: string, at: number | undefined): void {
    const b = this.bindings.get(conversationId);
    if (!b) return;
    const sentAt = { ...(b.sentAt ?? {}) };
    if (at === undefined) delete sentAt[messageId];
    else sentAt[messageId] = at;
    const ids = Object.keys(sentAt);
    if (ids.length > 50) delete sentAt[ids[0]];
    this.bindings.set(conversationId, { ...b, sentAt });
    this.save();
  }

  /** Change the running session's model. False when no host runs it. */
  async setModel(conversationId: string, model: string | null): Promise<boolean> {
    const l = this.live.get(conversationId);
    return !!l && !l.client.gone && (await l.client.setModel(model)).ok;
  }

  /** Change the running session's permission mode: to `target`, or to the next
   *  one it takes in Shift+Tab's order. Claude refuses auto where the account or
   *  model lacks it, and bypass where the launch did not allow it, so a refused
   *  mode is stepped over. One that got no answer is not: going on could end in
   *  a mode that asks for less than the one the press was for. */
  async setPermissionMode(conversationId: string, target?: string): Promise<{ mode: string } | { error: string }> {
    const at = PERMISSION_MODE_CYCLE.indexOf(this.permissionModeFor(conversationId) ?? "default");
    const next = PERMISSION_MODE_CYCLE.map((_, i) => PERMISSION_MODE_CYCLE[(at + 1 + i) % PERMISSION_MODE_CYCLE.length]!);
    let error = "is not running";
    for (const mode of target ? [target] : next.slice(0, -1)) {
      const client = this.live.get(conversationId)?.client;
      if (!client || client.gone) break;
      const reply = await client.setPermissionMode(mode);
      if (reply.ok) return { mode };
      error = `did not change to ${mode}: ${reply.error}`;
      if (!reply.refused) break;
    }
    return { error: `The Claude SDK session for ${conversationId} ${error}` };
  }

  /** Interrupt the running turn and wait for it to drain. False when nothing ran here. */
  async interrupt(conversationId: string): Promise<boolean> {
    const l = this.live.get(conversationId);
    if (!l || l.client.gone) return false;
    const r = await l.client.interrupt();
    return r.ok;
  }

  /** Stop the conversation's host. `forget` also drops the binding (a kill, an agent switch). */
  stop(conversationId: string, opts: { forget: boolean }): Promise<boolean> {
    return this.withLock(conversationId, async () => {
      const stopped = await this.stopHost(conversationId);
      if (opts.forget) this.forget(conversationId);
      return stopped;
    });
  }

  /**
   * Park the conversation (`cast hibernate`): stop its host and keep the
   * binding, so the next delivery or `cast wake` resumes it in a new host.
   * `ready` is the last look before the stop and `parked` records the park,
   * both under the conversation's lock, so a delivery queued behind the park
   * resumes the session only after the park is recorded, and clears it.
   */
  park(conversationId: string, hooks: { ready: () => boolean | Promise<boolean>; parked: () => void }): Promise<boolean> {
    return this.withLock(conversationId, async () => {
      if (!this.isRunning(conversationId) || !(await hooks.ready())) return false;
      const stopped = await this.stopHost(conversationId);
      if (stopped) hooks.parked();
      return stopped;
    });
  }

  /** What the running host last reported about itself: its pid, session, status and last error. */
  hostSnapshot(conversationId: string) {
    return this.live.get(conversationId)?.client.state;
  }

  /**
   * Stop the conversation's host and wait until its process is gone, so a
   * host started next (with the same session id and files, maybe) never
   * shares them with the old one. A host that does not take the stop request
   * is signalled, then killed with its process tree.
   */
  private async stopHost(conversationId: string): Promise<boolean> {
    const l = this.live.get(conversationId);
    const hostId = this.bindings.get(conversationId)?.hostId;
    // Before the request or the signal: an old host deletes its files as it ends, attached or not.
    if (hostId) this.keepHostFiles(hostId);
    const hostState = hostId ? readHostState(hostId, this.dir) : null;
    const pid = hostState?.pid;
    const alive = async () => !!pid && !!hostId && await hostProcessAlive(pid, hostId, this.dir);
    let asked = false;
    if (l && !l.client.gone) asked = (await l.client.stop()).ok;
    const waitGone = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (await alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
    };
    if (asked) await waitGone(15_000);
    if (await alive()) {
      try { process.kill(pid!, "SIGTERM"); } catch {}
      // SIGTERM runs the host's own stop, which ends Claude gently, and Claude ends what it started.
      // That stop takes up to 20 s (10 s for a turn to stop, then 10 s for Claude to exit once its input
      // closes, which it does not do while a background task runs), so a host not asked first gets 25 s.
      await waitGone(asked ? 10_000 : 25_000);
      // A host still there is killed with everything under it, because Claude, with its input closed,
      // waits on its background tasks for good, and a host started next would share its files.
      if (await alive()) for (const p of [pid!, ...descendantRows(await snapshotProcessTableAsync({ timeout: 10_000 }), pid!).map((r) => r.pid)]) try { process.kill(p, "SIGKILL"); } catch {}
      await waitGone(2_000);
      // A host killed outright never unloaded its own job.
      if (hostState?.launchdLabel) stopLaunchdJob(hostState.launchdLabel);
    }
    l?.client.close();
    this.live.delete(conversationId);
    return asked || !!pid;
  }

  private forget(conversationId: string): void {
    const b = this.bindings.get(conversationId);
    if (!b) return;
    this.bindings.delete(conversationId);
    this.save();
    // Once nothing will resume it, nothing reads its files either. A host told to stop takes a moment to go.
    const sweep = async () => {
      const state = readHostState(b.hostId, this.dir);
      if (state && await hostProcessAlive(state.pid, b.hostId, this.dir)) return false;
      cleanupDeadHost(b.hostId, this.dir, true);
      return true;
    };
    void sweep().then((done) => { if (!done) setTimeout(() => void sweep(), 5_000).unref?.(); });
  }

  /** Reattach every host a previous daemon left running. Hosts that died stay bound and resume on demand. */
  async reattachAll(): Promise<string[]> {
    const attached: string[] = [];
    // Every bound host's files, before this attaches any, which can wait a minute per host.
    await keepInSlices([...this.bindings.values()].map((b) => () => this.hostFiles(b.hostId)), "claude-sdk", this.deps.log);
    for (const [conv, b] of this.bindings) {
      const state = readHostState(b.hostId, this.dir);
      if (!state || !(await hostProcessAlive(state.pid, b.hostId, this.dir))) {
        // Died while no daemon listened: say so now (nothing else will), and close the cards it left.
        // What it reported last goes first, as a live attach replays it: a turn
        // that ended before the host died must read as ended.
        if (state?.activity) this.deps.activity(conv, b.sessionId, state.activity, b.spec.env.CODECAST_LAUNCH_TOKEN);
        if (state) this.deps.stopped(conv, b.sessionId, "host not running when the daemon started", state.pending.map((p) => p.cardId).filter((id): id is string => !!id));
        continue;
      }
      // Through ensure, so a delivery racing the reattach shares this attach instead of adopting a second client.
      const client = await this.ensure(conv).catch((err) => {
        this.deps.log(`[claude-sdk] reattach of ${conv.slice(0, 12)} failed: ${(err as Error).message}`);
        this.retryAttach(conv, 15_000);
        return null;
      });
      if (client) attached.push(conv);
    }
    return attached;
  }

  /**
   * Stop each host still running here whose conversation the server has
   * retired: killed, closed or completed. A kill or a Close reaches a machine
   * as a one-shot command, so a daemon that was down or frozen when it went out
   * never runs it, and the next boot re-attaches the host and keeps its agent
   * running (23 hosts on one Mac, 2026-12-08). Every bound host counts,
   * attached or not: one the boot could not attach (a loaded machine) is
   * retried later and would run on. `retired` is the daemon's own rule
   * (isConversationRetired); every restart clears the kill and close marks, so
   * a session started again is not retired, and an unknown answer is not
   * either. `stop` is the daemon's own kill teardown. Returns the conversations
   * it stopped.
   */
  async stopRetiredHosts(
    retired: (conversationId: string, sessionId: string) => Promise<boolean>,
    stop: (conversationId: string, sessionId: string) => Promise<unknown>,
  ): Promise<string[]> {
    const stopped: string[] = [];
    for (const [conversationId, b] of [...this.bindings]) {
      const host = readHostState(b.hostId, this.dir);
      if (!host || !(await hostProcessAlive(host.pid, b.hostId, this.dir))) continue;
      if (!(await retired(conversationId, b.sessionId).catch(() => false))) continue;
      this.deps.log(`[claude-sdk] ${conversationId.slice(0, 12)} is retired on the server; stopping the host the kill or close never reached`);
      await stop(conversationId, b.sessionId).catch((err) => this.deps.log(`[claude-sdk] stopping retired ${conversationId.slice(0, 12)} failed: ${err instanceof Error ? err.message : String(err)}`));
      stopped.push(conversationId);
    }
    return stopped;
  }

  /**
   * A live host that did not answer the reattach (a loaded machine) is asked again, with backoff, while its process lives.
   * One that ends meanwhile has its files from reattachAll's pass, but not its very last state, written as it ended.
   */
  private retryAttach(conversationId: string, delayMs: number): void {
    setTimeout(() => {
      void (async () => {
        const b = this.bindings.get(conversationId);
        if (!b || this.isRunning(conversationId)) return;
        const state = readHostState(b.hostId, this.dir);
        if (!state || !(await hostProcessAlive(state.pid, b.hostId, this.dir))) return;
        await this.ensure(conversationId).catch(() => this.retryAttach(conversationId, Math.min(delayMs * 2, 5 * 60_000)));
      })();
    }, delayMs).unref?.();
  }

  /** The daemon is exiting: drop connections, leave hosts running. */
  detachAll(): void {
    for (const l of this.live.values()) l.client.close();
    this.live.clear();
  }

  conversations(): string[] {
    return [...this.bindings.keys()];
  }
}
