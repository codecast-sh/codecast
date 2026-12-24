/**
 * Requester (cloud / shared Linux host) side of the cross-device peer browser
 * bridge:
 *
 *   1. `tryPeerBrowserLink`: if this machine is on a running Tailscale tailnet
 *      and the same user has an eligible online desktop on the same Tailscale
 *      user with a connected Chrome extension, opens a direct Tailscale proxy
 *      link (raw token stays local; only sha256 crosses Convex) and caches it
 *      under `~/.codecast/browser/peer-links/<device>.json` (25-minute TTL).
 *   2. `tryPeerBrowserExec`: when neither SSH nor same-user Tailscale connects
 *      the two machines, runs the strictly validated `cast browser` verb on the
 *      user's eligible online Mac/laptop via `peer_browser_exec`, materializes
 *      any returned screenshots locally, and returns stdout/stderr/exit code.
 *
 * Safety invariants:
 * - Once `requestPeerBrowserExec` queues a row on the server, a timeout or
 *   error returns `queued_failed` (and cancels any unclaimed row). The caller
 *   MUST NOT silently re-run the same verb locally in the host's own Chrome.
 * - Shared team hosts are refused by default until the person explicitly opts
 *   that device in on their desktop (`cast browser extension peer allow <id>`).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { browserHome } from "../browser/profile.js";
import { hostHasNoHumanChrome } from "../browser/bridge/real.js";
import { isCloudBrowserHost } from "../browser/hostScreen.js";
import { fmt } from "../colors.js";
import { ownUserId, PEER_LINKS_DIR, type LaptopLink, type LinkVerdict } from "../browser/bridge/laptopLink.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { localTailnetAsync, selfTailnet } from "../cloud/tailnet.js";
import { verifyOwnerPeer } from "./identity.js";
import { awaitCommandOutcome } from "../cloud/askLaptop.js";
import { deviceId } from "../remote/device.js";
import { defaultConfigDir, readSharedConfig } from "../config/sharedConfig.js";
import { convexClient } from "../remote/cli.js";
import { defaultShotPath } from "../browser/shotFile.js";
import { secureTempFile, TEMP_FILE_MODE } from "../tempFiles.js";
import { PEER_BROWSER_SAFE_VERBS, validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { askToRun, RUN_ON_LAPTOP } from "@codecast/shared/contracts/commandRun";
import type { RelayedShotImage } from "./browserExec.js";

const PEER_LINK_TTL_MS = 25 * 60 * 1000;
const PEER_LINK_WAIT_MS = 10_000;
const PEER_EXEC_WAIT_MS = 130_000;
const DIRECT_NEG_CACHE_MS = 60 * 1000;
const NO_DESKTOP_NEG_CACHE_MS = 30 * 1000;
const APPROVAL_NEG_CACHE_MS = 60 * 1000;
const APPROVAL_HINT_DEDUP_MS = 10 * 60 * 1000;
const PEER_SESSION_STICKY_TTL_MS = 2 * 60 * 60 * 1000;

function directNegCachePath(): string {
  return path.join(browserHome(), "peer-direct-unavailable.json");
}

function noDesktopNegCachePath(): string {
  return path.join(browserHome(), "peer-desktop-unavailable.json");
}

function approvalNegCachePath(): string {
  return path.join(browserHome(), "peer-approval-needed.json");
}

function approvalHintedPath(): string {
  return path.join(browserHome(), "peer-approval-hinted.json");
}

function isNegCached(file: string, ttlMs: number, selector?: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as { at?: number; selector?: string };
    return typeof raw.at === "number" && Date.now() - raw.at < ttlMs && (raw.selector ?? "") === (selector ?? "");
  } catch {
    return false;
  }
}

function readApprovalNegCache(file = approvalNegCachePath(), ttlMs = APPROVAL_NEG_CACHE_MS): PeerApprovalPrompt | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as { at?: number; device_id?: string; label?: string };
    if (typeof raw.at !== "number" || Date.now() - raw.at >= ttlMs) return null;
    if (typeof raw.device_id !== "string" || typeof raw.label !== "string") return null;
    return { device_id: raw.device_id, label: raw.label };
  } catch {
    return null;
  }
}

function recordNegCache(file: string, selector?: string, extra: Record<string, unknown> = {}): void {
  try {
    fs.mkdirSync(browserHome(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), selector: selector ?? "", ...extra }), { mode: 0o600 });
  } catch { /* advisory */ }
}

export type PeerSessionSticky =
  | { mode: "relay"; laptop: string; device?: string; at: number }
  | { mode: "host"; at: number };

export interface PeerSessionStickyStore {
  read(sessionKey: string): PeerSessionSticky | null;
  write(sessionKey: string, info: PeerSessionSticky): void;
  clear(sessionKey: string): void;
}

function stickyFileFor(sessionKey: string, home = browserHome()): string {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
  return path.join(home, "peer-sessions", `${hash}.json`);
}

export function filePeerSessionStickyStore(home = browserHome(), now = Date.now): PeerSessionStickyStore {
  return {
    read(sessionKey: string): PeerSessionSticky | null {
      try {
        const raw = JSON.parse(fs.readFileSync(stickyFileFor(sessionKey, home), "utf-8")) as {
          mode?: string;
          laptop?: string;
          device?: string;
          at?: number;
        };
        if (typeof raw.at !== "number" || now() - raw.at > PEER_SESSION_STICKY_TTL_MS) return null;
        if (raw.mode === "host") return { mode: "host", at: raw.at };
        if (typeof raw.laptop === "string") {
          return { mode: "relay", laptop: raw.laptop, ...(typeof raw.device === "string" ? { device: raw.device } : {}), at: raw.at };
        }
        return null;
      } catch {
        return null;
      }
    },
    write(sessionKey: string, info: PeerSessionSticky): void {
      try {
        const file = stickyFileFor(sessionKey, home);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
      } catch { /* advisory */ }
    },
    clear(sessionKey: string): void {
      try { fs.rmSync(stickyFileFor(sessionKey, home), { force: true }); } catch { /* ignore */ }
    },
  };
}

export interface ApprovalHintTracker {
  claim(sessionKey: string, desktopDeviceId: string): boolean;
}

export function fileApprovalHintTracker(file = approvalHintedPath(), now = Date.now): ApprovalHintTracker {
  return {
    claim(sessionKey: string, desktopDeviceId: string): boolean {
      const key = `${sessionKey || "default"}:${desktopDeviceId}`;
      let entries: Record<string, number> = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
        if (parsed && typeof parsed === "object") entries = parsed as Record<string, number>;
      } catch { /* fresh */ }
      const ts = now();
      if (typeof entries[key] === "number" && ts - entries[key]! < APPROVAL_HINT_DEDUP_MS) {
        return false;
      }
      // Prune expired entries while recording this session's first notice.
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === "number" && ts - v < APPROVAL_HINT_DEDUP_MS) next[k] = v;
      }
      next[key] = ts;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
      } catch { /* advisory */ }
      return true;
    },
  };
}

/** True when this process has a logged-in Codecast config and peer relay is enabled. */
export function peerBrowserEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CAST_BROWSER_NO_PEER_RELAY === "1") return false;
  const cfg = readSharedConfig(defaultConfigDir());
  return !!(cfg.auth_token && cfg.convex_url);
}

/** Save a verified direct Tailscale peer link so subsequent `cast browser` commands reuse it with zero Convex round-trip. */
export function writePeerLinkFile(link: LaptopLink, home = browserHome()): void {
  const dir = path.join(home, PEER_LINKS_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = (link.device || link.hostId).replace(/[^A-Za-z0-9_-]/g, "_");
  const file = path.join(dir, `${name}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(link, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Write screenshots returned by `peer_browser_exec` into this machine's own
 * 0700 shots scratch dir and rewrite their Mac paths in `stdout` so both the
 * agent and `inlineImage.ts` resolve real local files.
 */
export function materializeRelayedImages(
  stdout: string,
  images: readonly RelayedShotImage[] | undefined,
  nextPath: (ext: "png" | "jpg") => string = defaultShotPath,
): string {
  if (!images?.length || !stdout) return stdout;
  let rewritten = stdout;
  for (const img of images) {
    if (!img || typeof img.remotePath !== "string" || typeof img.dataBase64 !== "string") continue;
    const ext: "png" | "jpg" = img.ext === "jpg" ? "jpg" : "png";
    try {
      const bytes = Buffer.from(img.dataBase64, "base64");
      if (!bytes.length) continue;
      const localPath = nextPath(ext);
      fs.mkdirSync(path.dirname(localPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(localPath, bytes, { mode: TEMP_FILE_MODE });
      secureTempFile(localPath);
      rewritten = rewritten.split(img.remotePath).join(localPath);
    } catch { /* best-effort */ }
  }
  return rewritten;
}

export interface PeerApprovalPrompt {
  device_id: string;
  label: string;
}

export type PeerLinkAttempt =
  | { mode: "direct"; link: LaptopLink }
  | { mode: "relay"; deviceId?: string; label?: string; reason?: string }
  | { mode: "none"; reason: string; offlineMatch?: string; needsApproval?: PeerApprovalPrompt };

/**
 * Try to establish a direct Tailscale peer link to one of the user's online
 * desktops. Fast-paths to `{ mode: "relay" }` when this box is not on
 * Tailscale or recently learned that no peer shares its Tailscale user, and
 * fast-paths to `{ mode: "none" }` during the 30s no-desktop cache on bare calls.
 */
export async function tryPeerBrowserLink(opts: {
  selector?: string;
  conversationId?: string;
} = {}): Promise<PeerLinkAttempt> {
  if (!peerBrowserEnabled()) return { mode: "none", reason: "peer browser relay disabled or not signed in" };
  if (!opts.selector) {
    const cachedApproval = readApprovalNegCache();
    if (cachedApproval) {
      return {
        mode: "none",
        reason: `${cachedApproval.label} has not opted this shared host in to drive its Chrome`,
        needsApproval: cachedApproval,
      };
    }
    if (isNegCached(noDesktopNegCachePath(), NO_DESKTOP_NEG_CACHE_MS, "")) {
      return { mode: "none", reason: "no eligible online desktop recently found" };
    }
  }
  if (isNegCached(directNegCachePath(), DIRECT_NEG_CACHE_MS, opts.selector)) {
    return { mode: "relay", reason: "direct tailnet recently unavailable" };
  }

  const status = await localTailnetAsync();
  const self = selfTailnet(status);
  if (!self) return { mode: "relay", reason: "this machine is not on a running Tailscale tailnet" };

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashHostToken(token);
  let client: any, apiToken: string, api: any;
  try {
    ({ client, token: apiToken, api } = await convexClient());
  } catch {
    return { mode: "none", reason: "could not connect to Codecast server" };
  }

  let asked: any;
  try {
    asked = await client.mutation(api.cloud.requestPeerBrowserLink, {
      api_token: apiToken,
      device_id: deviceId(),
      token_hash: tokenHash,
      tailnet: { ip: self.ip, name: self.name },
      ...(opts.selector ? { selector: opts.selector } : {}),
      ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    });
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (/Could not find public function/i.test(msg)) return { mode: "none", reason: "server predates peer browser links" };
    return { mode: "none", reason: msg };
  }

  if (!asked?.ok) {
    if (asked?.relay_available) {
      recordNegCache(directNegCachePath(), opts.selector);
      return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: asked.reason };
    }
    if (!opts.selector) {
      if (asked?.needs_approval) {
        recordNegCache(approvalNegCachePath(), "", {
          device_id: asked.needs_approval.device_id,
          label: asked.needs_approval.label,
        });
      } else {
        recordNegCache(noDesktopNegCachePath(), "");
      }
    }
    return {
      mode: "none",
      reason: asked?.reason ?? "no online Mac/laptop has Chrome connected",
      ...(asked?.offline_match ? { offlineMatch: asked.offline_match } : {}),
      ...(asked?.needs_approval ? { needsApproval: asked.needs_approval } : {}),
    };
  }

  const row = await awaitCommandOutcome(
    (id) => client.query(api.cloud.commandOutcome, { api_token: apiToken, command_id: id }),
    asked.command_id,
    Date.now() + PEER_LINK_WAIT_MS,
    { pollMs: 400 },
  );
  if (!row || row.error) {
    recordNegCache(directNegCachePath(), opts.selector);
    return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: row?.error ?? "peer link timed out" };
  }

  let parsed: any = {};
  try { parsed = JSON.parse(row.result ?? "{}"); } catch { /* bad json */ }
  if (!parsed.ok) {
    recordNegCache(directNegCachePath(), opts.selector);
    return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: parsed.reason ?? "direct link unavailable" };
  }

  // Mutual Tailscale identity verification before presenting the token.
  const check = verifyOwnerPeer(status, { ip: parsed.ip, name: parsed.name });
  if (!check.ok) {
    recordNegCache(directNegCachePath(), opts.selector);
    return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: check.reason };
  }

  const owner = ownUserId();
  const link: LaptopLink = {
    v: 1,
    host: parsed.ip,
    port: parsed.port,
    token,
    hostId: parsed.host_id,
    laptop: parsed.laptop || asked.label || "Mac",
    device: parsed.device || asked.device_id,
    linkedAt: Date.now(),
    expiresAt: Date.now() + PEER_LINK_TTL_MS,
    ...(owner ? { owner } : {}),
  };
  writePeerLinkFile(link);
  return { mode: "direct", link };
}

export type PeerExecAttempt =
  | { mode: "executed"; code: number; stdout: string; stderr: string; laptop: string; device: string }
  | { mode: "queued_failed"; reason: string; mayHaveRun: boolean; laptop: string }
  | { mode: "not_queued"; reason: string; offlineMatch?: string; needsApproval?: PeerApprovalPrompt };

/**
 * Execute a validated `cast browser` command on one of the user's eligible
 * online desktops over Convex `daemon_commands`.
 *
 * Once a command row is queued, any timeout or desktop error returns
 * `queued_failed` (cancelling unclaimed rows on timeout) so the caller NEVER
 * runs the same action a second time in the host's own Chrome.
 */
export async function tryPeerBrowserExec(opts: {
  argv: string[];
  selector?: string;
  conversationId?: string;
  sessionKey?: string;
}): Promise<PeerExecAttempt> {
  if (!peerBrowserEnabled()) return { mode: "not_queued", reason: "peer browser relay disabled or not signed in" };
  if (!opts.selector) {
    const cachedApproval = readApprovalNegCache();
    if (cachedApproval) {
      return {
        mode: "not_queued",
        reason: `${cachedApproval.label} has not opted this shared host in to drive its Chrome`,
        needsApproval: cachedApproval,
      };
    }
    if (isNegCached(noDesktopNegCachePath(), NO_DESKTOP_NEG_CACHE_MS, "")) {
      return { mode: "not_queued", reason: "no eligible online desktop recently found" };
    }
  }
  let client: any, apiToken: string, api: any;
  try {
    ({ client, token: apiToken, api } = await convexClient());
  } catch {
    return { mode: "not_queued", reason: "could not connect to Codecast server" };
  }

  let asked: any;
  try {
    asked = await client.mutation(api.cloud.requestPeerBrowserExec, {
      api_token: apiToken,
      device_id: deviceId(),
      argv: opts.argv,
      ...(opts.selector ? { selector: opts.selector } : {}),
      ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
      ...(opts.sessionKey ? { session_key: opts.sessionKey } : {}),
    });
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (/Could not find public function/i.test(msg)) return { mode: "not_queued", reason: "server predates peer browser relay" };
    return { mode: "not_queued", reason: msg };
  }

  if (!asked?.ok) {
    if (!opts.selector) {
      if (asked?.needs_approval) {
        recordNegCache(approvalNegCachePath(), "", {
          device_id: asked.needs_approval.device_id,
          label: asked.needs_approval.label,
        });
      } else {
        recordNegCache(noDesktopNegCachePath(), "");
      }
    }
    return {
      mode: "not_queued",
      reason: asked?.reason ?? "no online Mac/laptop has Chrome connected",
      ...(asked?.offline_match ? { offlineMatch: asked.offline_match } : {}),
      ...(asked?.needs_approval ? { needsApproval: asked.needs_approval } : {}),
    };
  }

  const laptop = asked.label || "desktop";
  const row = await awaitCommandOutcome(
    (id) => client.query(api.cloud.commandOutcome, { api_token: apiToken, command_id: id }),
    asked.command_id,
    Date.now() + PEER_EXEC_WAIT_MS,
    { pollMs: 500 },
  );
  if (!row) {
    let mayHaveRun = true;
    try {
      const cancel = await client.mutation(api.cloud.cancelPeerBrowserExec, {
        api_token: apiToken,
        command_id: asked.command_id,
      });
      if (cancel?.cancelled && cancel.already_claimed === false) mayHaveRun = false;
    } catch { /* keep conservative mayHaveRun = true */ }
    return {
      mode: "queued_failed",
      laptop,
      mayHaveRun,
      reason: mayHaveRun
        ? `${laptop} did not answer within ${Math.round(PEER_EXEC_WAIT_MS / 1000)}s; the browser command may have already run in ${laptop}'s Chrome — inspect the tab before retrying`
        : `${laptop} did not answer within ${Math.round(PEER_EXEC_WAIT_MS / 1000)}s and the queued browser command was cancelled before it ran`,
    };
  }
  if (row.error) {
    return { mode: "queued_failed", laptop, mayHaveRun: false, reason: row.error };
  }
  let parsed: any = {};
  try { parsed = JSON.parse(row.result ?? "{}"); } catch { /* bad json */ }
  const rawStdout = typeof parsed.stdout === "string" ? parsed.stdout : "";
  const stdout = materializeRelayedImages(rawStdout, Array.isArray(parsed.images) ? parsed.images : undefined);
  return {
    mode: "executed",
    code: typeof parsed.code === "number" ? parsed.code : parsed.ok ? 0 : 1,
    stdout,
    stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
    laptop: parsed.laptop || laptop,
    device: parsed.device || asked.device_id,
  };
}

/** One-click approval hint/card when a shared team host has not been opted in on the person's desktop. */
export function sharedHostPeerApprovalHint(desktopLabel: string, selfDeviceId = deviceId()): string {
  const cmd = `cast browser extension peer allow ${selfDeviceId}`;
  return `${desktopLabel} has not opted this shared host in to drive its Chrome. Ask your person with a Yes card: ${askToRun(`Let this shared host (${selfDeviceId.slice(0, 8)}) drive ${desktopLabel}'s Chrome?`, cmd, RUN_ON_LAPTOP)}`;
}

/** Write `text` to a stream and wait for it to drain before returning (prevents `process.exit` from truncating large piped outputs). */
export async function writeStreamAll(stream: NodeJS.WritableStream, text: string): Promise<void> {
  if (!text) return;
  await new Promise<void>((resolve) => {
    stream.write(text, () => resolve());
  });
}

/** Strip `--on <target>` / `--on=<target>` from raw argv after `browser`/`br`
 * so the remaining args can be validated and forwarded cleanly to a peer desktop.
 */
export function stripOnFlag(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--on") { i++; continue; }
    if (a.startsWith("--on=")) continue;
    out.push(a);
  }
  return out;
}

/** Extract the raw tokens following `browser` or `br` from `process.argv`. */
export function rawBrowserArgv(processArgv: readonly string[] = process.argv): string[] {
  const idx = processArgv.findIndex((a, i) => i >= 2 && (a === "browser" || a === "br"));
  return idx >= 0 ? stripOnFlag(processArgv.slice(idx + 1)) : [];
}

export type CloudBrowserRouteOutcome =
  | { action: "continue"; choice: LinkVerdict | null; notice?: string }
  | { action: "relayed"; code: number; stdout: string; stderr: string; laptop: string }
  | { action: "error"; message: string };

export interface CloudBrowserRouteDeps {
  /** True on a cloud/shared host whose own Chrome is NOT a human-paired Chrome (`hostHasNoHumanChrome()`). */
  hostHasNoHumanChrome?: () => boolean;
  /** @deprecated Back-compat alias used when `hostHasNoHumanChrome` is omitted. */
  isCloudHost?: () => boolean;
  selectHostBrowser: (note?: (l: string) => void, on?: string) => Promise<LinkVerdict | null>;
  peerEnabled: () => boolean;
  tryPeerLink: typeof tryPeerBrowserLink;
  tryPeerExec: typeof tryPeerBrowserExec;
  rawArgv: () => string[];
  selfDeviceId?: () => string;
  stickySession?: PeerSessionStickyStore;
  approvalHintTracker?: ApprovalHintTracker;
  recordDirectUnavailable?: (selector?: string) => void;
}

const HOST_STICKY_SKIP_VERBS = new Set(["stop", "close", "status", "tabs"]);
/**
 * Verbs that act on a page or browser profile (cookies, files, tabs, logins)
 * and are NOT in `PEER_BROWSER_SAFE_VERBS`. A session already bound to a peer
 * relay must error on these instead of silently running them against the host's
 * own Chrome — while diagnostic/management commands (`extension`, `hosts`,
 * `audit`, `target`, `chrome`, `profiles`, `shots`, `pane`, `skills`, etc.)
 * still run locally without interruption.
 */
const PAGE_OR_PROFILE_UNSAFE_VERBS = new Set([
  "upload", "download", "cookies", "storage", "drag", "trace", "record", "raw",
  "grant", "login", "sync", "start", "subscribe",
]);

/**
 * Decide how a `cast browser` verb executes on a cloud or shared Linux host:
 *   1. Respect per-session sticky choice (`host` or `relay`) BEFORE selecting a
 *      live laptop link, and refresh it on every active verb so a session never
 *      silently switches browsers midway (even if another session opens a link
 *      or the session stays active past 2 hours).
 *   2. Existing SSH laptop link or cached Tailscale peer link (`selectHostBrowser`).
 *   3. Direct Tailscale peer link (`tryPeerLink`), falling through to relay if
 *      the newly opened direct link fails its local probe.
 *   4. Relayed peer exec (`tryPeerExec`) for validated page verbs.
 *   5. Host's own Chrome — ONLY when no remote command was queued, the session
 *      is NOT already bound to a peer relay browser, AND `--on` was not
 *      explicitly targeting a laptop.
 *
 * Gated on `hostHasNoHumanChrome()` so a Linux host where a person paired their
 * own Chrome keeps that Chrome as the default unless `--on <laptop>` is given.
 */
export async function resolveCloudBrowserRoute(
  opts: {
    verb: string;
    on: string | undefined;
    conversationId?: string;
    sessionKey?: string;
    noPeerRelay?: boolean;
  },
  deps: CloudBrowserRouteDeps,
): Promise<CloudBrowserRouteOutcome> {
  const sticky = deps.stickySession ?? filePeerSessionStickyStore();
  const hintTracker = deps.approvalHintTracker ?? fileApprovalHintTracker();
  const stickyKey = opts.sessionKey || opts.conversationId || undefined;
  const noHumanChrome = (deps.hostHasNoHumanChrome ?? deps.isCloudHost ?? hostHasNoHumanChrome)();
  const isClosingVerb = opts.verb === "stop" || opts.verb === "close";
  const peerAllowed = noHumanChrome || (opts.on !== undefined && opts.on !== "host" && (deps.isCloudHost?.() ?? isCloudBrowserHost()));

  const rememberHostIfNeeded = () => {
    if (!stickyKey) return;
    if (isClosingVerb) {
      sticky.clear(stickyKey);
    } else if (!HOST_STICKY_SKIP_VERBS.has(opts.verb) && PEER_BROWSER_SAFE_VERBS.has(opts.verb)) {
      sticky.write(stickyKey, { mode: "host", at: Date.now() });
    }
  };

  // Read sticky session choice BEFORE probing/selecting any laptop link so a
  // session that began on host Chrome (or on peer relay) never jumps to a
  // newly-opened direct link created by another session on the same box.
  const priorSticky = stickyKey && !opts.noPeerRelay ? sticky.read(stickyKey) : null;

  if (opts.on === "host") {
    try {
      const choice = await deps.selectHostBrowser(undefined, "host");
      if (stickyKey) {
        if (isClosingVerb) sticky.clear(stickyKey);
        else sticky.write(stickyKey, { mode: "host", at: Date.now() });
      }
      return { action: "continue", choice };
    } catch (err) {
      return { action: "error", message: (err as Error).message };
    }
  }

  // Session is pinned to host Chrome: force `selectHostBrowser(..., "host")`
  // even if a laptop link exists now, and refresh the timestamp on every verb.
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "host") {
    if (stickyKey) {
      if (isClosingVerb) sticky.clear(stickyKey);
      else sticky.write(stickyKey, { mode: "host", at: Date.now() });
    }
    try {
      const choice = await deps.selectHostBrowser(undefined, "host");
      return { action: "continue", choice };
    } catch (err) {
      return { action: "error", message: (err as Error).message };
    }
  }

  // Session is pinned to peer relay: keep it on relay (never silently migrate
  // to a direct link mid-session, since relay and direct link use different
  // session namespaces), while allowing non-page diagnostic commands locally.
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "relay") {
    const canRelayVerb = PEER_BROWSER_SAFE_VERBS.has(opts.verb);
    if (!canRelayVerb) {
      if (PAGE_OR_PROFILE_UNSAFE_VERBS.has(opts.verb)) {
        return {
          action: "error",
          message: `this session is driving ${priorSticky.laptop}'s Chrome via peer relay, and '${opts.verb}' cannot run over peer relay — run it on ${priorSticky.laptop} directly, or pass --on host to switch to this host's own Chrome`,
        };
      }
      // Diagnostic/management verbs (`extension`, `hosts`, `audit`, `target`, …) touch no page.
      return { action: "continue", choice: null };
    }
    if (!deps.peerEnabled()) {
      return {
        action: "error",
        message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is unavailable now — pass --on host to switch to this host's own Chrome`,
      };
    }
    const argv = deps.rawArgv();
    const valid = validatePeerBrowserArgv(argv);
    if (!valid.ok) {
      return {
        action: "error",
        message: `this session is driving ${priorSticky.laptop}'s Chrome via peer relay, and ${valid.reason} — pass --on host to switch to this host's own Chrome`,
      };
    }
    const execAttempt = await deps.tryPeerExec({
      argv,
      selector: priorSticky.device || priorSticky.laptop,
      conversationId: opts.conversationId,
      sessionKey: opts.sessionKey,
    });
    if (execAttempt.mode === "executed") {
      if (stickyKey) {
        if (isClosingVerb && execAttempt.code === 0) sticky.clear(stickyKey);
        else sticky.write(stickyKey, { mode: "relay", laptop: execAttempt.laptop, device: execAttempt.device, at: Date.now() });
      }
      return { action: "relayed", code: execAttempt.code, stdout: execAttempt.stdout, stderr: execAttempt.stderr, laptop: execAttempt.laptop };
    }
    if (execAttempt.mode === "queued_failed") return { action: "error", message: execAttempt.reason };
    if (execAttempt.needsApproval) {
      const hint = sharedHostPeerApprovalHint(execAttempt.needsApproval.label, deps.selfDeviceId?.());
      return {
        action: "error",
        message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is no longer opted in (${hint}) — pass --on host to switch to this host's own Chrome`,
      };
    }
    return {
      action: "error",
      message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is now unavailable (${execAttempt.reason}) — reconnect ${priorSticky.laptop}, or pass --on host to switch to this host's own Chrome`,
    };
  }

  let choice: LinkVerdict | null = null;
  let selectErr: Error | null = null;
  try {
    choice = await deps.selectHostBrowser(undefined, opts.on);
  } catch (err) {
    selectErr = err as Error;
  }

  if (peerAllowed && opts.on !== "host" && choice?.mode !== "laptop" && !opts.noPeerRelay) {
    const canRelayVerb = PEER_BROWSER_SAFE_VERBS.has(opts.verb);
    if (!canRelayVerb) {
      // Non-relayable verb on a fresh session: fall through normally.
    } else if (!deps.peerEnabled()) {
      rememberHostIfNeeded();
    } else {
      const linkAttempt = await deps.tryPeerLink({ selector: opts.on, conversationId: opts.conversationId });
      let shouldTryRelay = linkAttempt.mode === "relay";
      if (linkAttempt.mode === "direct") {
        try {
          choice = await deps.selectHostBrowser(undefined, opts.on);
          selectErr = null;
        } catch (err) {
          selectErr = err as Error;
        }
        if (choice?.mode !== "laptop") {
          (deps.recordDirectUnavailable ?? ((sel) => recordNegCache(directNegCachePath(), sel)))(opts.on);
          shouldTryRelay = true;
        }
      }
      if (choice?.mode !== "laptop") {
        if (linkAttempt.mode === "none" && linkAttempt.needsApproval) {
          const hint = sharedHostPeerApprovalHint(linkAttempt.needsApproval.label, deps.selfDeviceId?.());
          if (opts.on !== undefined) return { action: "error", message: hint };
          rememberHostIfNeeded();
          const showNotice = hintTracker.claim(stickyKey ?? "default", linkAttempt.needsApproval.device_id);
          return showNotice
            ? { action: "continue", choice, notice: `browser: ${hint}; using this host's own Chrome` }
            : { action: "continue", choice };
        }
        if (shouldTryRelay) {
          const argv = deps.rawArgv();
          const valid = validatePeerBrowserArgv(argv);
          if (!valid.ok) {
            if (opts.on !== undefined) return { action: "error", message: valid.reason };
            rememberHostIfNeeded();
            return { action: "continue", choice, notice: `browser: ${valid.reason}; using this host's own Chrome` };
          }
          const execAttempt = await deps.tryPeerExec({
            argv,
            selector: opts.on,
            conversationId: opts.conversationId,
            sessionKey: opts.sessionKey,
          });
          if (execAttempt.mode === "executed") {
            if (stickyKey) {
              if (isClosingVerb && execAttempt.code === 0) sticky.clear(stickyKey);
              else sticky.write(stickyKey, { mode: "relay", laptop: execAttempt.laptop, device: execAttempt.device, at: Date.now() });
            }
            return { action: "relayed", code: execAttempt.code, stdout: execAttempt.stdout, stderr: execAttempt.stderr, laptop: execAttempt.laptop };
          }
          if (execAttempt.mode === "queued_failed") return { action: "error", message: execAttempt.reason };
          if (execAttempt.needsApproval) {
            const hint = sharedHostPeerApprovalHint(execAttempt.needsApproval.label, deps.selfDeviceId?.());
            if (opts.on !== undefined) return { action: "error", message: hint };
            rememberHostIfNeeded();
            const showNotice = hintTracker.claim(stickyKey ?? "default", execAttempt.needsApproval.device_id);
            return showNotice
              ? { action: "continue", choice, notice: `browser: ${hint}; using this host's own Chrome` }
              : { action: "continue", choice };
          }
          if (opts.on !== undefined) return { action: "error", message: execAttempt.reason };
          rememberHostIfNeeded();
        } else if (opts.on !== undefined) {
          return { action: "error", message: linkAttempt.mode === "none" ? linkAttempt.reason : selectErr?.message ?? "no linked laptop available" };
        } else {
          rememberHostIfNeeded();
        }
      }
    }
  }

  if (selectErr) return { action: "error", message: selectErr.message };
  return { action: "continue", choice };
}

/** Pre-action driver called from `packages/cli/src/browser/cli.ts`. */
export async function runCloudBrowserPreAction(opts: {
  verb: string;
  on: string | undefined;
  sessionKey: string | undefined;
  selectHostBrowser: (note?: (l: string) => void, on?: string) => Promise<LinkVerdict | null>;
  die: (msg: string) => never;
}): Promise<LinkVerdict | null> {
  const route = await resolveCloudBrowserRoute(
    {
      verb: opts.verb,
      on: opts.on,
      conversationId: process.env.CODECAST_CONVERSATION_ID || undefined,
      sessionKey: opts.sessionKey,
      noPeerRelay: process.env.CAST_BROWSER_NO_PEER_RELAY === "1",
    },
    {
      hostHasNoHumanChrome,
      isCloudHost: isCloudBrowserHost,
      selectHostBrowser: opts.selectHostBrowser,
      peerEnabled: peerBrowserEnabled,
      tryPeerLink: tryPeerBrowserLink,
      tryPeerExec: tryPeerBrowserExec,
      rawArgv: rawBrowserArgv,
    },
  );
  if (route.action === "error") return opts.die(route.message);
  if (route.action === "relayed") {
    await writeStreamAll(process.stderr, `${fmt.muted(`browser: using ${route.laptop}'s Chrome (via peer relay)`)}\n`);
    if (route.stdout) await writeStreamAll(process.stdout, route.stdout);
    if (route.stderr) await writeStreamAll(process.stderr, route.stderr);
    process.exit(route.code);
  }
  if (route.notice) console.error(fmt.muted(route.notice));
  return route.choice;
}
