/**
 * Desktop side of relayed peer browser execution (`peer_browser_exec`).
 *
 * When a user's cloud or shared team machine (like Union AWS 128GB) cannot
 * reach their Mac/laptop over SSH or same-user Tailscale, it dispatches a
 * strictly validated page-driving `cast browser <verb>` command here over
 * `daemon_commands`. This handler runs `cast browser` in a child process
 * scoped to its own Cast tab group on this machine's real Chrome and returns
 * stdout, stderr, and the exit code.
 */

import { validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { isCloudBrowserHost } from "../browser/hostScreen.js";
import { isLocalRealBrowserReady, isPeerBrowserOff } from "../browser/bridge/host.js";
import { deviceId, deviceLabel } from "../remote/device.js";

export const PEER_BROWSER_EXEC_TIMEOUT_MS = 120_000;
const MAX_STDOUT_CHARS = 180_000;
const MAX_STDERR_CHARS = 32_000;

export interface PeerBrowserExecArgs {
  requesterDeviceId: string;
  argv: string[];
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
  const argv = parsed.argv;
  const check = validatePeerBrowserArgv(argv);
  if (!check.ok) throw new Error(check.reason);
  const conversationId = typeof parsed.conversation_id === "string" && parsed.conversation_id ? parsed.conversation_id : undefined;
  const sessionKey = typeof parsed.session_key === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(parsed.session_key) ? parsed.session_key : undefined;
  return {
    requesterDeviceId,
    argv: argv as string[],
    ...(conversationId ? { conversationId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
  };
}

export interface PeerBrowserExecDeps {
  isCloudHost?: () => boolean;
  isPeerOff?: () => boolean;
  isBridgeReady?: () => boolean;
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
 * Daemon handler for `peer_browser_exec`: validate argv, run `cast browser` in
 * this machine's real Chrome under an isolated peer session key, and return
 * the command's exit code and output.
 */
export async function handlePeerBrowserExecCommand(
  commandArgs: string | undefined,
  deps: PeerBrowserExecDeps,
): Promise<{ result?: string; error?: string }> {
  if ((deps.isCloudHost ?? isCloudBrowserHost)()) {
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

  // Namespace the session id so tabs opened by a remote peer session sit in
  // their own Cast tab group and never collide with local sessions on this Mac.
  const peerSession = `peer-${a.requesterDeviceId.slice(0, 8)}-${a.sessionKey ?? a.conversationId ?? "default"}`;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "CLAUDE_CODE_SESSION_ID" || k === "CODEX_SESSION_ID" || k === "CLAUDE_CODE_BRIDGE_SESSION_ID" || k === "TMUX_PANE" || k === "CODECAST_SESSION_ID" || k === "GROK_SESSION_ID" || k === "CODECAST_MANAGED_SESSION" || k === "CODEX_THREAD_ID") continue;
    env[k] = v;
  }
  env.CAST_BROWSER_NO_PEER_RELAY = "1";
  env.CAST_SESSION_ID = peerSession;
  if (a.conversationId) env.CODECAST_CONVERSATION_ID = a.conversationId;
  else delete env.CODECAST_CONVERSATION_ID;

  deps.log?.(`[PEER-BROWSER] exec ${a.argv[0]} for ${a.requesterDeviceId.slice(0, 8)}`);
  const res = await deps.runCastCommand(["browser", ...a.argv], {
    timeoutMs: PEER_BROWSER_EXEC_TIMEOUT_MS,
    killGroup: true,
    env,
    inheritEnv: false,
  });
  const code = res.code ?? 1;
  return {
    result: JSON.stringify({
      ok: code === 0,
      code,
      stdout: capOutput(res.stdout, MAX_STDOUT_CHARS),
      stderr: capOutput(res.stderr, MAX_STDERR_CHARS),
      laptop: (deps.label ?? deviceLabel)(),
      device: (deps.selfDeviceId ?? deviceId)(),
    }),
  };
}
