/**
 * Local desktop policy for cross-device peer browser access (`peer_browser_link`
 * and `peer_browser_exec`).
 *
 * Stored in `bridge.json` alongside the bridge host configuration.
 */

import { isPidAlive } from "../../workspace/chrome.js";
import { isCloudBrowserHost } from "../hostScreen.js";
import { BRIDGE_DEFAULT_PORT } from "./protocol.js";
import { defaultPort, ensureBridgeConfig, readBridgeState, revokeHostClient, writeBridgeState, type BridgeState } from "./host.js";

/**
 * Heal a bridge.json stuck on shared port 41729 on a shared/screenless Linux
 * box (ct-112196), or honor an explicit CAST_BRIDGE_PORT override, when the
 * config is unpaired or hostChrome.
 */
export function relocateStuckBridgePort(existing: BridgeState): BridgeState {
  const canRelocate = !existing.extensionSeenAt || !!existing.hostChrome;
  if (!canRelocate) return existing;
  const envPort = parseInt(process.env.CAST_BRIDGE_PORT ?? "", 10);
  const target =
    Number.isFinite(envPort) && envPort > 0
      ? envPort
      : isCloudBrowserHost() && existing.port === BRIDGE_DEFAULT_PORT
        ? defaultPort()
        : existing.port;
  if (target === existing.port) return existing;
  const moved: BridgeState = { ...existing, port: target, hostPid: undefined, extensionConnected: undefined };
  writeBridgeState(moved);
  return moved;
}

/**
 * Register a caller-supplied sha256 token hash for a peer device (peer_browser_link).
 * Unlike mintHostClientToken, the raw token never crosses Convex or touches this disk.
 */
export function registerHostClientHash(hostId: string, label: string, hash: string, holder = process.pid): void {
  const state = ensureBridgeConfig();
  writeBridgeState({
    ...state,
    hostClients: { ...(state.hostClients ?? {}), [hostId]: { hash, label, mintedAt: Date.now(), holder } },
  });
}

/** True when this machine is a desktop with a live, paired real Chrome extension right now (for daemon heartbeat). */
export function isLocalRealBrowserReady(): boolean {
  if (isCloudBrowserHost()) return false;
  const st = readBridgeState();
  return !!st?.token && !st.hostChrome && !!st.hostPid && isPidAlive(st.hostPid) && st.extensionConnected === true;
}

/** True when the user turned off peer browser driving on this machine. */
export function isPeerBrowserOff(): boolean {
  return readBridgeState()?.peerBrowserOff === true;
}

/** Toggle peer browser driving on this desktop and persist in bridge.json. */
export function setPeerBrowserOff(off: boolean): void {
  const state = ensureBridgeConfig();
  writeBridgeState({ ...state, peerBrowserOff: off });
}

/** Shared/team host device ids explicitly opted in on this desktop. */
export function peerBrowserAllowedDevices(): string[] {
  const list = readBridgeState()?.peerBrowserAllowedDevices;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

/** Opt a shared/team host device id in on this desktop. */
export function allowPeerBrowserDevice(deviceId: string): string[] {
  const clean = deviceId.trim();
  const state = ensureBridgeConfig();
  const cur = new Set(peerBrowserAllowedDevices());
  cur.add(clean);
  const next = [...cur].sort();
  writeBridgeState({ ...state, peerBrowserAllowedDevices: next });
  return next;
}

/** Remove a shared/team host device id from this desktop's opt-in list. */
export function disallowPeerBrowserDevice(deviceId: string): string[] {
  const clean = deviceId.trim();
  const state = ensureBridgeConfig();
  const next = peerBrowserAllowedDevices().filter((d) => d !== clean);
  writeBridgeState({ ...state, peerBrowserAllowedDevices: next });
  return next;
}

/**
 * Local desktop authorization for a peer browser request.
 * Single-owner cloud hosts are allowed unless peerBrowserOff is set; shared
 * team hosts require explicit opt-in via `allowPeerBrowserDevice`.
 */
export function isPeerDeviceAllowed(requesterDeviceId: string, requesterShared: boolean): boolean {
  if (isPeerBrowserOff()) return false;
  if (!requesterShared) return true;
  return peerBrowserAllowedDevices().includes(requesterDeviceId);
}

/**
 * Revoke every bridge hostClient token issued to `targetDevice` — both the
 * legacy exact key `peer-<device>` and every per-grant key `peer-<device>-<hash8>` —
 * so `extension peer disallow <device>` immediately cuts off live and new sockets
 * even when the daemon and bridge host live in separate processes.
 */
export function revokePeerDeviceClients(targetDevice: string): number {
  const clean = targetDevice.trim();
  const state = readBridgeState();
  if (!state?.hostClients) return 0;
  const exact = `peer-${clean}`;
  const prefix = `${exact}-`;
  let count = 0;
  for (const hostId of Object.keys(state.hostClients)) {
    if (hostId === exact || (hostId.startsWith(prefix) && /^[0-9a-f]{8}$/.test(hostId.slice(prefix.length)))) {
      if (revokeHostClient(hostId)) count++;
    }
  }
  return count;
}
