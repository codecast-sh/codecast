/**
 * Desktop side of relayed peer browser execution (`peer_browser_exec`).
 *
 * When a user's cloud or opted-in shared team machine (like Union AWS 128GB)
 * cannot reach their Mac/laptop over SSH or same-user Tailscale, it dispatches
 * a strictly validated page-driving `cast browser <verb>` command here over
 * `daemon_commands`. This handler runs `cast browser` in a child process
 * scoped to its own Cast tab group on this machine's real Chrome, collects any
 * screenshots written into this machine's own scratch shots directory, and
 * returns stdout, stderr, images, and the exit code.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { PAGE_OPENED_MARKER_ENV } from "./browserRoute.js";
import { hostHasNoHumanChrome } from "../browser/bridge/real.js";
import { isLocalRealBrowserReady, isPeerBrowserOff, isPeerDeviceAllowed } from "../browser/bridge/host.js";
import { deviceId, deviceLabel } from "../remote/device.js";
import { extractInlineImages } from "../inlineImage.js";
import { agentTempDir } from "../tempFiles.js";
import { SHOT_TEMP_KIND } from "../browser/shotFile.js";
import { downscaleWithSips } from "../imageDownscale.js";

export const PEER_BROWSER_EXEC_TIMEOUT_MS = 120_000;
const MAX_STDOUT_CHARS = 180_000;
const MAX_STDERR_CHARS = 32_000;
/** Keep the entire serialized Convex `commandOutcome` result well under Convex's 1 MiB document ceiling. */
export const MAX_RELAY_RESULT_BYTES = 700_000;
const MAX_RELAY_IMAGES = 2;
const MAX_RELAY_IMAGE_BYTES = 450_000;

export interface RelayedShotImage {
  remotePath: string;
  ext: "png" | "jpg";
  dataBase64: string;
}

export interface PeerBrowserExecArgs {
  requesterDeviceId: string;
  requesterShared: boolean;
  argv: string[];
  expiresAt?: number;
  conversationId?: string;
  sessionKey?: string;
}

export function parsePeerBrowserExecArgs(json: string | undefined): PeerBrowserExecArgs {
  let parsed: any;
  try { parsed = json ? JSON.parse(json) : {}; } catch { throw new Error("args are not JSON"); }
  const requesterDeviceId = parsed.requester_device_id;
  if (typeof requesterDeviceId !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(requesterDeviceId)) {
    throw new Error("missing or invalid requester_device_id");
  }
  const requesterShared = parsed.requester_shared === true;
  const argv = parsed.argv;
  const check = validatePeerBrowserArgv(argv);
  if (!check.ok) throw new Error(check.reason);
  const expiresAt = typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at) ? parsed.expires_at : undefined;
  const conversationId = typeof parsed.conversation_id === "string" && parsed.conversation_id ? parsed.conversation_id : undefined;
  const sessionKey = typeof parsed.session_key === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(parsed.session_key) ? parsed.session_key : undefined;
  return {
    requesterDeviceId,
    requesterShared,
    argv: argv as string[],
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
  };
}

export interface PeerBrowserExecDeps {
  isCloudHost?: () => boolean;
  isPeerOff?: () => boolean;
  isDeviceAllowed?: (requesterDeviceId: string, requesterShared: boolean) => boolean;
  isBridgeReady?: () => boolean;
  now?: () => number;
  shotsDir?: () => string;
  runCastCommand: (
    args: string[],
    opts: { timeoutMs?: number; killGroup?: boolean; env?: Record<string, string>; inheritEnv?: boolean },
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  label?: () => string;
  selfDeviceId?: () => string;
  log?: (msg: string, level?: "info" | "warn" | "error") => void;
}

function capOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (truncated ${text.length - max} chars)`;
}

/**
 * Collect screenshot files referenced by `stdout` (via inline image markers or
 * scratch shot paths) ONLY from this machine's own 0700 shots scratch dir so
 * arbitrary desktop files can never be read.
 *
 * `maxTotalEncodedBytes` budgets the serialized JSON size of the returned
 * `images` entries (base64 + remotePath + JSON overhead) so the combined
 * `commandOutcome` document always stays well below Convex's 1 MiB limit.
 */
export function collectRelayedShots(
  stdout: string,
  shotsDir: string,
  maxTotalEncodedBytes = MAX_RELAY_RESULT_BYTES,
): RelayedShotImage[] {
  if (!stdout || maxTotalEncodedBytes <= 0) return [];
  const root = path.resolve(shotsDir);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const resolved = path.resolve(p);
    if (!resolved.startsWith(`${root}${path.sep}`)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };
  for (const p of extractInlineImages(stdout).paths) add(p);
  // Also match plain shot paths printed by `shot` or `shot --json`.
  const escapedRoot = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escapedRoot}/[A-Za-z0-9._-]+\\.(?:png|jpg|jpeg)`, "g");
  for (const m of stdout.matchAll(re)) add(m[0]!);

  const out: RelayedShotImage[] = [];
  // Account for `,"images":[]` wrapper overhead.
  let remaining = Math.max(0, maxTotalEncodedBytes - 32);
  for (const file of candidates) {
    if (out.length >= MAX_RELAY_IMAGES || remaining <= 0) break;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      let buf: Buffer = fs.readFileSync(file);
      let ext: "png" | "jpg" = /\.jpe?g$/i.test(file) ? "jpg" : "png";
      let entry: RelayedShotImage = { remotePath: file, ext, dataBase64: buf.toString("base64") };
      let entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
      if (buf.length > MAX_RELAY_IMAGE_BYTES || entryBytes > remaining) {
        const smaller = downscaleWithSips(buf, ext === "jpg" ? "image/jpeg" : "image/png");
        if (!smaller) continue;
        buf = smaller;
        entry = { remotePath: file, ext, dataBase64: buf.toString("base64") };
        entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
        if (buf.length > MAX_RELAY_IMAGE_BYTES || entryBytes > remaining) continue;
      }
      out.push(entry);
      remaining -= entryBytes;
    } catch { /* missing or unreadable */ }
  }
  return out;
}

/**
 * Daemon handler for `peer_browser_exec`: validate argv, check per-host opt-in
 * and expiry, run `cast browser` in this machine's real Chrome under an
 * isolated peer session key, and return output + screenshots + exit code.
 */
export async function handlePeerBrowserExecCommand(
  commandArgs: string | undefined,
  deps: PeerBrowserExecDeps,
): Promise<{ result?: string; error?: string }> {
  if ((deps.isCloudHost ?? hostHasNoHumanChrome)()) {
    return { error: "peer_browser_exec: a cloud host has no human Chrome to drive" };
  }
  if ((deps.isPeerOff ?? isPeerBrowserOff)()) {
    return { error: "peer_browser_exec: remote peer browser access is turned off on this machine" };
  }
  if (!(deps.isBridgeReady ?? isLocalRealBrowserReady)()) {
    return { error: "peer_browser_exec: this machine's Chrome extension is not connected" };
  }
  let a: PeerBrowserExecArgs;
  try {
    a = parsePeerBrowserExecArgs(commandArgs);
  } catch (err) {
    return { error: `peer_browser_exec: ${(err as Error).message}` };
  }
  if (!(deps.isDeviceAllowed ?? isPeerDeviceAllowed)(a.requesterDeviceId, a.requesterShared)) {
    return { error: `peer_browser_exec: shared host ${a.requesterDeviceId.slice(0, 8)} is not opted in on this machine` };
  }
  const now = (deps.now ?? Date.now)();
  if (a.expiresAt !== undefined && now > a.expiresAt) {
    return { error: "peer_browser_exec: command expired before desktop ran it" };
  }

  // Namespace the session id so tabs opened by a remote peer session sit in
  // their own Cast tab group and never collide with local sessions on this Mac.
  const peerSession = `peer-${a.requesterDeviceId.slice(0, 8)}-${a.sessionKey ?? a.conversationId ?? "default"}`;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "CLAUDE_CODE_SESSION_ID" || k === "CODEX_SESSION_ID" || k === "CLAUDE_CODE_BRIDGE_SESSION_ID" || k === "TMUX_PANE" || k === "CODECAST_SESSION_ID" || k === "GROK_SESSION_ID" || k === "CODECAST_MANAGED_SESSION" || k === "CODEX_THREAD_ID") continue;
    env[k] = v;
  }
  const pageOpenedMarker = path.join(os.tmpdir(), `cast-peer-opened-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  env.CAST_BROWSER_NO_PEER_RELAY = "1";
  env.CAST_SESSION_ID = peerSession;
  env[PAGE_OPENED_MARKER_ENV] = pageOpenedMarker;
  delete env.CAST_BROWSER_TAB;
  if (a.conversationId) env.CODECAST_CONVERSATION_ID = a.conversationId;
  else delete env.CODECAST_CONVERSATION_ID;

  deps.log?.(`[PEER-BROWSER] exec ${a.argv[0]} for ${a.requesterDeviceId.slice(0, 8)}`);
  let res: { code: number | null; stdout: string; stderr: string };
  let pageOpened = false;
  try {
    res = await deps.runCastCommand(["browser", ...a.argv], {
      timeoutMs: PEER_BROWSER_EXEC_TIMEOUT_MS,
      killGroup: true,
      env,
      inheritEnv: false,
    });
    pageOpened = fs.existsSync(pageOpenedMarker);
  } finally {
    try { fs.rmSync(pageOpenedMarker, { force: true }); } catch { /* ignore */ }
  }
  const code = res.code ?? 1;
  let shotsDir = "";
  try { shotsDir = (deps.shotsDir ?? (() => agentTempDir(SHOT_TEMP_KIND)))(); } catch { /* ignore */ }
  const basePayload = {
    ok: code === 0,
    code,
    page_opened: pageOpened,
    stdout: capOutput(res.stdout, MAX_STDOUT_CHARS),
    stderr: capOutput(res.stderr, MAX_STDERR_CHARS),
    laptop: (deps.label ?? deviceLabel)(),
    device: (deps.selfDeviceId ?? deviceId)(),
  };
  const baseBytes = Buffer.byteLength(JSON.stringify(basePayload), "utf8");
  const imageBudget = Math.max(0, MAX_RELAY_RESULT_BYTES - baseBytes);
  const images = shotsDir ? collectRelayedShots(res.stdout, shotsDir, imageBudget) : [];
  let serialized = JSON.stringify({
    ...basePayload,
    ...(images.length ? { images } : {}),
  });
  // Belt-and-suspenders guard: never return a payload exceeding the Convex ceiling.
  while (images.length > 0 && Buffer.byteLength(serialized, "utf8") > MAX_RELAY_RESULT_BYTES) {
    images.pop();
    serialized = JSON.stringify({
      ...basePayload,
      ...(images.length ? { images } : {}),
    });
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_RELAY_RESULT_BYTES) {
    // Non-ASCII multi-byte UTF-8 chars can exceed MAX_STDOUT_CHARS in bytes.
    const trimmedStdout = capOutput(basePayload.stdout, Math.floor(MAX_RELAY_RESULT_BYTES / 4));
    const trimmedStderr = capOutput(basePayload.stderr, Math.floor(MAX_RELAY_RESULT_BYTES / 16));
    serialized = JSON.stringify({ ...basePayload, stdout: trimmedStdout, stderr: trimmedStderr });
  }
  return { result: serialized };
}
