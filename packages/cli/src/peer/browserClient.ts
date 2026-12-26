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
import { ownUserId, PEER_LINKS_DIR, type LaptopLink } from "../browser/bridge/laptopLink.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { localTailnetAsync, selfTailnet } from "../cloud/tailnet.js";
import { verifyOwnerPeer } from "./identity.js";
import { awaitCommandOutcome } from "../cloud/askLaptop.js";
import { deviceId } from "../remote/device.js";
import { defaultConfigDir, readSharedConfig } from "../config/sharedConfig.js";
import { retryWriteConflicts } from "../cliHttp.js";
import { convexClient } from "../remote/cli.js";
import { defaultShotPath } from "../browser/shotFile.js";
import { secureTempFile, TEMP_FILE_MODE } from "../tempFiles.js";
import { validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { askToRun, RUN_ON_LAPTOP } from "@codecast/shared/contracts/commandRun";
import type { RelayedShotImage } from "./browserExec.js";
import { saveRelayedShot } from "./relayedShot.js";

const PEER_LINK_TTL_MS = 25 * 60 * 1000;
const PEER_LINK_WAIT_MS = 10_000;
const PEER_EXEC_WAIT_MS = 130_000;
const DIRECT_NEG_CACHE_MS = 60 * 1000;
const NO_DESKTOP_NEG_CACHE_MS = 30 * 1000;
const APPROVAL_NEG_CACHE_MS = 60 * 1000;

function directNegCachePath(): string {
  return path.join(browserHome(), "peer-direct-unavailable.json");
}

function noDesktopNegCachePath(): string {
  return path.join(browserHome(), "peer-desktop-unavailable.json");
}

function approvalNegCachePath(): string {
  return path.join(browserHome(), "peer-approval-needed.json");
}

/** Record that direct Tailscale reachability failed for `selector` so retries skip straight to relay for 60s. */
export function markDirectPeerUnavailable(selector?: string): void {
  recordNegCache(directNegCachePath(), selector);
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
    asked = await retryWriteConflicts(() => client.mutation(api.cloud.requestPeerBrowserLink, {
      api_token: apiToken,
      device_id: deviceId(),
      token_hash: tokenHash,
      tailnet: { ip: self.ip, name: self.name },
      ...(opts.selector ? { selector: opts.selector } : {}),
      ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    }));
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
  | { mode: "executed"; code: number; stdout: string; stderr: string; laptop: string; device: string; pageOpened?: boolean }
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
  /** Where on this machine a `shot` is saved; `argv` no longer names it. */
  shotOut?: string;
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
    // Every device's heartbeat and host report writes the rows this reads, so it
    // can lose a race while the desktop is online and connected.
    asked = await retryWriteConflicts(() => client.mutation(api.cloud.requestPeerBrowserExec, {
      api_token: apiToken,
      device_id: deviceId(),
      argv: opts.argv,
      ...(opts.selector ? { selector: opts.selector } : {}),
      ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
      ...(opts.sessionKey ? { session_key: opts.sessionKey } : {}),
    }));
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
  const ranOn = parsed.laptop || laptop;
  const images = Array.isArray(parsed.images) ? parsed.images : undefined;
  const ran = {
    code: typeof parsed.code === "number" ? parsed.code : parsed.ok ? 0 : 1,
    stdout: typeof parsed.stdout === "string" ? parsed.stdout : "",
    stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
  };
  return {
    mode: "executed",
    ...(opts.shotOut ? saveRelayedShot(ran, images, opts.shotOut, ranOn) : { ...ran, stdout: materializeRelayedImages(ran.stdout, images) }),
    laptop: ranOn,
    device: parsed.device || asked.device_id,
    ...(typeof parsed.page_opened === "boolean" ? { pageOpened: parsed.page_opened } : {}),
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

export {
  clearActiveBrowserRouteRecord,
  extractTabName,
  fileApprovalHintTracker,
  filePeerSessionStickyStore,
  isPageOpeningVerb,
  recordActiveBrowserPageOpened,
  resolveCloudBrowserRoute,
  runCloudBrowserPreAction,
  stickySlotKey,
  type ApprovalHintTracker,
  type CloudBrowserRouteDeps,
  type CloudBrowserRouteOutcome,
  type PeerSessionSticky,
  type PeerSessionStickyStore,
} from "./browserRoute.js";
