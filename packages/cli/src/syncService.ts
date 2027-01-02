import { ConvexHttpClient, ConvexClient } from "convex/browser";
import { redactClaudeProfileDirs } from "./claudeConfigDirs.js";
import type { PermissionSource } from "./permissionHandler.js";
import type { PermissionRuleRequest } from "@codecast/shared/contracts/permissionRules";
// The rule engine is 25 KB the command tree never runs; the two calls that
// bound a rule request load it on first use.
const ruleBounds = () => import("@codecast/shared/contracts/permissionRules");
import { recoveringWebSocket } from "@codecast/shared/network";
import { readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lookupByHash, lookupByPath, storeUpload } from "./imageCache.js";
import { decodeImageBase64, detectImageMediaType, hashImageBytes } from "./imagePayload.js";
import { countingSemaphore } from "./semaphore.js";
import { redactSecrets, redactSecretsDeep } from "./redact.js";
import { vaultSettled, whenVaultSettled } from "./knownValueRedaction.js";
import { deviceId } from "./remote/device.js";
import { hashPath } from "./hash.js";
import { isManagedExcludedPath, POLICY_EXCLUDED_SESSION } from "./config/managedPolicy.js";
import { currentTranscriptDeadline } from "./workers/transcriptDeadline.js";
import { AuthExpiredError, PlanDocGoneError, WriteBudgetBackoff, isAuthError, isWriteBudgetRefusal, gateOnTokenRejection, withNormalizedOutgoingRemotes, type TokenRejectionHooks } from "./syncRefusals.js";
export { AuthExpiredError, isAuthError, type TokenRejectionHooks };
import type { OpenTaskReport, AgentStatus, LoopState, ReplyStreamPushResult, SessionBrowserReport, TriggerFiringSource, TriggerPrecheckResult } from "@codecast/shared/contracts";
import { argumentValidationProblem, withoutDeliveryId } from "@codecast/shared/contracts";
import { TRIGGER_DAEMON_ABILITIES } from "@codecast/shared/contracts/triggerAgent";
import type { PlanSaveRequest } from "./planMode/versions.js";
import type { DeliveryEchoLedger } from "./deliveryEchoLedger.js";
import { MAX_USER_FILE_SIZE, fileBasename, mediaTypeForFile } from "@codecast/shared/files";
import { filesForWire, type SyncFile } from "./userFiles.js";
import { callFrameAtPath, referenceCallFrames } from "./callFrameRefs.js";
import type { DriftMessage, FolderDriftTracker } from "./folderDrift.js";
import { wellFormedJsonBody } from "./wellFormedJson.js";
export { wellFormedJsonBody };
export { filesForWire, type SyncFile } from "./userFiles.js";

const fetchWithIngestDeadline = ((input, init) => {
  const deadline = currentTranscriptDeadline();
  deadline?.check();
  const signals = [AbortSignal.timeout(60_000)];
  if (init?.signal) signals.push(init.signal);
  if (deadline) signals.push(deadline.signal);
  const body = typeof init?.body === "string" ? wellFormedJsonBody(init.body) : init?.body;
  return fetch(input, { ...init, body, signal: AbortSignal.any(signals) });
}) as typeof fetch;

const MAX_CONTENT_SIZE = 100_000;
const MAX_TOOL_RESULT_SIZE = 50_000;
// Max serialized bytes of one addMessages batch (~0.9MB, well under the 5MB
// that triggered isolate OOM/timeouts in the 2026-05-13 stuck-sync incident).
const MAX_BATCH_BYTES = 900_000;
import { MAX_IMAGE_SIZE, fitUnderImageCap } from "./imageDownscale.js";
import { fetchHostSessions } from "./cloud/hostSessions.js";
export { MAX_IMAGE_SIZE };

// Markdown image/link whose target is an absolute (or ~/) local path with a
// raster extension — the "dead screenshot link" shape rescueLocalImageLinks
// rewrites. Groups: (1) opener through "(", (2) the path, (3) ")".
const LOCAL_IMAGE_LINK_RE = /(!?\[[^\]\n]*\]\()((?:\/|~\/)[^)\s]+?\.(?:png|jpe?g|gif|webp|avif|bmp))(\))/gi;
const MAX_LINK_RESCUES_PER_MESSAGE = 8;
// Browser-renderable raster types (tiff sniffs but doesn't render; svg is a
// script vector when served for direct navigation).
const RESCUABLE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);
const MAX_INLINE_IMAGE_SIZE = 500_000;
const MAX_IMAGES_PER_MESSAGE = 10;
const MAX_FILES_PER_MESSAGE = 10;

// Upload images concurrently rather than one-at-a-time. Uploads go to file storage
// (not the conversation hot-doc), so they don't contend on OCC; serializing them
// made an image-heavy sync chunk slower than the live file grew, so the session
// never caught up. Bounded so a burst can't stampede the backend.
const IMAGE_UPLOAD_CONCURRENCY = 6;
// Distinct contents uploadBytes remembers (a storage id string each).
const UPLOADS_BY_CONTENT_MAX = 2_000;

const MIN_REQUEST_INTERVAL_MS = 100;

// A batch is byte-bounded at MAX_BATCH_BYTES (~0.9MB), so a healthy backend
// commits one in low single-digit seconds — the only reason a ~0.9MB mutation
// sits past ~25-30s is a SATURATED backend, where waiting the rest of the way to
// 60s won't help it commit; it just holds the per-conversation write-chain
// (withConversationLock) hostage for a full minute, freezing that conversation's
// web view. Fail over at 28s so a saturated mutation releases the chain ~2x
// faster and the op re-queues for the recovery-drain path. This is comfortably
// above the healthy commit time, so it never times out a legitimately-large
// batch that would have landed — those are already split by MAX_BATCH_BYTES.
// Image uploads keep their own (separate) UPLOAD_IMAGE_TIMEOUT_MS budget.
const ADD_MESSAGES_BATCH_TIMEOUT_MS = 28_000;
const ADD_MESSAGES_BATCH_SIZE = 25;
// uploadImage runs *before* the timed addMessages batch, so an un-timed upload
// hang (slow network / contended backend) wedges the whole chunk: the file-watcher
// can't advance its position past the image message and every later turn stops
// syncing. Time-box each network leg so a stuck upload degrades to null (the caller
// then inlines small images or drops oversized ones) instead of freezing the session.
const UPLOAD_IMAGE_TIMEOUT_MS = 30_000;
// A file an agent names (a SendUserFile, a screenshot, a linked image) is read
// inside its transcript's sync pass, and the pass holds that transcript's lock
// until the read returns. macOS can hold the read for as long as a privacy
// prompt waits on the person (a launchd daemon reading ~/Desktop), and nothing
// else bounds it: on 2026-11-05 one SendUserFile from ~/Desktop held a
// transcript's lock for 2h56m, and every later pass spent its 60s waiting for
// it. Each local call gets this long, and a path whose call never returned is
// not asked again until it does, so a stuck path holds one I/O thread at most.
const LOCAL_FILE_IO_TIMEOUT_MS = 10_000;

/** A local file call that did not return in time, or a path whose earlier call still has not. */
export class LocalFileUnreadable extends Error {
  constructor(path: string, why: string) {
    super(`${path}: ${why}`);
    this.name = "LocalFileUnreadable";
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + `\n... [truncated ${str.length - maxLen} chars]`;
}

/**
 * Split prepared messages into mutation-sized batches, bounded by BOTH message
 * count and serialized byte size. The byte bound is what stops a handful of
 * image-heavy messages (large inline base64) from forming a multi-MB mutation
 * that can't commit within the timeout/isolate budget. A single message that
 * alone exceeds the byte cap is emitted in its own batch — one message can't be
 * split, and one ~MAX_INLINE_IMAGE_SIZE message commits fine on its own.
 */
export function chunkMessagesBySize<T>(
  messages: T[],
  maxCount: number = ADD_MESSAGES_BATCH_SIZE,
  maxBytes: number = MAX_BATCH_BYTES,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const msg of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(msg));
    if (current.length > 0 && (current.length >= maxCount || currentBytes + bytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(msg);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export type AgentType = "claude_code" | "codex" | "cursor" | "gemini" | "opencode" | "pi" | "grok" | "muse" | "antigravity";

export interface SyncConfig {
  convexUrl: string;
  authToken?: string;
  userId?: string;
}

export interface PendingMessageForDelivery {
  _id: string;
  conversation_id: string;
  from_user_id: string;
  content: string;
  image_storage_id?: string;
  image_storage_ids?: string[];
  client_id?: string;
  status: string;
  created_at: number;
  delivered_at?: number;
  retry_count: number;
}

export type ExecutionControlMutationName =
  | "registerExecutionDaemonBoot"
  | "beginLegacyQuiescence"
  | "initializeFencedExecution"
  | "activateAfterLegacyQuiescence"
  | "requestExecutionSuccessor"
  | "claimExecutionStart"
  | "publishReadyBinding"
  | "publishStartFailedBeforeEffect"
  | "publishStartAmbiguous"
  | "disposePreReadyBinding"
  | "claimNextDelivery"
  | "rejectHeadDelivery"
  | "startDelivery"
  | "releaseClaimBeforeEffect"
  | "completeDelivery"
  | "failDeliveryBeforeEffect"
  | "markDeliveryAmbiguous"
  | "resolveAmbiguousDelivery"
  | "abandonAmbiguousAndResend"
  | "publishRuntimeDisposition"
  | "activateExecutionSuccessor";

export type ExecutionControlQueryName = "getExecutionAuthority" | "listExecutionWork";

/**
 * A conversation's own lifecycle + inbox visibility, as far as the daemon can
 * see it. `source` is load-bearing, not decoration — the two sources are NOT
 * interchangeable, and a caller that treats them as such gets a wrong answer:
 *
 *  - "lifecycle": the real query, resolved by CONVERSATION ID (an exact
 *    ctx.db.get), carrying every field. `hideStateKnown` is true.
 *  - "status-fallback": devices:resolveConversationBySession, which resolves by
 *    SESSION ID with `.first()` — the OLDEST twin (this repo's ct-36973
 *    foot-gun). It carries `status` only, so `hideStateKnown` is false, and with
 *    twins the status may belong to the wrong row in either direction.
 *
 * An absent hide field means "not known", never "not set" — read `hideStateKnown`
 * before believing any of them.
 */
export interface ConversationLifecycle {
  status?: string | null;
  inboxKilledAt?: number | null;
  inboxStashedAt?: number | null;
  inboxDismissedAt?: number | null;
  /** A Close's marker: the session is closed while it equals inboxDismissedAt (shared isClosedSession). */
  inboxClosedAt?: number | null;
  inboxPinnedAt?: number | null;
  /** The person closed it and no message waits for it: the daemon does not
   *  bring it back on its own (the server computes it; lifecycle source only). */
  closed?: boolean;
  /** Undelivered messages are queued for this conversation. Only the lifecycle
   *  source carries it; the status fallback leaves it undefined. */
  hasPendingMessages?: boolean;
  /** Declared agent on the conversation row. Missing on the status fallback. */
  agentType?: string | null;
  /** Its /loop state; undefined on the status fallback or from an older server. */
  loopState?: LoopState | null;
  limitedSession?: { session?: string; device?: string } | null;
  /** True only when the hide fields were actually fetched (source === "lifecycle"). */
  hideStateKnown: boolean;
  source: "lifecycle" | "status-fallback";
}

// An undeployed Convex function is a PERMANENT condition; a DNS blip, a 502 or a
// sleep-killed socket is not. Latching the query off on the latter silently
// degrades the resurrection gate and makes the reap hide-gate misclassify for the
// rest of the daemon's life, so we match the missing-function shape narrowly and
// treat everything else as transient.
export function isMissingFunctionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /could not find (public )?function|function not found|no such function/i.test(msg);
}

// 0 = believed available. Set to the failure time when the function is missing;
// a re-probe past LIFECYCLE_REPROBE_MS heals a latch that was wrong (or that a
// deploy has since fixed) without waiting for a daemon restart.
let lifecycleQueryMissingSince = 0;
const LIFECYCLE_REPROBE_MS = 6 * 60 * 60 * 1000;

export function shouldProbeLifecycleQuery(
  missingSince: number,
  now: number,
  reprobeMs: number = LIFECYCLE_REPROBE_MS,
): boolean {
  if (missingSince === 0) return true;
  return now - missingSince >= reprobeMs;
}

/** Test seam: forget the latch so each case starts from a known state. */
export function resetLifecycleQueryLatch(): void {
  lifecycleQueryMissingSince = 0;
}

export interface GitInfo {
  commitHash?: string;
  branch?: string;
  remoteUrl?: string;
  status?: string;
  diff?: string;
  diffStaged?: string;
  root?: string;
  repoRoot?: string;
  worktreeName?: string;
  worktreeBranch?: string;
  worktreePath?: string;
}

export interface CreateConversationParams {
  userId: string;
  teamId?: string;
  sessionId: string;
  agentType: AgentType;
  projectPath?: string;
  slug?: string;
  title?: string;
  /** The title is the agent's own name for the session: codecast's auto-titler keeps it. */
  titleIsCustom?: boolean;
  startedAt?: number;
  parentMessageUuid?: string;
  parentConversationId?: string;
  gitCommitHash?: string;
  gitInfo?: GitInfo;
  cliFlags?: string;
  subagentDescription?: string;
  // Transcript path says subagents/ — assert it even when the parent
  // conversation isn't resolvable yet, so the server never treats the row as
  // a human-started session (teammate start notifications).
  isSubagent?: boolean;
  // The transcript runs inside its parent's process (a subagents/ transcript,
  // a codex child running in its lead). Left out, the server stamps it from
  // the session id (conversations.createConversation).
  runsInParent?: boolean;
  // The trigger this transcript is a spawned run of (taskScheduler.triggerRunTaskId).
  agentTaskId?: string;
  codexProfile?: string; codexProfileModel?: string; // a Codex run's, as its thread started under them (the trigger may be edited since)
  // Agent-team stamps from a teammate's JSONL (see parser.extractTeamInfo).
  agentTeamName?: string;
  agentName?: string;
  /**
   * A fork of another conversation whose shared history this transcript
   * carries itself (a cloud agent's branch): the conversation it forks, the
   * message it forks at, how many of its messages are that shared history,
   * and the fork point's time.
   */
  fork?: { from: string; atUuid: string; copied: number; cutoff?: number };
}

const ECHO_IDS_RECHECK_MS = 10 * 60_000;

function withoutDeliveryIds<T extends { delivery_ids?: unknown }>(message: T): Omit<T, "delivery_ids"> {
  const { delivery_ids: _ids, ...rest } = message;
  return rest;
}

/** The arguments in which a call carries plain text for people: an error, a command's output, a run's summary. */
const TEXT_ARGS = ["error", "message", "notice", "output", "reason", "summary", "title"];

/** `args` with every plain text field through redactSecrets; the rest, and `args` itself, stay as they are. */
export function withCleanText(args: Record<string, unknown>): Record<string, unknown> {
  const text = TEXT_ARGS.filter((k) => typeof args[k] === "string").map((k) => [k, redactSecrets(args[k] as string)]);
  return text.length ? { ...args, ...Object.fromEntries(text) } : args;
}

/** What a card may keep as rules. A rule with a secret in it is never kept: its patterns go out redacted, opaque and
 *  with nothing for "always", and Claude's suggestions stay off the card. */
export function keepableTerms(rule: PermissionRuleRequest | undefined, suggestions: unknown[] | undefined): { rule?: PermissionRuleRequest; suggestions?: unknown[] } {
  const shown = redactSecretsDeep(rule);
  if (!isDeepStrictEqual(shown, rule)) return { rule: { ...shown!, always: [], opaque: true } };
  return { rule, ...(isDeepStrictEqual(redactSecretsDeep(suggestions), suggestions) && { suggestions }) };
}

export class SyncService {
  /** Stores the snapshot; the answer names the sessions a person put at background priority on this machine, and (work_queue on) each local session's rank. */
  async reportMachineResources(snapshot: import("@codecast/shared/contracts").MachineResourceSnapshot): Promise<{ accepted?: boolean; background_sessions?: string[]; unattended_sessions?: string[]; ranks?: Record<string, number>; idle_park_requested_at?: number; push_checks?: boolean } | undefined> {
    try {
      return await this.mutate("machineResources:report" as any, { api_token: this.apiToken, snapshot }) as any;
    } catch (err) {
      // Waiting asks are enrichment too, refused by a backend from before them: send the report without them.
      if (snapshot.waitingJobs && /waitingJobs/.test(String(err))) {
        const { waitingJobs: _jobs, ...bare } = snapshot;
        return this.reportMachineResources(bare);
      }
      // The governor level is enrichment: a backend deployed before it knew
      // the field rejects the whole report (closed validator), so send it bare.
      if (snapshot.sample.governor === undefined || !/governor/.test(String(err))) throw err;
      const { governor: _governor, ...sample } = snapshot.sample;
      return this.reportMachineResources({ ...snapshot, sample });
    }
  }

  private client: ConvexHttpClient;
  // Lazy: ConvexClient opens its websocket at construction and reconnects
  // forever. The daemon opens it twice in spirit — once at the start of boot
  // so `cast status` can track the socket during the tmux warm restart, and
  // once for the live query subscriptions — both go through this getter.
  // Creating it in the constructor leaked an immortal ws://…:0 reconnect
  // loop from every SyncService a TEST constructs.
  private subscriptionClient?: ConvexClient;
  private convexUrl: string;
  private userId?: string;
  private apiToken?: string;
  private lastRequestTime = 0;
  private throttleQueue: Promise<void> = Promise.resolve();
  // Bulk sync pauses after the deployment refuses a write for its write budget (syncRefusals.ts).
  private writeBudget = new WriteBudgetBackoff();
  // Per-network-leg deadline for image uploads. A field (not the bare constant)
  // only so tests can shorten it; production always uses UPLOAD_IMAGE_TIMEOUT_MS.
  private imageUploadTimeoutMs = UPLOAD_IMAGE_TIMEOUT_MS;
  // Same, for each local file call (LOCAL_FILE_IO_TIMEOUT_MS).
  private localFileIoTimeoutMs = LOCAL_FILE_IO_TIMEOUT_MS;
  private stuckLocalPaths = new Set<string>();
  // App-server progress is re-materialized after every item, so the same local
  // path can be seen repeatedly during one turn. Reuse its storage object while
  // the file's size/mtime are unchanged. Shared by images and sent files: the
  // key is the path and the answer is the same storage object either way.
  private localUploads = new Map<string, {
    size: number;
    mtimeMs: number;
    mediaType: string;
    storageId: string;
  }>();
  // Storage objects by content (uploadBytes), oldest first.
  private uploadsByContent = new Map<string, Promise<string | null>>();
  // Serializes addMessages per conversation. The server's addMessages reads+patches
  // the conversation document on every batch, so two addMessages for the SAME
  // conversation running at once collide on that one doc — Convex OCC-retries the
  // loser, and under sustained concurrency (live file-watch sync + the watchdog +
  // reconciliation + the retry queue all targeting one active conversation) a write
  // can retry-starve past the 60s client timeout, re-queue, and snowball into a
  // permanent "sync stalled". Different conversations write different docs and stay
  // fully parallel; only same-conversation writes are chained.
  private conversationWriteChains = new Map<string, Promise<unknown>>();
  // The daemon's delivery echo ledger (deliveryEchoLedger.ts). Installed by the
  // daemon only: with it, every user turn this service uploads carries the ids
  // of the deliveries it echoes, and the batch tells the server so.
  private deliveryEchoes: Pick<DeliveryEchoLedger, "stamp"> | null = null;
  // Set when the server refused the fields: it is older than this CLI and still
  // pairs echoes itself, so the ids are left off rather than the batch. Asked
  // again after a while, since the deployment catches up without a restart.
  private echoIdsRefusedAt: number | null = null;

  setDeliveryEchoes(ledger: Pick<DeliveryEchoLedger, "stamp"> | null): void {
    this.deliveryEchoes = ledger;
  }

  constructor(config: SyncConfig) {
    this.client = withNormalizedOutgoingRemotes(gateOnTokenRejection((transport) => new ConvexHttpClient(config.convexUrl, { fetch: transport }), fetchWithIngestDeadline, () => this.tokenRejection));
    this.convexUrl = config.convexUrl;
    this.userId = config.userId;
    this.apiToken = config.authToken;
  }

  private tokenRejection: TokenRejectionHooks | null = null;

  setTokenRejectionHooks(hooks: TokenRejectionHooks | null): void {
    this.tokenRejection = hooks;
  }

  // Every daemon mutation must bypass ConvexHttpClient's built-in mutation
  // queue (mutations are FIFO-serialized per client instance by default).
  // Ordering is already ours: same-conversation writes chain through
  // withConversationLock and each flow awaits its own calls, so the client's
  // global queue adds nothing — and it caps the whole daemon at one mutation
  // in flight. Under a backlog burst (post-sleep, backend brownout) queue
  // wait exceeds ADD_MESSAGES_BATCH_TIMEOUT_MS, so callers time out while
  // their abandoned entries still run, retries re-enqueue duplicates, and
  // sync clogs against a perfectly healthy backend.
  // Its plain text fields are cleaned here (withCleanText), so no caller has to.
  // `backoff: false` keeps a caller's refusal out of the shared backoff, so a
  // write nothing waits on (a live reply) can never pause message sync.
  private mutate(name: string, args: Record<string, unknown>, { backoff = true } = {}): Promise<any> {
    return this.client.mutation(name as any, withCleanText(args), { skipQueue: true }).catch((err: unknown) => {
      if (backoff && isWriteBudgetRefusal(err)) this.writeBudget.refused();
      throw err;
    });
  }

  private async throttle(): Promise<void> {
    const ticket = this.throttleQueue.then(async () => {
      const paused = this.writeBudget.waitMs();
      if (paused > 0) await new Promise(resolve => setTimeout(resolve, paused));
      const now = Date.now();
      const elapsed = now - this.lastRequestTime;
      if (elapsed < MIN_REQUEST_INTERVAL_MS) {
        await new Promise(resolve => setTimeout(resolve, MIN_REQUEST_INTERVAL_MS - elapsed));
      }
      this.lastRequestTime = Date.now();
    });
    this.throttleQueue = ticket;
    await ticket;
  }

  getClient(): ConvexHttpClient {
    return this.client;
  }

  /** Storage URL for an uploaded image, authed via api_token (the daemon's
   * client has no cookie session — unauthenticated callers get null). */
  async getImageUrl(storageId: string, _conversationId?: string): Promise<string | null> {
    return await this.client.query("images:getImageUrl" as any, {
      storageId,
      api_token: this.apiToken,
    });
  }

  async requestFolderExport(
    conversationId: string,
    deviceId: string,
    folder: string,
    opts: { tailnet?: { ip: string; name: string }; token_hash?: string; relay_only?: boolean; only_device_id?: string } = {},
  ): Promise<{ command_ids: string[]; labels: Record<string, string> }> {
    return await this.mutate("folderSync:requestFolderExport", {
      api_token: this.apiToken,
      device_id: deviceId,
      conversation_id: conversationId,
      path: folder,
      ...opts,
    });
  }

  /** A live reply's text so far (replyStream.ts). It can never delay message
   *  sync: it is not throttled, it sends nothing while the deployment's write
   *  budget has paused bulk sync, and a refusal of its own does not feed that
   *  pause. Null for both budget cases, which the tracker reads as "nobody is
   *  watching"; any other failure rejects, so the tracker can say why. */
  async pushReplyStream(args: { conversation_id: string; message_id: string; seq: number; started_at: number; text: string }): Promise<ReplyStreamPushResult | null> {
    if (this.writeBudget.waitMs() > 0) return null;
    try {
      return await this.mutate("replyStreams:push", { api_token: this.apiToken, ...args }, { backoff: false });
    } catch (err) {
      if (isWriteBudgetRefusal(err)) return null;
      throw err;
    }
  }

  /** The icon the daemon guessed for a repo: a small PNG, keyed by the normalized remote, which is all of it that is sent (repoIcon/guess.ts). The server stores it as an object, so this is an action; it never joins the mutation queue or the write backoff. */
  async reportRepoIcon(args: { repo_key: string; hash: string; png: string }): Promise<{ stored: boolean }> {
    return await this.client.action("projects:reportRepoIcon" as any, { api_token: this.apiToken, ...args });
  }

  /** A session's calls concentrated in another repo (folderDrift.ts); the server nudges its agent when that repo is another workspace's. */
  async reportFolderDrift(args: { session_id: string; dir: string; git_root?: string; git_remote_url?: string }): Promise<{ nudged: boolean; reason?: string }> {
    return await this.mutate("folderMove:reportFolderDrift", { api_token: this.apiToken, ...args });
  }

  // Per conversation since this daemon started: which repos its tool calls went to.
  private folderDrift: FolderDriftTracker | undefined;

  /**
   * A main session's synced calls concentrated in a repo other than its own
   * (ct-103570): report it, and the server nudges the agent when that repo
   * belongs to another workspace. Sent once per session and repo, whatever
   * the outcome. Never waits on the server. Its modules load on first use:
   * only the daemon calls it, and the CLI's boot graph stays without them.
   */
  noteFolderDrift(sessionId: string, conversationId: string, ownDir: string | undefined, messages: DriftMessage[], log: (line: string) => void): void {
    if (!ownDir) return;
    void (async () => {
      try {
        const { FolderDriftTracker } = await import("./folderDrift.js");
        this.folderDrift ??= new FolderDriftTracker(os.homedir());
        const repo = this.folderDrift.observe(conversationId, ownDir, messages);
        if (!repo) return;
        const { getGitLocation } = await import("./gitLocation.js");
        const location = await getGitLocation(repo);
        const res = await this.reportFolderDrift({ session_id: sessionId, dir: repo, git_root: location?.root ?? repo, git_remote_url: location?.remoteUrl });
        log(`[folder-drift] ${sessionId.slice(0, 8)} works in ${repo}: ${res.nudged ? "nudged" : res.reason ?? "not nudged"}`);
      } catch (err) {
        log(`[folder-drift] report for ${sessionId.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }

  async recordPeerLink(link: { from_device_id: string; to_device_id: string; mode: "direct" | "relay"; ok: boolean; reason?: string; bytes?: number }): Promise<void> {
    await this.mutate("peerLinks:recordPeerLink", { api_token: this.apiToken, ...link });
  }

  async reportPeerTransfer(
    conversationId: string,
    deviceId: string,
    startedAt: number,
    report: { phase: "asking" | "receiving" | "unpacking" | "done" | "failed"; from?: string; mode?: "direct" | "relay"; bytes?: number; total?: number; reason?: string },
  ): Promise<{ cancel: boolean }> {
    return await this.mutate("peerTransfers:reportPeerTransfer", {
      api_token: this.apiToken,
      device_id: deviceId,
      conversation_id: conversationId,
      started_at: startedAt,
      ...report,
    });
  }

  async folderExportOutcomes(commandIds: string[]): Promise<Array<{ command_id: string; executed_at: number | null; result: string | null; error: string | null; label: string | null; device_id?: string | null }>> {
    return await this.client.query("folderSync:folderExportOutcomes" as any, { api_token: this.apiToken, command_ids: commandIds });
  }

  async discardFolderBundle(commandId: string): Promise<void> {
    await this.mutate("folderSync:discardFolderBundle", { api_token: this.apiToken, command_id: commandId });
  }

  async requestSessionExport(
    conversationId: string,
    deviceId: string,
    opts: { tailnet?: { ip: string; name: string }; token_hash?: string; relay_only?: boolean; only_device_id?: string } = {},
  ): Promise<{ command_ids: string[]; labels: Record<string, string> }> {
    return await this.mutate("sessionTransfer:requestSessionExport", { api_token: this.apiToken, device_id: deviceId, conversation_id: conversationId, ...opts });
  }

  async sessionExportOutcomes(commandIds: string[]): Promise<Array<{ command_id: string; executed_at: number | null; result: string | null; error: string | null; label: string | null; device_id?: string | null }>> {
    return await this.client.query("sessionTransfer:sessionExportOutcomes" as any, { api_token: this.apiToken, command_ids: commandIds });
  }

  async discardSessionBundle(commandId: string): Promise<void> {
    await this.mutate("sessionTransfer:discardSessionBundle", { api_token: this.apiToken, command_id: commandId });
  }

  /**
   * Publish one checkout's git metadata into the repository cache
   * (repos.ingestLocal). The server decides who may read it from the
   * directory team mapping; `published: false` with a reason is an ordinary
   * answer (a private path), not an error. Undefined means the call failed.
   */
  async ingestLocalRepo(payload: {
    root: string;
    repository: string;
    remote_url?: string;
    device_label?: string;
    default_branch?: string;
    head_sha?: string;
    rows: Array<{ kind: string; ref: string; path: string; sha?: string; content: string; size?: number; truncated?: boolean }>;
    commits?: Array<{ sha: string; message: string; author_name: string; author_email: string; timestamp: number; files_changed: number; insertions: number; deletions: number; branch?: string; files?: Array<{ filename: string; additions: number; deletions: number }> }>;
  }): Promise<{ published: boolean; reason?: string; rows?: number; commits_created?: number } | undefined> {
    try {
      return await this.mutate("repos:ingestLocal", { api_token: this.apiToken, ...payload });
    } catch (error) {
      if (isAuthError(error)) throw new AuthExpiredError();
      return undefined;
    }
  }

  /**
   * Report a session checkout's live git state (conversations.updateGitState):
   * HEAD, branch, distance from upstream, dirtiness. The server writes only
   * what moved. Undefined means the call failed.
   */
  async updateGitState(args: {
    conversation_id: string;
    git_commit_hash?: string;
    git_branch?: string;
    git_remote_url?: string;
    git_ahead?: number;
    git_behind?: number;
    git_dirty?: boolean;
    /** Fields to unset (a cloud agent's session: what its provider does not name). */
    clear?: Array<"git_commit_hash" | "git_branch" | "git_ahead" | "git_behind" | "git_dirty">;
  }): Promise<{ updated: boolean } | undefined> {
    try {
      return await this.mutate("conversations:updateGitState", { api_token: this.apiToken, ...args });
    } catch (error) {
      if (isAuthError(error)) throw new AuthExpiredError();
      return undefined;
    }
  }

  /**
   * Report local git activity read off a checkout's reflog
   * (gitActivity.recordLocal): commits, checkouts, merges, pulls, resets,
   * pushes. The server decides the team from the checkout path; `private`
   * means the path shares nothing and the daemon should stop reporting it.
   */
  async recordGitActivity(payload: {
    root: string;
    repository: string;
    remote_url?: string;
    branch?: string;
    events: Array<Record<string, unknown>>;
  }): Promise<{ published: boolean; reason?: string; recorded?: number } | undefined> {
    try {
      return await this.mutate("gitActivity:recordLocal", { api_token: this.apiToken, ...payload });
    } catch (error) {
      if (isAuthError(error)) throw new AuthExpiredError();
      return undefined;
    }
  }

  /**
   * Answer one on-demand repository read (repos.answerLocalRead): the cache
   * row, a commit's diff, or the reason it could not be answered. Undefined
   * means the call itself failed and the request stays open for a retry.
   */
  async answerLocalRead(args: {
    request_id: string;
    row?: { kind: string; ref: string; path: string; sha?: string; content: string; size?: number; truncated?: boolean };
    commit?: { files: Array<{ filename: string; status: string; additions: number; deletions: number; changes: number; patch?: string }>; additions: number; deletions: number };
    error?: string;
  }): Promise<{ ok: boolean; reason?: string } | undefined> {
    try {
      return await this.mutate("repos:answerLocalRead", { api_token: this.apiToken, ...args });
    } catch (error) {
      if (isAuthError(error)) throw new AuthExpiredError();
      return undefined;
    }
  }

  getSubscriptionClient(): ConvexClient {
    if (!this.subscriptionClient) {
      this.subscriptionClient = new ConvexClient(this.convexUrl, { webSocketConstructor: recoveringWebSocket({ completeMissingClose: true }) });
    }
    return this.subscriptionClient;
  }

  setUserId(userId: string): void {
    this.userId = userId;
  }

  setApiToken(token: string): void {
    this.apiToken = token;
  }

  private executionApiToken(): string {
    if (!this.apiToken) {
      throw new AuthExpiredError("Fenced execution requires the daemon API token");
    }
    return this.apiToken;
  }

  // Maps auth failures to AuthExpiredError; every other error passes through.
  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (isAuthError(error)) throw new AuthExpiredError();
      throw error;
    }
  }

  /**
   * Narrow transport used by ConvexExecutionControlPlane. It always supplies
   * the daemon bearer explicitly; there is no browser/session auth fallback and
   * no call can enter ConvexHttpClient's ambient mutation queue.
   */
  async executionControlMutation(
    name: ExecutionControlMutationName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return this.guarded(() =>
      this.mutate(`executionBindings:${name}`, {
        ...args,
        api_token: this.executionApiToken(),
      })
    );
  }

  async executionControlQuery(
    name: ExecutionControlQueryName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return this.guarded(() =>
      this.client.query(`executionBindings:${name}` as any, {
        ...args,
        api_token: this.executionApiToken(),
      })
    );
  }

  subscribeExecutionControlQuery(
    name: ExecutionControlQueryName,
    args: Record<string, unknown>,
    onUpdate: (value: unknown) => void,
  ): () => void {
    return this.getSubscriptionClient().onUpdate(
      `executionBindings:${name}` as any,
      { ...args, api_token: this.executionApiToken() },
      onUpdate,
    );
  }

  // Enqueue a user-authored message onto a conversation's delivery rail (the
  // same pending_messages path the web composer uses). The daemon calls this
  // after switch_account recycles a blocked session: the pending message is
  // what triggers the auto-resume that adopts the freshly swapped credential.
  // `human`: a person wrote it (a cloud agent's launch prompt), so it counts
  // like the composer's messages.
  // Resolves to the queued row's id, or null when the server declined it (a
  // crash revive under recovery mode "off").
  async enqueueUserMessage(conversationId: string, content: string, clientId?: string, opts: { human?: boolean } = {}): Promise<string | null> {
    await this.throttle();
    const queued = await this.mutate("pendingMessages:sendMessageToSession" as any, {
      conversation_id: conversationId,
      content,
      client_id: clientId,
      ...(opts.human ? { human: true } : {}),
      api_token: this.apiToken,
    });
    return queued === null || queued === undefined ? null : String(queued);
  }

  /** Hand a parked session's armed wakeup to the server's scheduler. A probe only asks whether it would be taken. */
  transferLoop(ticket: import("./loopTransfer.js").LoopTicket, probe: boolean): Promise<"ready" | "scheduled" | "stale"> {
    return this.mutate("loopTransfer:transferLoop", { ...ticket, probe, api_token: this.apiToken });
  }

  // After this (primary) daemon pushes a CHANGED credential to the remote
  // Macs, nudge their auth-blocked sessions with "continue" — CC re-reads the
  // credential store on its next turn, so the nudge is the whole recovery.
  // Selection (auth-kind, remote owners, recent window) lives server-side.
  async reviveRemoteAuthBlocked(): Promise<number> {
    await this.throttle();
    const res = await this.mutate("accountSwitch:reviveAuthBlockedOnRemotes" as any, {
      api_token: this.apiToken,
    });
    return res?.continued ?? 0;
  }

  // Report the browser sign-in flow's outcome (start_login command). Confirmed
  // also makes the server kick off the auth-blocked revive; the returned count
  // is how many sessions it queued.
  // `profile`: a sign-in that repaired one saved profile's own store (no keychain
  // change, nothing to revive on the keychain), or the account an add saved.
  // `started_at`: the attempt this ends; the server drops a superseded one's.
  async completeLoginFlow(outcome: {
    status: "confirmed" | "rejected"; started_at?: number; email?: string; reason?: string; profile?: string; already?: boolean;
  }): Promise<number> {
    await this.throttle();
    const res = await this.mutate("accountSwitch:completeLoginFlow" as any, {
      api_token: this.apiToken,
      device_id: deviceId(),
      ...Object.fromEntries(Object.entries(outcome).filter(([, value]) => value)),
    });
    return res?.revived ?? 0;
  }

  // An MCP server sign-in on this machine (mcp_login command): the
  // authorization URL its CLI printed, then the outcome (convex/mcpLogin.ts).
  async reportMcpLoginUrl(startedAt: number, url: string): Promise<void> {
    await this.throttle();
    await this.mutate("mcpLogin:reportUrl" as any, { api_token: this.apiToken, device_id: deviceId(), started_at: startedAt, url });
  }

  async reportMcpLoginNotice(startedAt: number, notice: string): Promise<void> {
    await this.throttle();
    await this.mutate("mcpLogin:reportNotice" as any, { api_token: this.apiToken, device_id: deviceId(), started_at: startedAt, notice });
  }

  async completeMcpLogin(startedAt: number, status: "confirmed" | "rejected", reason?: string): Promise<void> {
    await this.throttle();
    await this.mutate("mcpLogin:complete" as any, {
      api_token: this.apiToken,
      device_id: deviceId(),
      started_at: startedAt,
      status,
      ...(reason ? { reason } : {}),
    });
  }

  // The login flow's sign-in URL (the code-paste one), so a person on another
  // device can open it and paste the code back (submitLoginCode).
  // `code`: what that page asks for, when the sign-in prints one (Codex).
  async reportLoginFlowUrl(url: string, startedAt?: number, code?: string): Promise<void> {
    await this.throttle();
    await this.mutate("accountSwitch:reportLoginFlowUrl" as any, { api_token: this.apiToken, device_id: deviceId(), url, ...(startedAt ? { started_at: startedAt } : {}), ...(code ? { code } : {}) });
  }

  // Report a setup-token mint's state (switch_account {mint}): pending with
  // the sign-in URL once the browser page is known, then confirmed/rejected.
  // The token itself never leaves the machine.
  async reportMintFlow(
    status: "pending" | "confirmed" | "rejected",
    profile: string,
    email?: string,
    reason?: string,
    url?: string,
    startedAt?: number,
  ): Promise<void> {
    await this.throttle();
    await this.mutate("accountSwitch:reportMintFlow" as any, {
      api_token: this.apiToken,
      device_id: deviceId(),
      status,
      profile,
      ...(email ? { email } : {}),
      ...(reason ? { reason } : {}),
      ...(url ? { url } : {}),
      ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    });
  }

  /** A failure throws. To a retry, no answer read as "none of them" would write an old copy over the line the server has. */
  private async existingMessageUuids(conversationId: string, messageUuids: string[]): Promise<Set<string>> {
    if (messageUuids.length === 0) return new Set();
    await this.throttle();
    return this.guarded(async () => {
      const existing = await withTimeout(
        this.client.query("messages:existingMessageUuids" as any, { conversation_id: conversationId, message_uuids: messageUuids, api_token: this.apiToken }),
        ADD_MESSAGES_BATCH_TIMEOUT_MS,
        "existingMessageUuids"
      );
      return new Set(Array.isArray(existing) ? existing : []);
    });
  }

  /** One stat or read of a file an agent named, bounded (LOCAL_FILE_IO_TIMEOUT_MS). */
  private async localFileIo<T>(path: string, io: (path: string) => Promise<T>): Promise<T> {
    if (this.stuckLocalPaths.has(path)) throw new LocalFileUnreadable(path, "an earlier read has not returned");
    let settled = false;
    const call = io(path).finally(() => {
      settled = true;
      this.stuckLocalPaths.delete(path);
    });
    try {
      return await withTimeout(call, this.localFileIoTimeoutMs, path);
    } catch (err) {
      if (settled) throw err;
      this.stuckLocalPaths.add(path);
      throw new LocalFileUnreadable(path, `no answer in ${this.localFileIoTimeoutMs}ms`);
    }
  }

  /**
   * Upload sent files to storage, in place, before the messages enter the send
   * path or the retry queue — the same treatment images get, for the same
   * reason: the queue must not carry payloads, and a retry must not re-upload.
   *
   * A file that cannot be delivered keeps its row and gains an `error`, because
   * the agent already told the human it sent something. A card that says "this
   * file was 40 MB, too large to attach" is the honest outcome; a card that
   * silently disappears is the bug this whole path exists to fix.
   */
  async offloadFiles(messages: Array<{ files?: SyncFile[] }>): Promise<void> {
    await whenVaultSettled();
    const uploads = countingSemaphore(IMAGE_UPLOAD_CONCURRENCY);

    const resolveFile = async (file: SyncFile): Promise<SyncFile> => {
      if (file.storageId || file.error) return file;
      const name = file.name || (file.localPath ? fileBasename(file.localPath) : "file");
      const mediaType = file.mediaType || mediaTypeForFile(name);
      if (!file.localPath) return { ...file, name, mediaType, error: "missing" };
      try {
        const fileStat = await this.localFileIo(file.localPath, (p) => stat(p));
        if (!fileStat.isFile()) return { ...file, name, mediaType, error: "missing" };
        if (fileStat.size > MAX_USER_FILE_SIZE) {
          return { ...file, name, mediaType, size: fileStat.size, error: "too_large" };
        }
        const cached = this.localUploads.get(file.localPath);
        if (cached && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
          return { ...file, name, mediaType: cached.mediaType, size: fileStat.size, storageId: cached.storageId };
        }
        const bytes = await this.localFileIo(file.localPath, (p) => readFile(p));
        const storageId = await uploads.run(() => this.uploadBytes(bytes, mediaType, "Sent file"));
        if (!storageId) return { ...file, name, mediaType, size: fileStat.size, error: "upload_failed" };
        this.localUploads.set(file.localPath, {
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          mediaType,
          storageId,
        });
        return { ...file, name, mediaType, size: fileStat.size, storageId };
      } catch (err) {
        console.warn(`[SyncService] Failed to read sent file ${file.localPath}: ${err instanceof Error ? err.message : String(err)}`);
        return { ...file, name, mediaType, error: err instanceof LocalFileUnreadable ? "unreadable" : "missing" };
      }
    };

    await Promise.all(
      messages.map(async (msg) => {
        if (!msg.files || msg.files.length === 0) return;
        msg.files = await Promise.all(msg.files.slice(0, MAX_FILES_PER_MESSAGE).map(resolveFile));
      }),
    );
  }

  // Offload large inline images to Convex storage *before* the messages enter
  // the send path or the retry queue, mutating each message's images in place:
  // a successful upload replaces `data` with `storageId`; an upload that fails
  // for an image too big to inline is dropped. This is what keeps the retry
  // queue small (it used to persist 682KB of raw base64 per stuck op → a 16MB
  // queue file) and stops every retry from re-uploading the same image. Idempotent:
  // images that already carry a storageId are left untouched.
  async offloadImages(
    messages: Array<{ images?: Array<{ mediaType: string; data?: string; localPath?: string; storageId?: string; toolUseId?: string }> }>,
    _conversationId?: string,
  ): Promise<void> {
    await whenVaultSettled();
    type Img = { mediaType: string; data?: string; localPath?: string; storageId?: string; toolUseId?: string };

    // A frame of a call the agent looked at syncs as the moment's reference,
    // never as the picture (callFrameRefs.ts): this is the door every agent's
    // images pass through, live and from the retry queue alike.
    referenceCallFrames(messages as any);

    // Uploads run with bounded concurrency across the whole batch instead of
    // one image at a time.
    const uploads = countingSemaphore(IMAGE_UPLOAD_CONCURRENCY);

    // Resolve a single image to its persisted form (or null = drop). Order-preserving
    // because callers map over the original array.
    const resolveImage = async (img: Img): Promise<Img | null> => {
      if (img.storageId) return img;

      let candidate = img;
      let localFile: { path: string; size: number; mtimeMs: number } | undefined;
      if (img.localPath) {
        try {
          const fileStat = await this.localFileIo(img.localPath, (p) => stat(p));
          if (!fileStat.isFile()) {
            console.warn(`[SyncService] Local image is not a file: ${img.localPath}`);
            return null;
          }
          if (fileStat.size > MAX_IMAGE_SIZE) {
            console.warn(`[SyncService] Local image too large: ${fileStat.size} bytes > ${MAX_IMAGE_SIZE}`);
            return null;
          }
          const cached = this.localUploads.get(img.localPath);
          if (cached && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
            return {
              mediaType: cached.mediaType,
              storageId: cached.storageId,
              toolUseId: img.toolUseId,
            };
          }
          const bytes = await this.localFileIo(img.localPath, (p) => readFile(p));
          const detectedMediaType = detectImageMediaType(bytes);
          if (!detectedMediaType) {
            console.warn(`[SyncService] Local image has an unsupported or invalid payload: ${img.localPath}`);
            return null;
          }
          candidate = {
            mediaType: detectedMediaType,
            data: bytes.toString("base64"),
            toolUseId: img.toolUseId,
          };
          localFile = {
            path: img.localPath,
            size: fileStat.size,
            mtimeMs: fileStat.mtimeMs,
          };
        } catch (err) {
          console.warn(`[SyncService] Failed to read local image ${img.localPath}: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        }
      }

      if (!candidate.data) return null;
      const data = candidate.data;
      const uploaded = await uploads.run(() => this.uploadImage(data, candidate.mediaType));
      if (uploaded) {
        const { mediaType, storageId } = uploaded;
        if (localFile) {
          this.localUploads.set(localFile.path, { size: localFile.size, mtimeMs: localFile.mtimeMs, mediaType, storageId });
        }
        return {
          mediaType,
          storageId,
          toolUseId: candidate.toolUseId,
        };
      }
      const decoded = decodeImageBase64(candidate.data);
      if (!decoded) {
        console.warn("[SyncService] Image dropped at offload: invalid image payload");
        return null;
      }
      const dataBytes = decoded.data.length;
      if (dataBytes <= MAX_INLINE_IMAGE_SIZE) {
        return {
          mediaType: decoded.mediaType,
          data: candidate.data,
          toolUseId: candidate.toolUseId,
        };
      }
      console.warn(`[SyncService] Image dropped at offload: upload failed and too large for inline (${dataBytes} bytes)`);
      return null;
    };

    await Promise.all(
      messages.map(async (msg) => {
        if (!msg.images || msg.images.length === 0) return;
        const resolved = await Promise.all(
          msg.images.slice(0, MAX_IMAGES_PER_MESSAGE).map(resolveImage),
        );
        const kept = resolved.filter((x): x is Img => x !== null);
        msg.images = kept.length > 0 ? kept : undefined;
      }),
    );
  }

  /**
   * Rescue dead local image links in agent prose. Agents link screenshots as
   * `![…](/var/folders/…/shot.jpg)` or `[label](/tmp/shot.png)` — paths the
   * viewer's browser can never read, so the link is dead the moment it syncs.
   * Before a message ships, upload each linked local raster image and rewrite
   * the link to its stable storage URL, which renders inline in the transcript.
   *
   * Assistant messages only: user-message text carries the tmux-injected
   * `/codecast/images/<id>.png` paths that echo reconciliation parses
   * (messages.ts injectedImageStorageIds) — rewriting those would break it.
   * Uploads dedup through the persistent image cache (~/.codecast), and a
   * since-deleted temp file falls back to the last URL uploaded for its path,
   * so re-syncs are stable across daemon restarts.
   */
  async rescueLocalImageLinks(messages: Array<{ role?: string; content?: string }>): Promise<void> {
    for (const msg of messages) {
      if (msg.role !== "assistant" || !msg.content || !msg.content.includes("](")) continue;
      const scan = new RegExp(LOCAL_IMAGE_LINK_RE.source, "gi");
      const paths = new Set<string>();
      let m: RegExpExecArray | null;
      while ((m = scan.exec(msg.content)) !== null && paths.size < MAX_LINK_RESCUES_PER_MESSAGE) {
        paths.add(m[2]);
      }
      if (paths.size === 0) continue;
      const replacements = new Map<string, string>();
      // A frame of a call is never uploaded: the link becomes the moment's
      // reference, which renders as that frame under the call's own access
      // rule and goes when the recording does (callFrameRefs.ts).
      const frames = new Map<string, string>();
      for (const rawPath of paths) {
        const frame = callFrameAtPath(rawPath);
        if (frame) {
          frames.set(rawPath, frame.ref);
          continue;
        }
        const url = await this.resolveLocalImageUrl(rawPath);
        if (url) replacements.set(rawPath, url);
      }
      if (replacements.size === 0 && frames.size === 0) continue;
      msg.content = msg.content.replace(
        new RegExp(LOCAL_IMAGE_LINK_RE.source, "gi"),
        (full, open: string, linkPath: string, close: string) => {
          const ref = frames.get(linkPath);
          if (ref) return ref;
          const url = replacements.get(linkPath);
          return url ? `${open}${url}${close}` : full;
        },
      );
    }
  }

  private async resolveLocalImageUrl(rawPath: string): Promise<string | null> {
    const absPath = rawPath.startsWith("~/") ? nodePath.join(os.homedir(), rawPath.slice(2)) : rawPath;
    let bytes: Buffer;
    try {
      bytes = await this.localFileIo(absPath, (p) => readFile(p));
    } catch {
      // Temp screenshots get cleaned up; if this exact path uploaded before,
      // its last-known URL still points at the same picture.
      return lookupByPath(absPath)?.url ?? null;
    }
    if (bytes.length > MAX_IMAGE_SIZE) return null;
    const mediaType = detectImageMediaType(bytes);
    if (!mediaType || !RESCUABLE_IMAGE_TYPES.has(mediaType)) return null;
    const hash = hashImageBytes(bytes);
    const cached = lookupByHash(hash);
    if (cached) return cached.url;
    const storageId = (await this.uploadImage(bytes.toString("base64"), mediaType))?.storageId;
    if (!storageId) return null;
    const url = await this.getImageUrl(storageId);
    if (!url) return null;
    storeUpload({ hash, absPath, storageId, url });
    return url;
  }

  /** Stores an image and returns its storage id with the type actually stored,
   *  which differs from the type given when an oversized image is re-encoded. */
  async uploadImage(base64Data: string, mediaType: string): Promise<{ storageId: string; mediaType: string } | null> {
    if (!base64Data) {
      console.warn("[SyncService] uploadImage called with no data");
      return null;
    }
    const decoded = decodeImageBase64(base64Data);
    if (!decoded) {
      console.warn("[SyncService] Image upload rejected: unsupported or invalid image payload");
      return null;
    }
    if (!mediaType.startsWith("image/")) {
      console.warn(`[SyncService] Image upload rejected: invalid media type ${mediaType}`);
      return null;
    }
    const fitted = await fitUnderImageCap(decoded.data, decoded.mediaType);
    if (!fitted) {
      console.warn(`[SyncService] Image too large: ${decoded.data.length} bytes > ${MAX_IMAGE_SIZE}`);
      return null;
    }
    const storageId = await this.uploadBytes(fitted.data, fitted.mediaType, "Image");
    return storageId ? { storageId, mediaType: fitted.mediaType } : null;
  }

  /**
   * Put bytes in storage and return the storage id.
   *
   * The endpoint is generic — `images:generateUploadUrl` mints an upload URL for
   * any authenticated caller, and storage holds a PDF as happily as a PNG — so
   * images and sent files share this one leg. Callers own their own validation
   * and size caps before they get here; `label` only names the thing in logs.
   *
   * The same bytes reuse one storage object. Agents read the same screenshot
   * again and again, and a batch often carries one image several times: on
   * 2026-11-23/24, 20 of the 32 GB uploaded were content prod already held, 97%
   * of the repeats within an hour of the first (ct-60898). Self-hosted Convex
   * never deletes a blob, so every repeat was permanent disk. Keyed by content
   * and type, holding the in-flight upload so concurrent copies share it; a
   * failed upload is forgotten so the next attempt tries again. Message images
   * are never deleted from storage, so a shared id cannot be pulled out from
   * under another message.
   */
  async uploadBytes(bytes: Uint8Array, mediaType: string, label = "File", timeoutMs = this.imageUploadTimeoutMs): Promise<string | null> {
    const key = `${mediaType}:${createHash("sha256").update(bytes).digest("hex")}`;
    const known = this.uploadsByContent.get(key);
    if (known) {
      // Refresh recency so a hot image outlives the cap.
      this.uploadsByContent.delete(key);
      this.uploadsByContent.set(key, known);
      return known;
    }
    const upload = this.putBytes(bytes, mediaType, label, timeoutMs);
    this.uploadsByContent.set(key, upload);
    if (this.uploadsByContent.size > UPLOADS_BY_CONTENT_MAX) {
      this.uploadsByContent.delete(this.uploadsByContent.keys().next().value!);
    }
    const storageId = await upload;
    if (!storageId && this.uploadsByContent.get(key) === upload) this.uploadsByContent.delete(key);
    return storageId;
  }

  private async putBytes(bytes: Uint8Array, mediaType: string, label: string, timeoutMs: number): Promise<string | null> {
    try {
      const uploadUrl = await withTimeout(
        this.mutate(
          "images:generateUploadUrl" as any,
          { api_token: this.apiToken }
        ),
        timeoutMs,
        "images:generateUploadUrl",
      );
      const response = await withTimeout(
        fetchWithIngestDeadline(uploadUrl, {
          method: "POST",
          headers: { "Content-Type": mediaType },
          body: new Uint8Array(bytes),
          signal: AbortSignal.timeout(timeoutMs),
        }),
        timeoutMs,
        "upload fetch",
      );
      if (!response.ok) {
        console.warn(`[SyncService] ${label} upload failed: HTTP ${response.status}`);
        return null;
      }
      const result = await response.json();
      return result.storageId;
    } catch (err) {
      console.warn(`[SyncService] ${label} upload error: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  async createConversation(params: CreateConversationParams): Promise<string> {
    // The backstop for every client's sync pass: a session under a folder the
    // organization keeps on the device never reaches the server.
    if (params.projectPath && isManagedExcludedPath(params.projectPath)) throw new Error(POLICY_EXCLUDED_SESSION);
    await whenVaultSettled();
    await this.throttle();
    const projectHash = params.projectPath
      ? hashPath(params.projectPath)
      : undefined;
    const gitInfo = params.gitInfo;
    return this.guarded(async () => {
      const result = await this.mutate(
        "conversations:createConversation" as any,
        {
          user_id: params.userId,
          team_id: params.teamId,
          agent_type: params.agentType,
          session_id: params.sessionId,
          project_hash: projectHash,
          project_path: params.projectPath,
          slug: params.slug,
          title: params.title && redactSecrets(params.title),
          ...(params.titleIsCustom ? { title_is_custom: true } : {}),
          started_at: params.startedAt,
          parent_message_uuid: params.parentMessageUuid,
          parent_conversation_id: params.parentConversationId,
          git_commit_hash: gitInfo?.commitHash || params.gitCommitHash,
          git_branch: gitInfo?.branch,
          git_remote_url: gitInfo?.remoteUrl,
          git_status: gitInfo?.status,
          git_diff: gitInfo?.diff,
          git_diff_staged: gitInfo?.diffStaged,
          git_root: gitInfo?.repoRoot || gitInfo?.root,
          cli_flags: params.cliFlags,
          worktree_name: gitInfo?.worktreeName,
          worktree_branch: gitInfo?.worktreeBranch,
          worktree_path: gitInfo?.worktreePath,
          worktree_status: gitInfo?.worktreeName ? "active" : undefined,
          subagent_description: params.subagentDescription && redactSecrets(params.subagentDescription),
          is_subagent: params.isSubagent || undefined,
          runs_in_parent: params.runsInParent,
          agent_task_id: params.agentTaskId,
          codex_profile: params.codexProfile, codex_profile_model: params.codexProfileModel,
          agent_team_name: params.agentTeamName,
          agent_name: params.agentName,
          ...(params.fork ? { fork: { from: params.fork.from, at_uuid: params.fork.atUuid, copied: params.fork.copied, ...(params.fork.cutoff !== undefined ? { cutoff: params.fork.cutoff } : {}) } } : {}),
          // The transcript this conversation is created from lives on THIS
          // machine — stamp ownership up front so message delivery routes here
          // instead of racing every daemon's first-claim (a remote daemon that
          // won that race black-holed injects for freshly synced sessions).
          owner_device_id: deviceId(),
          api_token: this.apiToken,
        }
      );
      return result as string;
    });
  }

  /** Mark a session recorded before the daemon marked launches as one a person runs (interactiveMark.ts). */
  async markInteractive(conversationId: string): Promise<void> {
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate("conversations:markInteractive" as any, { conversation_id: conversationId, api_token: this.apiToken });
    });
  }

  /** Record the OpenCode profile whose own store holds this session (conversations:recordOpencodeStoreProfile). A server without it throws a missing-function error. */
  async recordOpencodeStoreProfile(conversationId: string, profile: string, model?: string): Promise<void> {
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate("conversations:recordOpencodeStoreProfile" as any, { conversation_id: conversationId, opencode_profile: profile, ...(model ? { opencode_profile_model: model } : {}), api_token: this.apiToken });
    });
  }

  async linkSessions(parentConversationId: string, childConversationId: string, subagentDescription?: string): Promise<void> {
    if (subagentDescription) await whenVaultSettled();
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate(
        "conversations:linkSessions" as any,
        {
          parent_conversation_id: parentConversationId,
          child_conversation_id: childConversationId,
          subagent_description: subagentDescription && redactSecrets(subagentDescription),
          api_token: this.apiToken,
        }
      );
    });
  }

  async killFinishedConversation(conversationId: string): Promise<void> {
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate(
        "conversations:cliSetSessionVisibility" as any,
        {
          session: conversationId,
          action: "kill",
          api_token: this.apiToken,
        }
      );
    });
  }

  // Visible-child link: teammate/spawned session → the session that spawned it.
  // Unlike linkSessions this neither hides the child nor marks it a subagent —
  // it only powers the parent click-through (see conversations.linkSpawnedBy).
  async linkSpawnedBy(
    parentConversationId: string,
    childConversationId: string,
    agentTeamName?: string,
    agentName?: string,
  ): Promise<void> {
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate(
        "conversations:linkSpawnedBy" as any,
        {
          parent_conversation_id: parentConversationId,
          child_conversation_id: childConversationId,
          agent_team_name: agentTeamName,
          agent_name: agentName,
          api_token: this.apiToken,
        }
      );
    });
  }

  async linkPlanHandoff(parentConversationId: string, childConversationId: string): Promise<void> {
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate(
        "conversations:linkPlanHandoff" as any,
        {
          parent_conversation_id: parentConversationId,
          child_conversation_id: childConversationId,
          api_token: this.apiToken,
        }
      );
    });
  }

  async syncPlanFromPlanMode(params: PlanSaveRequest): Promise<string | null> {
    // Loaded here: only the daemon saves plans, and every cast command loads this file (bench/bootGraph.guard.test.ts).
    const { planAnswerOf, planCreateArgs } = await import("./planMode/versions.js");
    await whenVaultSettled();
    await this.throttle();
    return this.guarded(async () => {
      if (params.docId) {
        const doc = await this.client.query("docs:get" as any, { api_token: this.apiToken, id: params.docId });
        if (!doc || doc.archived_at) throw new PlanDocGoneError();
      }
      let result: any;
      try {
        result = await this.mutate("docs:create" as any, { api_token: this.apiToken, ...planCreateArgs(params) });
      } catch (err) {
        if (!params.sourceFile || !argumentValidationProblem(err)) throw err;
        // A server older than this CLI refuses the version fields, and a save under the key would write over the doc and keep no copy of what a person typed there. So a later version waits for a server that knows them, and a first one goes without the key: it makes a doc and never replaces one.
        if (params.docId) throw new Error("the server is older than this CLI and keeps no plan versions, so the version waits");
        result = await this.mutate("docs:create" as any, { api_token: this.apiToken, ...planCreateArgs({ ...params, sourceFile: undefined }) });
      }
      return planAnswerOf(result, params.onDoc);
    });
  }

  async syncTaskFromPlanMode(params: {
    sessionId: string;
    title: string;
    description?: string;
    planShortId?: string;
    clientKey?: string;
  }): Promise<string | null> {
    await whenVaultSettled();
    await this.throttle();
    return this.guarded(async () => {
      const result = await this.mutate(
        "tasks:create" as any,
        {
          api_token: this.apiToken,
          title: redactSecrets(params.title),
          description: params.description && redactSecrets(params.description),
          task_type: "task",
          status: "open",
          priority: "medium",
          source: "plan_mode",
          conversation_id: params.sessionId,
          plan_id: params.planShortId,
          ...(params.clientKey ? {client_key: params.clientKey} : {}),
        }
      );
      return result?.short_id || null;
    });
  }

  async updateTaskStatus(shortId: string, status: string, sessionId?: string): Promise<void> {
    await this.throttle();
    return this.guarded(async () => {
      await this.mutate(
        "tasks:update" as any,
        {
          api_token: this.apiToken,
          short_id: shortId,
          status,
          conversation_id: sessionId,
        }
      );
    });
  }

  async getPlanSnippet(planShortId: string): Promise<string | null> {
    await this.throttle();
    try {
      return await this.guarded(async () => {
        const result = await this.client.query(
          "plans:snippet" as any,
          {
            api_token: this.apiToken,
            plan_short_id: planShortId,
          }
        );
        return result?.snippet || null;
      });
    } catch (error) {
      if (error instanceof AuthExpiredError) throw error;
      return null;
    }
  }

  async addMessage(params: {
    conversationId: string;
    messageUuid?: string;
    role: "human" | "assistant" | "system";
    content: string;
    timestamp: number;
    thinking?: string;
    toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    toolResults?: Array<{ toolUseId: string; content: string; isError?: boolean }>;
    images?: Array<{ mediaType: string; data?: string; localPath?: string; storageId?: string; toolUseId?: string }>;
    files?: SyncFile[];
    subtype?: string;
    model?: string;
    usage?: import("./parser.js").ClaudeUsage;
    apiMessageId?: string;
    coversUntil?: number;
  }): Promise<string> {
    await whenVaultSettled();
    await this.throttle();
    await this.rescueLocalImageLinks([params]);
    // Before the images are copied out of the message: a frame's reference
    // lands on the message's own tool result (callFrameRefs.ts).
    referenceCallFrames([params]);
    const imageHolder = [{
      images: params.images ? params.images.map((image) => ({ ...image })) : undefined,
    }];
    await this.offloadImages(imageHolder);
    const fileHolder = [{ files: params.files ? params.files.map((file) => ({ ...file })) : undefined }];
    await this.offloadFiles(fileHolder);
    const redactedContent = truncate(redactSecrets(params.role === "human" ? withoutDeliveryId(params.content) : params.content), MAX_CONTENT_SIZE);
    const redactedThinking = params.thinking
      ? truncate(redactSecrets(params.thinking), MAX_CONTENT_SIZE)
      : undefined;
    const roleMap: Record<string, "user" | "assistant" | "system" | "tool"> = {
      human: "user",
      assistant: "assistant",
      system: "system",
    };

    const toolCalls = params.toolCalls?.map(tc => ({
      id: tc.id,
      name: tc.name,
      input: truncate(redactSecrets(JSON.stringify(tc.input)), MAX_TOOL_RESULT_SIZE),
    }));

    const toolResults = params.toolResults?.map(tr => ({
      tool_use_id: tr.toolUseId,
      content: truncate(redactSecrets(tr.content), MAX_TOOL_RESULT_SIZE),
      is_error: tr.isError,
    }));

    const images: Array<{ media_type: string; storage_id?: string; data?: string; tool_use_id?: string }> = [];
    if (imageHolder[0].images && imageHolder[0].images.length > 0) {
      const imagesToProcess = imageHolder[0].images.slice(0, MAX_IMAGES_PER_MESSAGE);
      for (const img of imagesToProcess) {
        if (img.storageId) {
          images.push({ media_type: img.mediaType, storage_id: img.storageId, tool_use_id: img.toolUseId });
          continue;
        }
        if (!img.data) continue;
        const uploaded = await this.uploadImage(img.data, img.mediaType);
        if (uploaded) {
          images.push({ media_type: uploaded.mediaType, storage_id: uploaded.storageId, tool_use_id: img.toolUseId });
        } else {
          const decoded = decodeImageBase64(img.data);
          if (decoded && decoded.data.length <= MAX_INLINE_IMAGE_SIZE) {
            images.push({ media_type: decoded.mediaType, data: img.data, tool_use_id: img.toolUseId });
          }
        }
      }
    }

    return this.guarded(async () => {
      const messageId = await this.mutate(
        "messages:addMessage" as any,
        {
          conversation_id: params.conversationId,
          message_uuid: params.messageUuid,
          role: roleMap[params.role],
          content: redactedContent,
          thinking: redactedThinking,
          tool_calls: toolCalls,
          tool_results: toolResults,
          images: images.length > 0 ? images : undefined,
          files: filesForWire(fileHolder[0].files),
          subtype: params.subtype,
          model: params.model,
          timestamp: params.timestamp,
          usage: params.usage,
          api_message_id: params.apiMessageId,
          covers_until: params.coversUntil,
          api_token: this.apiToken,
        }
      );
      return messageId as string;
    });
  }

  async addMessages(params: {
    conversationId: string;
    messages: Array<{
      messageUuid?: string;
      role: "human" | "assistant" | "system";
      content: string;
      timestamp: number;
      thinking?: string;
      toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
      toolResults?: Array<{ toolUseId: string; content: string; isError?: boolean }>;
      images?: Array<{ mediaType: string; data?: string; localPath?: string; storageId?: string; toolUseId?: string }>;
      files?: SyncFile[];
      subtype?: string;
      model?: string;
    usage?: import("./parser.js").ClaudeUsage;
    apiMessageId?: string;
      coversUntil?: number;
    /** The uuid the turn was sent under, when Claude recorded it under its own (parser.ts ParsedMessage.sourceUuid). Read by the ledger stamp; never uploaded. */
    sourceUuid?: string;
    /** A line of a live stream, sent again under its uuid as it grows. A retry holds the newest copy, so it is sent also when the server has the line. */
    grows?: boolean;
    /** Set by the ledger stamp below; a caller never passes it. */
    deliveryIds?: string[];
    }>;
    reconcileRemoteExisting?: boolean;
  }, options?: { onBatchAccepted?: (inputIndexes: readonly number[]) => void; beforeBatch?: () => void }): Promise<{ inserted: number; ids: string[] }> {
    const onBatchAccepted = options?.onBatchAccepted;
    const beforeBatch = options?.beforeBatch;
    if (params.messages.length === 0) {
      return { inserted: 0, ids: [] };
    }
    await whenVaultSettled();
    const echoes = this.deliveryEchoes;
    if (echoes) params = { ...params, messages: echoes.stamp(params.conversationId, params.messages) };
    params = { ...params, messages: params.messages.map((m) => (m.role === "human" && m.content.includes(' delivery="') ? { ...m, content: withoutDeliveryId(m.content) } : m)) };
    await this.rescueLocalImageLinks(params.messages);
    await this.offloadImages(params.messages);
    await this.offloadFiles(params.messages);

    const roleMap: Record<string, "user" | "assistant" | "system" | "tool"> = {
      human: "user",
      assistant: "assistant",
      system: "system",
    };

    const preparedMessages: Array<any> = [];
    const preparedIndexes = onBatchAccepted ? new Map<object, number>() : undefined;
    for (const [inputIndex, msg] of params.messages.entries()) {
      const redactedContent = truncate(redactSecrets(msg.content), MAX_CONTENT_SIZE);
      const redactedThinking = msg.thinking
        ? truncate(redactSecrets(msg.thinking), MAX_CONTENT_SIZE)
        : undefined;
      const toolCalls = msg.toolCalls?.map(tc => ({
        id: tc.id,
        name: tc.name,
        input: truncate(redactSecrets(JSON.stringify(tc.input)), MAX_TOOL_RESULT_SIZE),
      }));
      const toolResults = msg.toolResults?.map(tr => ({
        tool_use_id: tr.toolUseId,
        content: truncate(redactSecrets(tr.content), MAX_TOOL_RESULT_SIZE),
        is_error: tr.isError,
      }));

      const images: Array<{ media_type: string; storage_id?: string; data?: string; tool_use_id?: string }> = [];
      if (msg.images && msg.images.length > 0) {
        const imagesToProcess = msg.images.slice(0, MAX_IMAGES_PER_MESSAGE);
        for (const img of imagesToProcess) {
          // Already offloaded (e.g. by offloadImages before enqueue) — pass through.
          if (img.storageId) {
            images.push({ media_type: img.mediaType, storage_id: img.storageId, tool_use_id: img.toolUseId });
            continue;
          }
          if (!img.data) continue;
          const uploaded = await this.uploadImage(img.data, img.mediaType);
          if (uploaded) {
            images.push({ media_type: uploaded.mediaType, storage_id: uploaded.storageId, tool_use_id: img.toolUseId });
          } else {
            const decoded = decodeImageBase64(img.data);
            const dataBytes = decoded?.data.length;
            if (decoded && dataBytes !== undefined && dataBytes <= MAX_INLINE_IMAGE_SIZE) {
              images.push({ media_type: decoded.mediaType, data: img.data, tool_use_id: img.toolUseId });
            } else {
              console.warn(
                decoded
                  ? `[SyncService] Image dropped: upload failed and too large for inline (${dataBytes} bytes)`
                  : "[SyncService] Image dropped: unsupported or invalid image payload",
              );
            }
          }
        }
      }

      preparedMessages.push({
        message_uuid: msg.messageUuid,
        role: roleMap[msg.role],
        content: redactedContent,
        thinking: redactedThinking,
        tool_calls: toolCalls,
        tool_results: toolResults,
        images: images.length > 0 ? images : undefined,
        files: filesForWire(msg.files),
        subtype: msg.subtype,
        model: msg.model,
        timestamp: msg.timestamp,
        usage: msg.usage,
        api_message_id: msg.apiMessageId,
        covers_until: msg.coversUntil,
        ...(msg.deliveryIds?.length ? { delivery_ids: msg.deliveryIds } : {}),
      });
      preparedIndexes?.set(preparedMessages[preparedMessages.length - 1], inputIndex);
    }

    // Batch by bytes, not just count. A single message can carry a large
    // inline image (up to MAX_INLINE_IMAGE_SIZE when Convex storage upload
    // fails), so a count-only cap of BATCH_SIZE lets an image-heavy batch grow
    // to several MB — past what one mutation can commit within
    // ADD_MESSAGES_BATCH_TIMEOUT_MS / the isolate budget. That batch then fails
    // every retry identically, and because sync advances the file position only
    // after a batch lands, the whole tail behind it stays stuck forever. An
    // oversized single message still goes out alone (one message can't split).
    //
    // Serialize the actual writes per conversation so concurrent sync triggers
    // don't stampede the one conversation doc (see conversationWriteChains). What
    // the server has is asked in here too: a pass that holds the lock may be sending it.
    return this.withConversationLock(params.conversationId, async () => {
      let sendMessages = preparedMessages;
      if (params.reconcileRemoteExisting) {
        const uuids = sendMessages.map((msg) => msg.message_uuid).filter((uuid): uuid is string => typeof uuid === "string" && uuid.length > 0);
        const existing = await this.existingMessageUuids(params.conversationId, uuids);
        const growing = new Set(params.messages.flatMap((msg) => (msg.grows && msg.messageUuid) || []));
        sendMessages = sendMessages.filter((msg) => !msg.message_uuid || !existing.has(msg.message_uuid) || growing.has(msg.message_uuid));
      }
      const batches = chunkMessagesBySize(sendMessages);
      let totalInserted = 0;
      const allIds: string[] = [];

      for (const batch of batches) {
        await this.throttle();
        await this.guarded(async () => {
          beforeBatch?.();
          const send = (withEchoIds: boolean) => withTimeout(
            this.mutate(
              "messages:addMessages" as any,
              {
                conversation_id: params.conversationId,
                messages: withEchoIds ? batch : batch.map(withoutDeliveryIds),
                api_token: this.apiToken,
                ...(withEchoIds ? { echo_ids: true } : {}),
              }
            ),
            ADD_MESSAGES_BATCH_TIMEOUT_MS,
            `addMessages batch (${batch.length} msgs)`
          );
          let result: unknown;
          if (echoes && (this.echoIdsRefusedAt === null || Date.now() - this.echoIdsRefusedAt > ECHO_IDS_RECHECK_MS)) {
            try {
              result = await send(true);
              this.echoIdsRefusedAt = null;
            } catch (err) {
              if (!/echo_ids|delivery_ids/.test(argumentValidationProblem(err) ?? "")) throw err;
              this.echoIdsRefusedAt = Date.now();
              result = await send(false);
            }
          } else result = await send(false);
          if (onBatchAccepted) onBatchAccepted(batch.map(message => preparedIndexes!.get(message)!));
          const typed = result as { inserted: number; ids: string[] };
          totalInserted += typed.inserted;
          allIds.push(...typed.ids);
        });
      }

      return { inserted: totalInserted, ids: allIds };
    });
  }

  // Delete specific messages by uuid — the daemon's pi branch-switch cleanup removes
  // the abandoned branch's already-synced turns so the conversation equals the active
  // branch exactly. Chunked to the server's per-call cap and serialized behind the
  // conversation's write lock (same discipline as addMessages) so it can't race a
  // concurrent add. Returns how many rows were actually removed.
  async deleteMessagesByUuid(conversationId: string, messageUuids: string[]): Promise<number> {
    if (messageUuids.length === 0) return 0;
    return this.withConversationLock(conversationId, async () => {
      let deleted = 0;
      for (let i = 0; i < messageUuids.length; i += ADD_MESSAGES_BATCH_SIZE) {
        const chunk = messageUuids.slice(i, i + ADD_MESSAGES_BATCH_SIZE);
        await this.throttle();
        await this.guarded(async () => {
          const result = await this.mutate("messages:deleteMessagesByUuid" as any, {
            conversation_id: conversationId,
            message_uuids: chunk,
            api_token: this.apiToken,
          });
          deleted += (result as { deleted: number }).deleted;
        });
      }
      return deleted;
    });
  }

  // Runs `fn` after any in-flight addMessages for the same conversation settles,
  // so writes to one conversation doc never overlap (the OCC-stampede fix above).
  // Each call chains onto the previous one's settled tail; errors are isolated so
  // one failed write can't reject the next queued write. Map entries self-GC when a
  // conversation's chain drains. Distinct conversations never share a chain.
  private withConversationLock<T>(convId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.conversationWriteChains.get(convId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    this.conversationWriteChains.set(convId, tail);
    tail.then(() => {
      if (this.conversationWriteChains.get(convId) === tail) {
        this.conversationWriteChains.delete(convId);
      }
    });
    return run;
  }

  async updateSyncCursor(params: {
    filePath: string;
    byteOffset: number;
  }): Promise<void> {
    if (!this.userId) {
      throw new Error("userId required for sync cursor operations");
    }
    const filePathHash = hashPath(params.filePath);
    return this.guarded(async () => {
      await this.mutate("syncCursors:updateSyncCursor" as any, {
        user_id: this.userId,
        file_path_hash: filePathHash,
        last_position: params.byteOffset,
        api_token: this.apiToken,
      });
    });
  }

  async getSyncCursor(filePath: string): Promise<number> {
    if (!this.userId) {
      throw new Error("userId required for sync cursor operations");
    }
    const filePathHash = hashPath(filePath);
    return this.guarded(async () => {
      const position = await this.client.query(
        "syncCursors:getSyncCursor" as any,
        {
          user_id: this.userId,
          file_path_hash: filePathHash,
          api_token: this.apiToken,
        }
      );
      return position ?? 0;
    });
  }

  /** `provider`: the title is the provider's own name for the session (conversations.updateTitle's title_is_custom and replaces). */
  async updateTitle(conversationId: string, title: string, provider?: { replaces: string[] }): Promise<void> {
    await whenVaultSettled();
    return this.guarded(async () => {
      await this.mutate("conversations:updateTitle" as any, {
        conversation_id: conversationId,
        title: redactSecrets(title),
        api_token: this.apiToken,
        ...(provider ? { title_is_custom: true, replaces: provider.replaces } : {}),
      });
    });
  }

  /** The local agent's own name for the session, kept only until a title pass names it (conversations.updateTitle's agent_guess). */
  async updateAgentTitle(conversationId: string, title: string): Promise<void> {
    await whenVaultSettled();
    return this.guarded(async () => {
      await this.mutate("conversations:updateTitle" as any, {
        conversation_id: conversationId,
        title: redactSecrets(title),
        api_token: this.apiToken,
        agent_guess: true,
      });
    });
  }

  /** Whether a cloud agent session's agent is archived on the provider's site (the header's Archive or Unarchive). */
  async setCloudAgentArchived(conversationId: string, archived: boolean): Promise<void> {
    return this.guarded(async () => {
      await this.mutate("conversations:setCloudAgentArchived" as any, { conversation_id: conversationId, archived, api_token: this.apiToken });
    });
  }

  async setAvailableSkills(conversationId: string | undefined, skills: string, projectPath?: string): Promise<void> {
    try {
      await this.mutate("conversations:setAvailableSkills" as any, {
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(projectPath ? { project_path: projectPath } : {}),
        skills,
        api_token: this.apiToken,
      });
    } catch {}
  }

  async updateProjectPath(sessionId: string, projectPath: string, gitRoot?: string, gitRemoteUrl?: string): Promise<{ updated: boolean; known?: boolean } | null> {
    try {
      const result = await this.mutate("conversations:updateProjectPath" as any, {
        session_id: sessionId,
        project_path: projectPath,
        git_root: gitRoot,
        git_remote_url: gitRemoteUrl,
        device_id: deviceId(),
        api_token: this.apiToken,
      });
      return result as { updated: boolean; known?: boolean } | null;
    } catch {
      return null;
    }
  }

  // Throws on failure — callers must handle it. This is the one write that
  // keeps a conversation answering to its live session uuid; a bare catch here
  // silently stranded conversations on their spawn-time stub id, so every
  // session-bound `cast` write from the agent failed "Conversation not found"
  // while message sync (keyed by conversation _id) looked perfectly healthy.
  async updateSessionId(conversationId: string, sessionId: string, projectPath?: string, gitRoot?: string, gitRemoteUrl?: string, notARepo?: boolean): Promise<void> {
    const base = {
      conversation_id: conversationId,
      session_id: sessionId,
      project_path: projectPath,
      git_root: gitRoot,
      git_remote_url: gitRemoteUrl,
      device_id: deviceId(), // refused from a machine the session has left
      api_token: this.apiToken,
    };
    const bind = (args: Record<string, unknown>) => this.mutate("conversations:updateSessionId" as any, args);
    if (!notARepo) return void (await bind(base));
    try {
      await bind({ ...base, not_a_repo: true });
    } catch (err) {
      // A server older than this CLI refuses the field and the whole call; the
      // binding matters more than clearing a guessed git_root.
      if (!argumentValidationProblem(err)) throw err;
      await bind(base);
    }
  }

  /** Owner device of a conversation (single-owner guard). null if unknown/unowned. */
  // The session's inbox filing ("stashed" | "killed" | null), read just before
  // a trigger injection so the wake-time preamble can tell the agent whether
  // anyone is watching (taskScheduler). Rides the thread-state read — same
  // access rule, one round trip. Fails open: no answer = say nothing.
  /** The frame an inject run delivers, as the server builds it for every path; null when it cannot say. */
  async getInjectFrame(taskId: string): Promise<string | null> {
    try {
      return (await this.client.query("agentTasks:injectFrame" as any, { task_id: taskId, api_token: this.apiToken })) ?? null;
    } catch {
      return null;
    }
  }

  async getSessionFiling(conversationId: string): Promise<"stashed" | "killed" | null> {
    try {
      const res: any = await this.client.query("conversations:getThreadState" as any, {
        session: conversationId,
        if_exists: true,
        api_token: this.apiToken,
      });
      return res?.visibility ?? null;
    } catch {
      return null;
    }
  }

  async getConversationOwner(conversationId: string): Promise<string | null> {
    return (await this.getConversationOwnerInfo(conversationId))?.ownerDeviceId ?? null;
  }

  /** Move sessions this device still owns under a previous login onto the
   *  account this process is signed in as. No resume: the processes are here. */
  async claimDeviceAccount(previousUserId: string, deviceId: string, previousToken?: string): Promise<{
    moved: number; more: boolean; pending?: boolean; error?: string; needs_proof?: boolean;
  }> {
    return await this.mutate("devices:claimDeviceAccount", {
      api_token: this.apiToken,
      previous_user_id: previousUserId,
      device_id: deviceId,
      ...(previousToken ? { previous_api_token: previousToken } : {}),
    });
  }

  /** The live sessions this device runs (cloud:hostSessionsPage); throws rather than answer with an empty roster it did not get. */
  async liveSessionsOnThisDevice(): Promise<Array<{ conversation_id: string; project_path: string | null; cloud_checkout_path: string | null }>> {
    return fetchHostSessions((name, args) => this.client.query(name as any, args as any), this.apiToken, deviceId());
  }

  async isWorktreeShared(conversationId: string, worktreePath: string): Promise<boolean> {
    const rows = await this.liveSessionsOnThisDevice();
    return rows.some((row) => row.conversation_id !== conversationId &&
      (row.project_path === worktreePath || row.project_path?.startsWith(worktreePath + "/")));
  }

  /**
   * Owner device of a conversation, with whether that owner is a remote box and
   * online. Lets a local daemon distinguish "another laptop owns this, back off"
   * from "a remote owns this but can only serve an explicitly-moved session — if I
   * have the checkout I should reclaim it." null if unknown/unowned, or when
   * the lookup failed; `strict` throws on the failure instead.
   */
  /** Null when no device owns it, or when the lookup failed; `strict` throws on the failure instead. */
  async getConversationOwnerInfo(
    conversationId: string,
    opts: { strict?: boolean } = {},
  ): Promise<{ ownerDeviceId: string; ownerIsRemote: boolean; ownerOnline: boolean } | null> {
    try {
      const res = await this.client.query("devices:getConversationOwner" as any, {
        api_token: this.apiToken,
        conversation_id: conversationId,
      });
      const ownerDeviceId = res && (res as any).owner_device_id;
      if (!ownerDeviceId) return null;
      return {
        ownerDeviceId,
        ownerIsRemote: !!(res as any).owner_is_remote,
        ownerOnline: !!(res as any).owner_online,
      };
    } catch (err) {
      if (opts.strict) throw err;
      return null;
    }
  }

  /**
   * Lifecycle + inbox-visibility state of a conversation — the daemon's gate for
   * "may I bring this session back?" and "may I reap its pane?". A killed or
   * hidden conversation is exactly the one no automation may resurrect.
   *
   * Three routes, best first — see the body for why each exists:
   *   A. conversations:getConversationLifecycle by conversation_id (exact row)
   *   B. the same query by session_id (NEWEST twin) when the id is a ghost
   *   C. devices:resolveConversationBySession — status only, OLDEST twin — only
   *      when the query itself is unavailable (undeployed backend / transient
   *      error), never when it answered "no such conversation"
   * A and B return `hideStateKnown: true`; C is marked degraded so callers can
   * refuse to act on it. Returns null when nothing resolves, which callers read
   * as "unknown" and handle per their own fail-open/fail-closed policy.
   * `strict` throws when the server could not be asked instead, so a caller
   * that must tell "deleted" from "offline" can.
   */
  /**
   * Null when no such conversation, or (default) when it could not be asked;
   * `strict` throws when it could not be asked, so a caller that must tell
   * "deleted" from "offline" can.
   */
  async getConversationLifecycle(
    conversationId: string,
    sessionId?: string,
    opts: { strict?: boolean } = {},
  ): Promise<ConversationLifecycle | null> {
    if (shouldProbeLifecycleQuery(lifecycleQueryMissingSince, Date.now())) {
      try {
        // The query takes EXACTLY ONE selector (it returns null when both or
        // neither are set), so the two routes are separate calls.
        //
        // Route A — the conversation id, an exact ctx.db.get. Always tried first:
        // when the row exists this is unambiguous, with no twin reduction at all.
        let res: any = await this.client.query("conversations:getConversationLifecycle" as any, {
          api_token: this.apiToken,
          conversation_id: conversationId,
        });
        // Route B — the GHOST case, which is the whole reason a fallback exists:
        // the id we were handed no longer resolves (deleted/remapped row, a
        // client's cached copy), but the session is alive under a twin. The
        // query's session route picks the NEWEST twin by updated_at, so it beats
        // devices:resolveConversationBySession on both counts — right row, and
        // full hide state instead of status only.
        if (!res && sessionId) {
          res = await this.client.query("conversations:getConversationLifecycle" as any, {
            api_token: this.apiToken,
            session_id: sessionId,
          });
        }
        lifecycleQueryMissingSince = 0; // the probe answered — clear any stale latch
        if (res) {
          return {
            status: res.status ?? null,
            inboxKilledAt: res.inbox_killed_at ?? null,
            inboxStashedAt: res.inbox_stashed_at ?? null,
            inboxDismissedAt: res.inbox_dismissed_at ?? null,
            inboxClosedAt: res.inbox_closed_at ?? null,
            inboxPinnedAt: res.inbox_pinned_at ?? null,
            closed: res.closed === true,
            hasPendingMessages: res.has_pending_messages ?? undefined,
            agentType: res.agent_type ?? null,
            loopState: res.loop_state,
            limitedSession: res.limited_session,
            hideStateKnown: true,
            source: "lifecycle",
          };
        }
        // Both routes reached the query and it found nothing. That is an answer,
        // not an outage — and the devices fallback reads the same by_session_id
        // index under the same user filter, so it cannot do better. Don't paper
        // over a real "no such conversation" with a second miss.
        return null;
      } catch (err) {
        // ONLY an undeployed function latches. Anything else (network, 5xx,
        // timeout) is transient: leave the latch alone and let the caller's own
        // fail-open/fail-closed policy handle this one call.
        if (isMissingFunctionError(err)) lifecycleQueryMissingSince = Date.now();
        else if (opts.strict) throw err;
      }
    }
    // Legacy-backend path only — reached when the query above is undeployed or
    // errored, never when it simply found nothing. Status only, resolved by
    // session id through `.first()` (the OLDEST twin), so it is marked degraded
    // and most callers refuse to act on it.
    if (!sessionId) return null;
    try {
      const res: any = await this.client.query("devices:resolveConversationBySession" as any, {
        api_token: this.apiToken,
        session_id: sessionId,
      });
      // `closed` rides the fallback so a degraded read never revives a closed
      // session (isConversationRetired).
      return res ? { status: res.status ?? null, closed: res.closed === true, hideStateKnown: false, source: "status-fallback" } : null;
    } catch (err) {
      if (opts.strict) throw err;
      return null;
    }
  }

  /** Resolves undefined when the server could not be asked (the caller may retry), else whether another live device owns the session. */
  async registerManagedSession(sessionId: string, pid: number, tmuxSession?: string, conversationId?: string, backend?: "sdk"): Promise<{ notOwner?: boolean; owner?: string } | undefined> {
    try {
      const args = {
        session_id: sessionId,
        pid,
        tmux_session: tmuxSession,
        conversation_id: conversationId,
        api_token: this.apiToken,
        device_id: deviceId(),
      };
      // The backend is enrichment: a server deployed before it knew the field rejects the whole
      // call (closed validator), so it registers bare there.
      const res = backend
        ? await this.mutate("managedSessions:registerManagedSession" as any, { ...args, backend }).catch((err) => {
          if (!/backend/.test(String(err))) throw err;
          return this.mutate("managedSessions:registerManagedSession" as any, args);
        })
        : await this.mutate("managedSessions:registerManagedSession" as any, args);
      // Single-owner invariant: another live device owns this session → caller backs off.
      if (res && typeof res === "object" && (res as any).notOwner) {
        return { notOwner: true, owner: (res as any).owner };
      }
      return {};
    } catch {
      return undefined;
    }
  }

  async unregisterManagedSession(sessionId: string): Promise<{ found: boolean } | undefined> {
    if (!this.apiToken) return;
    return await this.mutate("managedSessions:unregisterManagedSession" as any, {
      session_id: sessionId,
      api_token: this.apiToken,
    }) as { found: boolean };
  }

  async heartbeatManagedSession(
    sessionId: string,
    agentStatus?: AgentStatus,
  ): Promise<{ found: boolean; dismissed?: boolean } | undefined> {
    try {
      return await this.mutate("managedSessions:heartbeat" as any, {
        session_id: sessionId,
        api_token: this.apiToken,
        ...(agentStatus ? { agent_status: agentStatus, client_ts: Date.now() } : {}),
      });
    } catch {}
  }

  // Liveness heartbeat for many sessions in one transaction — see
  // managedSessions:heartbeatBatch. The daemon flushes the whole fleet through
  // this on a single timer instead of one mutation per session, so the inbox
  // subscription is invalidated once per flush rather than once per session.
  async heartbeatManagedSessionsBatch(
    sessions: Array<{
      session_id: string;
      agent_status?: AgentStatus;
      client_ts?: number;
    }>,
  ): Promise<{ updated: number; unknown?: string[] } | undefined> {
    if (sessions.length === 0) return;
    return await this.mutate("managedSessions:heartbeatBatch" as any, {
      api_token: this.apiToken,
      sessions,
    });
  }

  // This device's whole set of open browser tabs per session (convex/browserTabs.ts).
  async reportBrowserTabs(sessions: SessionBrowserReport[]): Promise<void> {
    await this.mutate("browserTabs:report" as any, { api_token: this.apiToken, device_id: deviceId(), sessions });
  }

  async reportSessionMetrics(sessionId: string, cpu: number, memory: number, pidCount: number, agentPid?: number, awakeIdleMs?: number, agentStartedAt?: number): Promise<void> {
    try {
      await this.mutate("managedSessions:reportMetrics" as any, {
        session_id: sessionId,
        cpu,
        memory,
        pid_count: pidCount,
        ...(agentPid !== undefined ? { agent_pid: agentPid } : {}),
        ...(awakeIdleMs !== undefined ? { awake_idle_ms: awakeIdleMs } : {}),
        ...(agentStartedAt !== undefined ? { agent_started_at: agentStartedAt } : {}),
        api_token: this.apiToken,
      });
    } catch {}
  }

  async findLocalCheckouts(gitRemoteUrl: string): Promise<string[]> {
    if (!gitRemoteUrl) return [];
    try {
      return await this.guarded(async () => {
        const result = await this.client.query("conversations:findUserLocalCheckouts" as any, {
          git_remote_url: gitRemoteUrl,
          api_token: this.apiToken,
        });
        if (!Array.isArray(result)) return [];
        return result.map((r: any) => r?.git_root).filter((g: any): g is string => typeof g === "string" && g.length > 0);
      });
    } catch (error) {
      if (error instanceof AuthExpiredError) throw error;
      return [];
    }
  }

  /** The person's sync lists as the server holds them, or null. */
  async getSyncSettings(): Promise<{ sync_mode: "all" | "selected"; sync_projects: string[]; sync_excluded: string[] } | null> {
    try {
      return await this.guarded(async () => {
        const r = await this.client.query("users:getSyncSettings" as any, { api_token: this.apiToken });
        return r ? { sync_mode: r.sync_mode ?? "all", sync_projects: r.sync_projects ?? [], sync_excluded: r.sync_excluded ?? [] } : null;
      });
    } catch (error) {
      if (error instanceof AuthExpiredError) throw error;
      return null;
    }
  }

  async getProjectInfo(conversationId: string, opts: { strict?: boolean } = {}): Promise<{ project_path: string | null; git_root: string | null; git_remote_url: string | null; git_remote_own?: boolean; effort: string | null; cc_account: string | null; cc_account_auto?: boolean; cc_pin_fixed?: boolean; claude_profile?: string | null; claude_profile_model?: string | null; codex_profile?: string | null; codex_profile_model?: string | null; opencode_profile?: string | null; opencode_profile_model?: string | null; execution_protocol_state: string | null; no_memory?: boolean } | null> {
    try {
      return await this.guarded(async () => {
        const result = await this.client.query("conversations:getProjectInfo" as any, {
          conversation_id: conversationId,
          api_token: this.apiToken,
        });
        if (!result) return null;
        return {
          project_path: result.project_path ?? null,
          git_root: result.git_root ?? null,
          git_remote_url: result.git_remote_url ?? null,
          ...(result.git_remote_own === true ? { git_remote_own: true } : {}),
          effort: result.effort ?? null,
          cc_account: result.cc_account ?? null,
          claude_profile: result.claude_profile ?? null,
          claude_profile_model: result.claude_profile_model ?? null,
          codex_profile: result.codex_profile ?? null,
          codex_profile_model: result.codex_profile_model ?? null,
          opencode_profile: result.opencode_profile ?? null,
          opencode_profile_model: result.opencode_profile_model ?? null,
          ...(result.cc_account_auto === true ? { cc_account_auto: true } : {}),
          ...(result.no_memory === true ? { no_memory: true } : {}),
          ...(result.cc_pin_fixed === true ? { cc_pin_fixed: true } : {}),
          execution_protocol_state: result.execution_protocol_state ?? null,
        };
      });
    } catch (error) {
      if (error instanceof AuthExpiredError || opts.strict) throw error;
      return null;
    }
  }

  async resetInjectedMessages(conversationId: string): Promise<void> {
    try {
      await this.guarded(() =>
        this.mutate("pendingMessages:resetInjectedMessages" as any, {
          conversation_id: conversationId,
          api_token: this.apiToken,
          device_id: deviceId(),
        })
      );
    } catch (error) {
      if (error instanceof AuthExpiredError) throw error;
    }
  }

  async updateMessageStatus(params: {
    messageId: string;
    status: "pending" | "injected" | "delivered" | "failed" | "undeliverable";
    deliveredAt?: number;
    // Paste seen in composer and Enter accepted: if no echo arrives, the healer
    // fails the row visibly as unconfirmed instead of re-typing automatically.
    pasteVerified?: boolean;
  }): Promise<void> {
    return this.guarded(async () => {
      await this.mutate("pendingMessages:updateMessageStatus" as any, {
        message_id: params.messageId,
        status: params.status,
        delivered_at: params.deliveredAt,
        ...(params.pasteVerified ? { paste_verified: true } : {}),
        api_token: this.apiToken,
        device_id: deviceId(),
      });
    });
  }

  // Terminal: "cancelled" is the one status the server's stuck-message cron
  // never re-pends. For a message that no delivery path can ever land.
  // A "stop and send" whose Escape found no turn: the queued row goes now.
  async releaseQueued(conversationId: string): Promise<void> {
    return this.guarded(async () => {
      await this.mutate("pendingMessages:releaseQueued" as any, {
        conversation_id: conversationId,
        api_token: this.apiToken,
      });
    });
  }

  /** `skipped`: the message could not be withdrawn. `status` is the row's own (an older server sends none), `cancelled` when it already was. */
  async cancelPendingMessage(messageId: string): Promise<{ skipped: boolean; status?: string }> {
    return this.guarded(async () => {
      const done: { skipped?: boolean; status?: string } | undefined = await this.mutate("pendingMessages:cancelPendingMessage" as any, {
        message_id: messageId,
        api_token: this.apiToken,
      });
      return { skipped: !!done?.skipped, status: done?.status };
    });
  }

  // A pane never showed this message after every write and none was submitted.
  // The server cancels it and, for an unattended seat, restarts the session and
  // queues the message again (paneRecovery.ts). A backend without the function
  // gets the plain cancel.
  async reportPaneRefused(messageId: string): Promise<{ recovered: boolean }> {
    try {
      const result = await this.mutate("paneRecovery:reportPaneRefused" as any, {
        message_id: messageId,
        api_token: this.apiToken,
      });
      return { recovered: !!(result as any)?.recovered };
    } catch {
      await this.cancelPendingMessage(messageId);
      return { recovered: false };
    }
  }

  // With holdReason the row is re-pended WITHOUT spending a retry: the paste was
  // refused because the terminal waits for a human, not because it failed.
  // The screen excerpt is left out until the first Vault poll after a start; the next retry brings it.
  async retryMessage(messageId: string, opts?: { holdReason?: string; holdScreen?: string }): Promise<void> {
    return this.guarded(async () => {
      await this.mutate("pendingMessages:retryMessage" as any, {
        message_id: messageId,
        ...(opts?.holdReason ? { hold_reason: opts.holdReason } : {}),
        ...(opts?.holdReason && opts.holdScreen && vaultSettled() ? { hold_screen: redactSecrets(opts.holdScreen) } : {}),
        api_token: this.apiToken,
        device_id: deviceId(),
      });
    });
  }

  async getPendingMessageStatus(messageId: string): Promise<string> {
    const result = await this.client.query("pendingMessages:getMessageStatus" as any, {
      message_id: messageId,
      api_token: this.apiToken,
    }) as { status: string };
    return result.status;
  }

  // `use`: "scan" checks the row is still this daemon's without stamping it,
  // "paste" re-checks right before a paste (pendingDeliveryAdmission.ts).
  async claimPendingMessageForDelivery(messageId: string, conversationId?: string, use?: "scan" | "paste"): Promise<PendingMessageForDelivery | null> {
    return this.guarded(async () => {
      const result = await this.mutate("pendingMessages:claimPendingMessageForDelivery" as any, {
        message_id: messageId,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(use ? { use } : {}),
        api_token: this.apiToken,
        device_id: deviceId(),
      });
      return (result ?? null) as PendingMessageForDelivery | null;
    });
  }

  // `origin: "scheduler"` marks a machine-initiated injection (task scheduler):
  // the server then leaves a HIDDEN stash (`cast stash --hide`) in place so a
  // looping session keeps working out of the user's active queue; a plain
  // stash pops back into the inbox on the wake. Human/agent sends omit it.
  // A `clientId` makes a retried send land once.
  async sendMessageToSession(conversationId: string, content: string, origin?: "scheduler", clientId?: string, triggerClaim?: { task_id: string; generation: number; daemon_id: string }): Promise<string | null> {
    if (!this.apiToken) return null;
    return this.guarded(async () => {
      const result = await this.mutate(
        "pendingMessages:sendMessageToSession" as any,
        {
          conversation_id: conversationId,
          content,
          ...(origin ? { origin } : {}),
          ...(clientId ? { client_id: clientId } : {}),
          ...(triggerClaim ? { trigger_claim: triggerClaim } : {}),
          api_token: this.apiToken,
        },
      );
      return result as string;
    });
  }

  /**
   * The daemon took a working tree snapshot at a turn end or in the sweep
   * (treeSnapshot.ts): record which sha stands for the tree of which
   * conversation at which turn (convex treeSnapshots.record). Idempotent on
   * the server; a failure is logged by the caller, never retried here, because
   * the next turn records the next snapshot and the chain in git is complete
   * regardless.
   */
  async recordTreeSnapshots(rows: Array<{
    conversation_id: string; sha: string; tree_sha: string; base_sha: string; prev_sha?: string; branch?: string;
    depth: number; changed_paths: string[]; changed_count: number; dirty: boolean; checkout_key: string;
    source: "turn" | "sweep" | "prompt"; taken_at: number; turn_completed_at?: number; took_ms?: number; shared_sessions?: number;
  }>): Promise<{ written: number } | null> {
    if (!this.apiToken || !rows.length) return null;
    try {
      return await this.mutate("treeSnapshots:record" as any, { rows, device_id: deviceId(), api_token: this.apiToken });
    } catch {
      return null;
    }
  }

  /** What a merge_back command did with a worker's worktree (subagentFleet.reportMergeBack). */
  async reportMergeBack(args: { conversation_id: string; state: "merged" | "empty" | "conflict" | "failed"; files?: string[]; reason?: string }): Promise<void> {
    if (!this.apiToken) return;
    await this.mutate("subagentFleet:reportMergeBack", { api_token: this.apiToken, ...args });
  }

  async reportCommandRun(args: { decision_id: string; state: "running" | "done" | "failed"; exit_code?: number; output?: string }): Promise<void> {
    if (!this.apiToken) return;
    await this.mutate("sessionDecisions:reportCommandRun" as any, { api_token: this.apiToken, ...args });
  }

  async setSessionError(conversationId: string, error?: string, opts: { force?: boolean } = {}): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate(
        "conversations:setSessionError" as any,
        {
          conversation_id: conversationId,
          error: error && redactClaudeProfileDirs(error),
          ...(opts.force ? { force: true } : {}),
          api_token: this.apiToken,
        }
      );
    } catch {}
  }

  /**
   * A `cast cloud start` child for a cloud park failed. Reported through the
   * park's own token so a failure from a park that is already over cannot show
   * on the card, and stamped on the row so the heartbeat re-issue leaves it
   * alone until a human picks the host again (convex cloud.reportPlacementFailure).
   */
  /** A live mirror's state (cloud/liveSyncJobs.ts) onto conversations.local_mirror. */
  async reportLocalMirror(conversationId: string, deviceId: string, report: object): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate("cloud:reportLocalMirror" as any, { ...report, conversation_id: conversationId, device_id: deviceId, api_token: this.apiToken });
    } catch {}
  }

  /** The laptop's report on a cloud host it manages (cloud/hostReports.ts) onto that host's device row. */
  async reportCloudHost(hostDeviceId: string, report: object): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate("cloud:reportCloudHost" as any, { host_device_id: hostDeviceId, report, api_token: this.apiToken });
    } catch {}
  }

  /** Whether mirrored sessions are working, read from Convex so the host is never touched to find out. */
  async localMirrorActivity(conversationIds: string[]): Promise<Array<{ conversation_id: string; message_count: number; status: string; owner_device_id: string | null; host_online?: boolean }>> {
    if (!conversationIds.length) return [];
    return await this.client.query("cloud:localMirrorActivity" as any, { conversation_ids: conversationIds, api_token: this.apiToken });
  }

  async reportCloudPlacementFailure(conversationId: string, placementToken: string | undefined, error: string, contextTooLarge?: { total_bytes: number; cap_bytes: number; files: Array<{ path: string; bytes: number }> }): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate(
        "cloud:reportPlacementFailure" as any,
        {
          conversation_id: conversationId,
          ...(placementToken ? { placement_token: placementToken } : {}),
          error,
          ...(contextTooLarge ? { context_too_large: contextTooLarge } : {}),
          api_token: this.apiToken,
        }
      );
    } catch (err) {
      // Unrecorded, the row stays "preparing" and the heartbeat re-issues the spawn forever.
      throw new Error(`placement failure not recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Claim a conversation for this device on a successful start: stamps
   * owner_device_id and clears any stale session_error (e.g. a "clone it first"
   * refusal another device wrote when it lacked the checkout).
   */
  async claimSession(conversationId: string): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate(
        "devices:claimConversation" as any,
        {
          conversation_id: conversationId,
          device_id: deviceId(),
          api_token: this.apiToken,
        }
      );
    } catch {}
  }

  /** The Codex account a pane just launched under. Codex binds its login at
   * process start, so this is the only durable record of which account a live
   * session is spending — the web compares it against the machine's current
   * login to name the panes a switch left behind (ct-49528). Undefined clears
   * the record: an unattributed pane must not read as stale. */
  async recordCodexAccount(conversationId: string, account: string | undefined): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate("accountSwitch:recordCodexAccount" as any, {
        conversation_id: conversationId,
        api_token: this.apiToken,
        ...(account ? { codex_account: account } : {}),
      });
    } catch {}
  }

  /** The per-session account a RESUME must source, resolved by the server
   * (accountSwitch.pinForResume): the row's pin, unless the session is
   * parked on a limit/auth banner under a pin this device would not
   * continue on — then the server rewrites the row and answers with the
   * corrected pin. Falls back to the raw row read when the call fails, so an
   * old server or a blip never blocks a resume. */
  async pinForResume(conversationId: string): Promise<{ cc_account: string | null; cc_account_auto?: boolean; cc_pin_fixed?: boolean } | null> {
    if (!this.apiToken) return null;
    try {
      const res = await this.mutate("accountSwitch:pinForResume" as any, {
        conversation_id: conversationId,
        device_id: deviceId(),
        api_token: this.apiToken,
      });
      // `cc_account_auto`: the machine chose this pin, so a launch may move off
      // it when its account is spent (chooseLaunchAccount). An old server omits it.
      return res && typeof res === "object"
        ? { cc_account: (res as any).cc_account ?? null, ...((res as any).cc_account_auto === true ? { cc_account_auto: true } : {}), ...((res as any).cc_pin_fixed === true ? { cc_pin_fixed: true } : {}) }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Atomic pre-spawn ownership claim. Returns { won: false } if another LIVE
   * device already owns this conversation, so the caller skips spawning — the
   * tie-break that stops two daemons both starting a broadcast start_session.
   * Fail-open: on any transient error we return won:true rather than block.
   */
  async claimConversationForStart(conversationId: string): Promise<{ won: boolean; owner?: string }> {
    if (!this.apiToken) return { won: true };
    try {
      const res = await this.mutate(
        "devices:claimConversationForStart" as any,
        {
          conversation_id: conversationId,
          device_id: deviceId(),
          api_token: this.apiToken,
        }
      );
      return (res as { won: boolean; owner?: string }) ?? { won: true };
    } catch {
      return { won: true };
    }
  }

  /** What a session started straight on this host began from (freshStart.ts). */
  async reportStartBase(conversationId: string | undefined, commandId: string, base: import("./freshStart.js").StartBase): Promise<void> {
    if (this.apiToken && conversationId) await this.mutate("cloud:reportStartBase" as any, { ...base, conversation_id: conversationId, command_id: commandId, api_token: this.apiToken }).catch(() => {});
  }

  /** `sessionId`: the copy that ended. The server ignores an older one, while a newer copy of the conversation goes on. */
  async markSessionCompleted(conversationId: string, sessionId?: string): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate(
        "conversations:markSessionCompleted" as any,
        {
          conversation_id: conversationId,
          ...(sessionId ? { session_id: sessionId } : {}),
          api_token: this.apiToken,
        }
      );
    } catch {}
  }

  /** A session moved here cannot be brought up: it goes back to the machine it left, if that is up. Its name, or null. */
  async handBackMove(conversationId: string, commandId: string): Promise<string | null> {
    const res = await this.mutate("sessionArrival:handBack" as any, { conversation_id: conversationId, device_id: deviceId(), command_id: commandId, api_token: this.apiToken }).catch(() => null);
    return (res as any)?.handed_back ? (res as any).to ?? "the machine it left" : null;
  }

  async markSessionActive(conversationId: string): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate(
        "conversations:markSessionActive" as any,
        {
          conversation_id: conversationId,
          api_token: this.apiToken,
        }
      );
    } catch {}
  }

  // hibernatedAt: a number stamps the park, null clears it, undefined leaves the
  // field alone — so a resume can undo the park in the same write that reports
  // the session is back.
  // `settle` carries the facts about the SETTLE itself rather than the status:
  // whether it is a session boundary (a resume / clear / manual compact, no
  // turn behind it) and when the lead turn ended. Both are what let the server
  // tell a real completion from a lifecycle event (ct-49533).
  // status undefined: a park clear that keeps the server's status (statusForStatuslessWake).
  async updateSessionAgentStatus(conversationId: string, status: AgentStatus | undefined, clientTs?: number, permissionMode?: string, openTasks?: OpenTaskReport[], presumed?: boolean, hibernatedAt?: number | null, settle?: { sessionBoundary?: boolean; turnCompletedAt?: number; sessionId?: string }): Promise<boolean> {
    if (!this.apiToken) return false;
    try {
      const result = await this.mutate(
        "managedSessions:updateAgentStatus" as any,
        {
          conversation_id: conversationId,
          ...(status ? { agent_status: status } : {}),
          client_ts: clientTs || Date.now(),
          api_token: this.apiToken,
          ...(permissionMode ? { permission_mode: permissionMode } : {}),
          ...(openTasks ? { open_tasks: openTasks } : {}),
          // The daemon's own post-injection presumption — painted so the session
          // reads live at once; agent status never proves delivery of a row.
          ...(presumed ? { presumed: true } : {}),
          ...(hibernatedAt !== undefined ? { hibernated_at: hibernatedAt } : {}),
          ...(settle?.sessionBoundary ? { session_boundary: true } : {}),
          ...(status === "stopped" && settle?.sessionId ? { session_id: settle.sessionId } : {}),
          ...(settle?.turnCompletedAt !== undefined ? { turn_completed_at: settle.turnCompletedAt } : {}),
        }
      );
      return result?.applied === true;
    } catch { return false; }
  }

  async listManagedSessions(): Promise<Array<{
    session_id: string;
    conversation_id?: string;
    tmux_session?: string;
    agent_pid?: number;
    last_metrics_at?: number;
  }> | null> {
    try {
      return await this.client.query("managedSessions:listManagedSessionsForDaemon" as any, {
        api_token: this.apiToken,
      });
    } catch {
      return null;
    }
  }

  async checkManagedSession(conversationId: string): Promise<{ managed: boolean; session_id?: string; pid?: number; permission_mode?: string } | null> {
    try {
      // A resume waits on this: a half-open connection must not hold it.
      return await withTimeout(this.client.query("managedSessions:isSessionManaged" as any, {
        conversation_id: conversationId,
        api_token: this.apiToken,
      }), 5_000, "isSessionManaged");
    } catch {
      return null;
    }
  }

  async createPermissionRequest(params: {
    conversation_id: string;
    session_id: string;
    tool_name: string;
    arguments_preview: string;
    suggestions?: unknown[];
    rule_request?: PermissionRuleRequest;
  } & PermissionSource): Promise<string> {
    await whenVaultSettled();
    return this.guarded(async () => {
      const base = {
        conversation_id: params.conversation_id,
        session_id: params.session_id,
        tool_name: params.tool_name,
        arguments_preview: redactSecrets(params.arguments_preview),
        api_token: this.apiToken,
      };
      const create = (args: Record<string, unknown>) => this.mutate("permissions:createPermissionRequest" as any, args);
      const kept = keepableTerms(params.rule_request, params.suggestions);
      const bounded = kept.rule && (await ruleBounds()).boundedRuleRequest(kept.rule);
      const extras = {
        ...(kept.suggestions?.length && { suggestions: kept.suggestions }),
        ...(params.subagent_type && { subagent_type: params.subagent_type }),
        ...(params.subagent_conversation_id && { subagent_conversation_id: params.subagent_conversation_id }),
        ...(params.safety_check && { safety_check: true }),
        ...(params.intent && { intent: redactSecrets(params.intent) }),
        ...(params.removals?.length && { removals: redactSecretsDeep(params.removals) }),
        ...(bounded && { rule_request: bounded }),
      };
      if (Object.keys(extras).length === 0) return (await create(base)) as string;
      try {
        return (await create({ ...base, ...extras })) as string;
      } catch (err) {
        // A server older than this CLI refuses the fields and the whole call;
        // the card still works without the "Always allow" rules and the source.
        if (!argumentValidationProblem(err)) throw err;
        return (await create(base)) as string;
      }
    });
  }

  /** How codecast's rules settle a call before a card (permissionRules.check).
   *  Throws when the server cannot answer, which the caller reads as "ask". */
  async checkPermission(conversationId: string, request: PermissionRuleRequest): Promise<{
    action: "allow" | "deny" | "ask";
    reason?: "rule" | "unattended";
    message?: string;
  }> {
    const { boundedRuleRequest } = await ruleBounds();
    return this.guarded(async () => (await this.client.query("permissionRules:check" as any, {
      conversation_id: conversationId,
      request: boundedRuleRequest(request),
      api_token: this.apiToken,
    })) as any);
  }

  async cancelPermissionRequest(permissionId: string): Promise<boolean> {
    return this.guarded(async () => {
      const ok = await this.mutate(
        "permissions:cancelPermissionRequest" as any,
        {
          permission_id: permissionId,
          api_token: this.apiToken,
        }
      );
      return Boolean(ok);
    });
  }

  async cancelPendingPermissions(sessionId: string, createdBefore?: number): Promise<number> {
    return this.guarded(async () => {
      const cancelled = await this.mutate(
        "permissions:cancelPendingPermissions" as any,
        {
          session_id: sessionId,
          ...(createdBefore !== undefined && { created_before: createdBefore }),
          api_token: this.apiToken,
        }
      );
      return Number(cancelled) || 0;
    });
  }

  async getPermissionDecision(sessionId: string, permissionId?: string): Promise<{
    _id: string;
    status: "approved" | "denied" | "cancelled";
    resolved_at?: number;
    tool_name: string;
    deny_message?: string;
    remember?: boolean;
  } | null> {
    return this.guarded(async () => {
      const decision = await this.client.query(
        "permissions:getPermissionDecision" as any,
        {
          session_id: sessionId,
          ...(permissionId ? { permission_id: permissionId } : {}),
          api_token: this.apiToken,
        }
      );
      return decision as any;
    });
  }

  async getMinCliVersion(): Promise<string | null> {
    try {
      // The token makes it this user's floor: the global one raised by their
      // teams' floors (systemConfig.effectiveMinCliVersion).
      const version = await this.client.query(
        "systemConfig:getMinCliVersion" as any,
        { api_token: this.apiToken }
      );
      return version as string | null;
    } catch {
      return null;
    }
  }

  async getMinDesktopVersion(): Promise<string | null> {
    try {
      const version = await this.client.query(
        "systemConfig:getMinDesktopVersion" as any,
        {}
      );
      return version as string | null;
    } catch {
      return null;
    }
  }

  async createSessionNotification(params: {
    conversation_id: string;
    type: "session_idle" | "permission_request" | "session_error";
    title: string;
    message: string;
  }): Promise<void> {
    if (!this.apiToken) return;
    try {
      await this.mutate(
        "notifications:createSessionNotification" as any,
        {
          api_token: this.apiToken,
          conversation_id: params.conversation_id,
          type: params.type,
          title: params.title,
          message: vaultSettled() ? redactSecrets(params.message) : "Open the session to see it.",
        }
      );
    } catch {
      // Best-effort notification
    }
  }

  async getMessageCountsForReconciliation(
    sessionIds: string[],
    conversationIdHints: Array<{ session_id: string; conversation_id: string }> = []
  ): Promise<Array<{
    session_id: string;
    conversation_id: string;
    message_count: number;
    updated_at: number;
    refused?: "deleted" | "moved";
  }>> {
    if (!this.apiToken || sessionIds.length === 0) {
      return [];
    }
    return this.guarded(async () => {
      const result = await this.client.query(
        "conversations:getMessageCountsForReconciliation" as any,
        {
          session_ids: sessionIds,
          conversation_id_hints: conversationIdHints.length > 0 ? conversationIdHints : undefined,
          api_token: this.apiToken,
        }
      );
      return result as Array<{
        session_id: string;
        conversation_id: string;
        message_count: number;
        updated_at: number;
        refused?: "deleted" | "moved";
      }>;
    });
  }

  // --- Agent Tasks ---

  /** Throws when the backend does not answer, so a failed read is never mistaken for an empty queue. */
  async getDueTasks(limit?: number): Promise<any[]> {
    if (!this.apiToken) return [];
    const result = await this.client.query(
      "agentTasks:getDueTasks" as any,
      { api_token: this.apiToken, limit, ...TRIGGER_DAEMON_ABILITIES }
    );
    return (result as any[]) || [];
  }

  /** null when the server refuses the claim; throws when it does not answer (the claim may have landed). */
  async claimTask(taskId: string, daemonId: string, requireWatch = false): Promise<any> {
    if (!this.apiToken) return null;
    return await this.mutate(
      "agentTasks:claimTask" as any,
      // device_id: a trigger moved to another machine since the poll is left due for that one.
      { api_token: this.apiToken, task_id: taskId, daemon_id: daemonId, device_id: deviceId(), ...TRIGGER_DAEMON_ABILITIES, delivery_protocol: "claim-v1", ...(requireWatch ? { require_watch: true } : {}) }
    );
  }

  /** `cast trigger add --as`: the definition a spawned run launches as. Null means it no longer exists. A read that
   *  fails throws: the answer decides what the run may do (a read-only mode lives in it), so no guess stands in. */
  async resolveAgentDefinition(name: string): Promise<any | null> {
    if (!this.apiToken) throw new Error("not signed in");
    return await this.client.query("agentDefinitions:resolve" as any, { api_token: this.apiToken, name });
  }

  /** Gives back firings this daemon claimed and never started. Throws when the backend does not answer. */
  async handBackFirings(firings: Array<{ task_id: string; claimed_at?: number }>, daemonId: string): Promise<number> {
    if (!this.apiToken) return 0;
    return await this.mutate("agentTasks:handBackFirings" as any, { api_token: this.apiToken, daemon_id: daemonId, firings });
  }

  async renewTaskLease(taskId: string, daemonId: string): Promise<boolean | null> {
    if (!this.apiToken) return null;
    try {
      const result = await this.mutate(
        "agentTasks:renewLease" as any,
        { api_token: this.apiToken, task_id: taskId, daemon_id: daemonId }
      );
      return result as boolean;
    } catch {
      return null;
    }
  }

  async completeTaskRun(taskId: string, daemonId: string, summary?: string, conversationId?: string, runSessionUuid?: string, firingGeneration?: number): Promise<boolean> {
    if (!this.apiToken) return false;
    try {
      const result = await this.mutate(
        "agentTasks:completeTaskRun" as any,
        {
          api_token: this.apiToken,
          task_id: taskId,
          daemon_id: daemonId,
          summary,
          conversation_id: conversationId,
          run_session_uuid: runSessionUuid,
          ...(firingGeneration !== undefined ? { firing_generation: firingGeneration } : {}),
        }
      );
      return result as boolean;
    } catch {
      return false;
    }
  }

  async failTaskRun(taskId: string, daemonId: string, error?: string, runSessionUuid?: string, firingGeneration?: number): Promise<boolean> {
    if (!this.apiToken) return false;
    try {
      const result = await this.mutate(
        "agentTasks:failTaskRun" as any,
        { api_token: this.apiToken, task_id: taskId, daemon_id: daemonId, error, run_session_uuid: runSessionUuid, ...(firingGeneration !== undefined ? { firing_generation: firingGeneration } : {}) }
      );
      return result as boolean;
    } catch {
      return false;
    }
  }

  // Record a firing the `--precheck` gate refused: no agent ran, so there is no
  // conversation for webListRuns to project a run from and the skip row IS the
  // run record. Re-arms the trigger on its normal cadence server-side.
  async skipTaskRun(
    taskId: string,
    daemonId: string,
    result: TriggerPrecheckResult,
    reason: string,
    source: TriggerFiringSource,
    /** A `changes` or `state` precheck's state to keep; absent keeps the stored one. */
    precheckState?: string,
    precheckMode?: string,
  ): Promise<boolean> {
    if (!this.apiToken) return false;
    // Throws when the backend does not answer, so the caller can retry before the lease lapses.
    const ok = await this.mutate(
      "agentTasks:skipTaskRun" as any,
      {
        api_token: this.apiToken,
        task_id: taskId,
        daemon_id: daemonId,
        command: result.command,
        exit_code: result.exitCode,
        timed_out: result.timedOut,
        duration_ms: result.durationMs,
        output: result.output,
        reason,
        source,
        ...(precheckState !== undefined ? { precheck_state: precheckState, precheck_mode: precheckMode } : {}),
      }
    );
    return ok as boolean;
  }

  /** A `changes` or `state` precheck woke this firing: keep its state and
   *  the message its run carries, before the run starts. */
  async passTaskPrecheck(taskId: string, daemonId: string, gate: { command: string; mode: string }, state: string | undefined, message: string | undefined): Promise<boolean> {
    if (!this.apiToken) return false;
    try {
      return (await this.mutate("agentTasks:passTaskPrecheck" as any, {
        api_token: this.apiToken,
        task_id: taskId,
        daemon_id: daemonId,
        command: gate.command,
        precheck_mode: gate.mode,
        ...(state !== undefined ? { precheck_state: state } : {}),
        ...(message !== undefined ? { message } : {}),
      })) as boolean;
    } catch {
      return false;
    }
  }

  // Stamp agent_task_id on a spawned run's conversation (and fold the previous
  // completed run of a repeating spawn schedule). { retry: true } means the
  // run's conversation hasn't synced yet — call again shortly.
  async linkRunConversation(taskId: string, runSessionUuid: string): Promise<{ linked: boolean; retry: boolean }> {
    if (!this.apiToken) return { linked: false, retry: false };
    try {
      const result = await this.mutate(
        "agentTasks:linkRunConversation" as any,
        { api_token: this.apiToken, task_id: taskId, run_session_uuid: runSessionUuid }
      );
      return result as { linked: boolean; retry: boolean };
    } catch {
      // Unknown mutation (older deployed backend) or transient failure — the
      // completeTaskRun backfill still stamps the link at run end.
      return { linked: false, retry: false };
    }
  }
}
