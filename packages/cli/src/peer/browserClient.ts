/**
 * Requester (cloud / shared Linux host) side of the cross-device peer browser
 * bridge:
 *
 *   1. `tryPeerBrowserLink`: if this machine is on a running Tailscale tailnet
 *      and the same user has an online desktop on the same Tailscale user with
 *      a connected Chrome extension, opens a direct Tailscale proxy link (raw
 *      token stays local; only sha256 crosses Convex) and caches it under
 *      `~/.codecast/browser/peer-links/<device>.json` (25-minute TTL).
 *   2. `tryPeerBrowserExec`: when neither SSH nor same-user Tailscale connects
 *      the two machines (e.g. a shared team Linux box like Union AWS 128GB),
 *      runs the validated `cast browser` verb on the user's online Mac/laptop
 *      via `peer_browser_exec` and streams back stdout/stderr/exit code.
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
import { convexClient } from "../remote/cli.js";

const PEER_LINK_TTL_MS = 25 * 60 * 1000;
const PEER_LINK_WAIT_MS = 10_000;
const PEER_EXEC_WAIT_MS = 130_000;
const DIRECT_NEG_CACHE_MS = 60 * 1000;

function directNegCachePath(): string {
  return path.join(browserHome(), "peer-direct-unavailable.json");
}

function isDirectNegCached(selector?: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(directNegCachePath(), "utf-8")) as { at?: number; selector?: string };
    return typeof raw.at === "number" && Date.now() - raw.at < DIRECT_NEG_CACHE_MS && (raw.selector ?? "") === (selector ?? "");
  } catch {
    return false;
  }
}

function recordDirectNegCache(selector?: string): void {
  try {
    fs.mkdirSync(browserHome(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(directNegCachePath(), JSON.stringify({ at: Date.now(), selector: selector ?? "" }), { mode: 0o600 });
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

export type PeerLinkAttempt =
  | { mode: "direct"; link: LaptopLink }
  | { mode: "relay"; deviceId?: string; label?: string; reason?: string }
  | { mode: "none"; reason: string; offlineMatch?: string };

/**
 * Try to establish a direct Tailscale peer link to one of the user's online
 * desktops. Fast-paths to `{ mode: "relay" }` when this box is not on
 * Tailscale or recently learned that no peer shares its Tailscale user.
 */
export async function tryPeerBrowserLink(opts: {
  selector?: string;
  conversationId?: string;
} = {}): Promise<PeerLinkAttempt> {
  if (!peerBrowserEnabled()) return { mode: "none", reason: "peer browser relay disabled or not signed in" };
  if (isDirectNegCached(opts.selector)) return { mode: "relay", reason: "direct tailnet recently unavailable" };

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
      recordDirectNegCache(opts.selector);
      return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: asked.reason };
    }
    return { mode: "none", reason: asked?.reason ?? "no online Mac/laptop has Chrome connected", offlineMatch: asked?.offline_match };
  }

  const row = await awaitCommandOutcome(
    (id) => client.query(api.cloud.commandOutcome, { api_token: apiToken, command_id: id }),
    asked.command_id,
    Date.now() + PEER_LINK_WAIT_MS,
    { pollMs: 400 },
  );
  if (!row || row.error) {
    recordDirectNegCache(opts.selector);
    return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: row?.error ?? "peer link timed out" };
  }

  let parsed: any = {};
  try { parsed = JSON.parse(row.result ?? "{}"); } catch { /* bad json */ }
  if (!parsed.ok) {
    recordDirectNegCache(opts.selector);
    return { mode: "relay", deviceId: asked.device_id, label: asked.label, reason: parsed.reason ?? "direct link unavailable" };
  }

  // Mutual Tailscale identity verification before presenting the token.
  const check = verifyOwnerPeer(status, { ip: parsed.ip, name: parsed.name });
  if (!check.ok) {
    recordDirectNegCache(opts.selector);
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
  | { mode: "none"; reason: string; offlineMatch?: string };

/**
 * Execute a validated `cast browser` command on one of the user's online
 * desktops over Convex `daemon_commands` (works across NAT and on shared team
 * machines with no SSH and no shared Tailscale).
 */
export async function tryPeerBrowserExec(opts: {
  argv: string[];
  selector?: string;
  conversationId?: string;
  sessionKey?: string;
}): Promise<PeerExecAttempt> {
  if (!peerBrowserEnabled()) return { mode: "none", reason: "peer browser relay disabled or not signed in" };
  let client: any, apiToken: string, api: any;
  try {
    ({ client, token: apiToken, api } = await convexClient());
  } catch {
    return { mode: "none", reason: "could not connect to Codecast server" };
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
    if (/Could not find public function/i.test(msg)) return { mode: "none", reason: "server predates peer browser relay" };
    return { mode: "none", reason: msg };
  }

  if (!asked?.ok) {
    return { mode: "none", reason: asked?.reason ?? "no online Mac/laptop has Chrome connected", offlineMatch: asked?.offline_match };
  }

  const row = await awaitCommandOutcome(
    (id) => client.query(api.cloud.commandOutcome, { api_token: apiToken, command_id: id }),
    asked.command_id,
    Date.now() + PEER_EXEC_WAIT_MS,
    { pollMs: 500 },
  );
  if (!row) {
    return { mode: "none", reason: `${asked.label ?? "desktop"} did not answer in time` };
  }
  if (row.error) {
    return { mode: "none", reason: row.error };
  }
  let parsed: any = {};
  try { parsed = JSON.parse(row.result ?? "{}"); } catch { /* bad json */ }
  return {
    mode: "executed",
    code: typeof parsed.code === "number" ? parsed.code : parsed.ok ? 0 : 1,
    stdout: typeof parsed.stdout === "string" ? parsed.stdout : "",
    stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
    laptop: parsed.laptop || asked.label || "Mac",
    device: parsed.device || asked.device_id,
  };
}

/**
 * Strip `--on <target>` / `--on=<target>` from raw argv after `browser`/`br`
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
