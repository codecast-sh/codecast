/**
 * Desktop side of a direct Tailscale peer browser link (`peer_browser_link`).
 *
 * A cloud or shared Linux machine sends ONLY `token_hash = sha256(token)` and
 * its tailnet address through Convex. This module verifies the requester is on
 * the same Tailscale user (peer/identity.ts), registers `token_hash` as a
 * host-scoped client on this machine's Chrome bridge (hostClients.ts), and
 * opens a Tailscale-bound TCP proxy accepting ONLY `requester.ip` that
 * forwards HTTP + WebSocket CDP traffic to `127.0.0.1:<bridgePort>`.
 *
 * Security invariants:
 * - Binds strictly to Self's Tailscale IPv4 (`bindIp`, never 0.0.0.0).
 * - Rejects any socket whose remoteAddress !== requester.ip before reading.
 * - Validates the HTTP `Host:` header equals `<bindIp>:<proxyPort>` (blocks
 *   DNS rebinding) and rewrites it to `127.0.0.1:<bridgePort>` for the bridge.
 * - Forces `Connection: close` on non-Upgrade HTTP requests so every request
 *   passes the header check; WebSocket upgrades stream bidirectionally.
 * - Idle TTL (30 min, refreshed on traffic) + instant cleanup on revoke/shutdown.
 */

import * as net from "node:net";
import { acceptGrantSocket } from "./grant.js";
import { firewallBlocksIncoming, grantBindAddress, verifyOwnerPeer } from "./identity.js";
import { localTailnetAsync, selfTailnet, type TailnetStatus } from "../cloud/tailnet.js";
import { hostHasNoHumanChrome } from "../browser/bridge/real.js";
import { isLocalRealBrowserReady, isPeerBrowserOff, isPeerDeviceAllowed, readBridgeState, registerHostClientHash, revokeHostClient } from "../browser/bridge/host.js";
import { deviceId, deviceLabel } from "../remote/device.js";

export const PEER_BROWSER_PROXY_IDLE_MS = 30 * 60 * 1000;
const HEADER_LIMIT_BYTES = 16 * 1024;
const HEADER_TIMEOUT_MS = 10_000;

export interface PeerBrowserProxy {
  port: number;
  bindIp: string;
  allowFrom: string;
  targetPort: number;
  touch(): void;
  close(): void;
}

/**
 * Rewrite an initial HTTP/1.x request header block so `Host:` targets the local
 * bridge (`127.0.0.1:<targetPort>`). Refuses any request whose `Host:` does not
 * match the expected `<bindIp>:<proxyPort>` (DNS rebinding guard).
 */
export function rewriteProxyRequestHead(
  head: string,
  expectedHost: string,
  targetPort: number,
): { ok: true; rewritten: string; isUpgrade: boolean } | { ok: false; reason: string } {
  const lines = head.split("\r\n");
  if (lines.length < 2 || !/^(?:GET|POST|HEAD|OPTIONS)\s+\/\S*\s+HTTP\/1\.[01]$/.test(lines[0]!)) {
    return { ok: false, reason: "invalid HTTP request line" };
  }
  let hostFound = false;
  let isUpgrade = false;
  const out: string[] = [lines[0]!];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon < 0) return { ok: false, reason: "malformed header" };
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "host") {
      if (hostFound) return { ok: false, reason: "duplicate Host header" };
      if (value.toLowerCase() !== expectedHost.toLowerCase()) {
        return { ok: false, reason: `unexpected Host header '${value}'` };
      }
      hostFound = true;
      out.push(`Host: 127.0.0.1:${targetPort}`);
      continue;
    }
    if (name === "upgrade" && value.toLowerCase() === "websocket") {
      isUpgrade = true;
    }
    if (name === "connection") {
      // Non-upgrade HTTP requests are closed after one response so every
      // request passes through this header check.
      if (value.toLowerCase().includes("upgrade")) out.push(line);
      continue;
    }
    out.push(line);
  }
  if (!hostFound) return { ok: false, reason: "missing Host header" };
  if (!isUpgrade) out.push("Connection: close");
  return { ok: true, rewritten: out.join("\r\n"), isUpgrade };
}

/**
 * Ensure every non-101 HTTP response through the single-request proxy carries
 * `Connection: close`, so clients never pool and reuse a socket the proxy is
 * closing (which otherwise causes `ECONNRESET` on the next POST).
 */
export function rewriteProxyResponseHead(head: string): string {
  const lines = head.split("\r\n");
  if (!lines.length || /^HTTP\/1\.[01]\s+101\b/.test(lines[0]!)) return head;
  const out: string[] = [lines[0]!];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "connection") continue;
    out.push(line);
  }
  out.push("Connection: close");
  return out.join("\r\n");
}

export async function openPeerBrowserProxy(opts: {
  bindIp: string;
  allowFrom: string;
  targetPort: number;
  idleTimeoutMs?: number;
  /** Re-checked on new sockets and periodically so `extension peer disallow` / `peer off` in another process closes the proxy too. */
  isStillAllowed?: () => boolean;
  onClose?: () => void;
}): Promise<PeerBrowserProxy> {
  if (!opts.bindIp || opts.bindIp === "0.0.0.0" || opts.bindIp === "::") {
    throw new Error(`refusing to bind peer browser proxy to "${opts.bindIp}"`);
  }
  const sockets = new Set<net.Socket>();
  let closed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let allowPoll: ReturnType<typeof setInterval> | undefined;
  const idleMs = opts.idleTimeoutMs ?? PEER_BROWSER_PROXY_IDLE_MS;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    if (allowPoll) clearInterval(allowPoll);
    for (const s of sockets) s.destroy();
    sockets.clear();
    server.close();
    opts.onClose?.();
  };

  if (opts.isStillAllowed) {
    allowPoll = setInterval(() => {
      if (!opts.isStillAllowed!()) close();
    }, 2_500);
    allowPoll.unref?.();
  }

  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(close, idleMs);
  };

  let proxyPort = 0;
  const server = net.createServer((client) => {
    if (closed || (opts.isStillAllowed && !opts.isStillAllowed()) || !acceptGrantSocket(client, opts.bindIp, opts.allowFrom)) {
      if (!closed && opts.isStillAllowed && !opts.isStillAllowed()) close();
      client.destroy();
      return;
    }
    touch();
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());

    let buf: Buffer = Buffer.alloc(0);
    let piped = false;
    const headTimer = setTimeout(() => { if (!piped) client.destroy(); }, HEADER_TIMEOUT_MS);

    const onData = (chunk: Buffer) => {
      if (piped) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) {
        if (buf.length > HEADER_LIMIT_BYTES) {
          clearTimeout(headTimer);
          client.end("HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n");
        }
        return;
      }
      clearTimeout(headTimer);
      piped = true;
      client.off("data", onData);
      const head = buf.subarray(0, sep).toString("latin1");
      const rest = buf.subarray(sep + 4);
      const rewritten = rewriteProxyRequestHead(head, `${opts.bindIp}:${proxyPort}`, opts.targetPort);
      if (!rewritten.ok) {
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      const upstream = net.createConnection({ host: "127.0.0.1", port: opts.targetPort });
      sockets.add(upstream);
      upstream.on("close", (hadError) => {
        sockets.delete(upstream);
        if (hadError) client.destroy();
        else client.end();
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      client.on("data", () => touch());
      upstream.on("data", () => touch());
      upstream.write(Buffer.from(`${rewritten.rewritten}\r\n\r\n`, "latin1"));
      if (rest.length) upstream.write(rest);
      client.pipe(upstream);
      if (rewritten.isUpgrade) {
        upstream.pipe(client);
      } else {
        // Rewrite the upstream HTTP response head to advertise `Connection: close`
        // so HTTP keep-alive clients never try to reuse this socket.
        let resBuf: Buffer = Buffer.alloc(0);
        let resPiped = false;
        const onResData = (resChunk: Buffer) => {
          if (resPiped) return;
          resBuf = resBuf.length ? Buffer.concat([resBuf, resChunk]) : resChunk;
          const resSep = resBuf.indexOf("\r\n\r\n");
          if (resSep < 0) {
            if (resBuf.length > HEADER_LIMIT_BYTES) {
              resPiped = true;
              upstream.off("data", onResData);
              client.write(resBuf);
              upstream.pipe(client);
            }
            return;
          }
          resPiped = true;
          upstream.off("data", onResData);
          const resHead = resBuf.subarray(0, resSep).toString("latin1");
          const resRest = resBuf.subarray(resSep + 4);
          client.write(Buffer.from(`${rewriteProxyResponseHead(resHead)}\r\n\r\n`, "latin1"));
          if (resRest.length) client.write(resRest);
          upstream.pipe(client);
        };
        upstream.on("data", onResData);
      }
    };
    client.on("data", onData);
  });

  return new Promise((resolve, reject) => {
    server.once("error", (err) => { close(); reject(err); });
    server.listen(0, opts.bindIp, () => {
      const addr = server.address();
      proxyPort = typeof addr === "object" && addr ? addr.port : 0;
      if (!proxyPort) { close(); reject(new Error("peer browser proxy failed to bind a port")); return; }
      touch();
      resolve({ port: proxyPort, bindIp: opts.bindIp, allowFrom: opts.allowFrom, targetPort: opts.targetPort, touch, close });
    });
  });
}

const MAX_GRANTS_PER_PEER = 6;
// Live proxies owned by this daemon, keyed by requester device id. Multiple
// concurrent sessions on the same host share one live proxy with distinct
// hostIds so renewing a link never cuts another session's open connections.
const activeProxies = new Map<
  string,
  {
    proxy: PeerBrowserProxy;
    grants: Array<{ hostId: string; hash: string }>;
    revokeHash: (hostId: string, hash: string) => void;
  }
>();

/** Close a single peer's active proxy and revoke all of its tokens. */
export function closePeerBrowserProxy(requesterDeviceId: string): void {
  const entry = activeProxies.get(requesterDeviceId);
  if (!entry) return;
  activeProxies.delete(requesterDeviceId);
  entry.proxy.close();
  for (const g of entry.grants) entry.revokeHash(g.hostId, g.hash);
}

/** Close every active peer browser proxy and revoke all ephemeral host client tokens (daemon shutdown or revoke). */
export function closeAllPeerBrowserProxies(): void {
  for (const [id, entry] of [...activeProxies]) {
    activeProxies.delete(id);
    entry.proxy.close();
    for (const g of entry.grants) entry.revokeHash(g.hostId, g.hash);
  }
}

export interface PeerBrowserLinkArgs {
  requesterDeviceId: string;
  requesterShared: boolean;
  tokenHash: string;
  tailnet: { ip: string; name: string };
  conversationId?: string;
}

export function parsePeerBrowserLinkArgs(json: string | undefined): PeerBrowserLinkArgs {
  let parsed: any;
  try { parsed = json ? JSON.parse(json) : {}; } catch { throw new Error("args are not JSON"); }
  const requesterDeviceId = parsed.requester_device_id;
  if (typeof requesterDeviceId !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(requesterDeviceId)) {
    throw new Error("missing or invalid requester_device_id");
  }
  const requesterShared = parsed.requester_shared === true;
  const tokenHash = parsed.token_hash;
  if (typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) {
    throw new Error("token_hash must be 64 hex characters");
  }
  const t = parsed.tailnet;
  if (!t || typeof t.ip !== "string" || typeof t.name !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(t.ip) || !t.name) {
    throw new Error("missing or invalid tailnet");
  }
  const conversationId = typeof parsed.conversation_id === "string" && parsed.conversation_id ? parsed.conversation_id : undefined;
  return { requesterDeviceId, requesterShared, tokenHash, tailnet: { ip: t.ip, name: t.name }, ...(conversationId ? { conversationId } : {}) };
}

export interface PeerBrowserLinkDeps {
  isCloudHost?: () => boolean;
  isPeerOff?: () => boolean;
  isDeviceAllowed?: (requesterDeviceId: string, requesterShared: boolean) => boolean;
  isBridgeReady?: () => boolean;
  bridgePort?: () => number | null;
  tailnetStatus?: () => Promise<TailnetStatus | null>;
  firewallBlocks?: () => Promise<boolean>;
  bindAddress?: (status: TailnetStatus | null) => { ok: true; ip: string } | { ok: false; reason: string };
  registerHash?: (hostId: string, label: string, hash: string) => void;
  revokeHash?: (hostId: string, hash: string) => void;
  openProxy?: typeof openPeerBrowserProxy;
  label?: () => string;
  selfDeviceId?: () => string;
  log?: (msg: string, level?: "info" | "warn" | "error") => void;
}

/**
 * Daemon handler for `peer_browser_link`: verify same Tailscale user, register
 * the caller's token hash in bridge.json, and open a tailnet-bound proxy to
 * this machine's local Chrome bridge.
 */
export async function handlePeerBrowserLinkCommand(
  commandArgs: string | undefined,
  deps: PeerBrowserLinkDeps = {},
): Promise<{ result?: string; error?: string }> {
  if ((deps.isCloudHost ?? hostHasNoHumanChrome)()) {
    return { error: "peer_browser_link: a cloud host has no human Chrome to share" };
  }
  if ((deps.isPeerOff ?? isPeerBrowserOff)()) {
    return { error: "peer_browser_link: remote peer browser access is turned off on this machine" };
  }
  if (!(deps.isBridgeReady ?? isLocalRealBrowserReady)()) {
    return { error: "peer_browser_link: this machine's Chrome extension is not connected" };
  }
  let a: PeerBrowserLinkArgs;
  try {
    a = parsePeerBrowserLinkArgs(commandArgs);
  } catch (err) {
    return { error: `peer_browser_link: ${(err as Error).message}` };
  }
  if (!(deps.isDeviceAllowed ?? isPeerDeviceAllowed)(a.requesterDeviceId, a.requesterShared)) {
    return { error: `peer_browser_link: shared host ${a.requesterDeviceId.slice(0, 8)} is not opted in on this machine` };
  }
  const bridgePort = (deps.bridgePort ?? (() => readBridgeState()?.port ?? null))();
  if (!bridgePort) return { error: "peer_browser_link: bridge host port is unavailable" };

  const status = await (deps.tailnetStatus ?? localTailnetAsync)();
  const verified = verifyOwnerPeer(status, a.tailnet);
  if (!verified.ok) {
    return { result: JSON.stringify({ ok: false, direct_unavailable: true, reason: verified.reason }) };
  }
  const bind = (deps.bindAddress ?? grantBindAddress)(status);
  if (!bind.ok) {
    return { result: JSON.stringify({ ok: false, direct_unavailable: true, reason: bind.reason }) };
  }
  if (await (deps.firewallBlocks ?? firewallBlocksIncoming)()) {
    return { result: JSON.stringify({ ok: false, direct_unavailable: true, reason: "firewall: macOS firewall blocks incoming connections" }) };
  }
  const self = selfTailnet(status);
  if (!self) {
    return { result: JSON.stringify({ ok: false, direct_unavailable: true, reason: "not_on_tailnet" }) };
  }

  const hostId = `peer-${a.requesterDeviceId}-${a.tokenHash.slice(0, 8)}`;
  const register = deps.registerHash ?? registerHostClientHash;
  const revoke = deps.revokeHash ?? revokeHostClient;
  const prev = activeProxies.get(a.requesterDeviceId);

  // Reuse an existing live proxy for this requester when its bind IP, allowed
  // peer IP, and bridge port still match — concurrent sessions share the port
  // without dropping each other's open sockets or overwriting each other's tokens.
  if (
    prev &&
    prev.proxy.bindIp === bind.ip &&
    prev.proxy.allowFrom === a.tailnet.ip &&
    prev.proxy.targetPort === bridgePort
  ) {
    register(hostId, `peer ${a.requesterDeviceId.slice(0, 8)} (${a.tailnet.name})`, a.tokenHash);
    prev.grants.push({ hostId, hash: a.tokenHash });
    while (prev.grants.length > MAX_GRANTS_PER_PEER) {
      const oldest = prev.grants.shift();
      if (oldest) prev.revokeHash(oldest.hostId, oldest.hash);
    }
    prev.proxy.touch();
    deps.log?.(`[PEER-BROWSER] reused direct proxy for ${a.requesterDeviceId.slice(0, 8)} (${a.tailnet.ip}) on ${bind.ip}:${prev.proxy.port}`);
    return {
      result: JSON.stringify({
        ok: true,
        ip: bind.ip,
        name: self.name,
        port: prev.proxy.port,
        host_id: hostId,
        laptop: (deps.label ?? deviceLabel)(),
        device: (deps.selfDeviceId ?? deviceId)(),
      }),
    };
  }

  if (prev) {
    activeProxies.delete(a.requesterDeviceId);
    prev.proxy.close();
    for (const g of prev.grants) prev.revokeHash(g.hostId, g.hash);
  }
  register(hostId, `peer ${a.requesterDeviceId.slice(0, 8)} (${a.tailnet.name})`, a.tokenHash);
  const grants: Array<{ hostId: string; hash: string }> = [{ hostId, hash: a.tokenHash }];
  const checkPeerOff = deps.isPeerOff ?? isPeerBrowserOff;
  const checkAllowed = deps.isDeviceAllowed ?? isPeerDeviceAllowed;
  const proxy = await (deps.openProxy ?? openPeerBrowserProxy)({
    bindIp: bind.ip,
    allowFrom: a.tailnet.ip,
    targetPort: bridgePort,
    isStillAllowed: () => !checkPeerOff() && checkAllowed(a.requesterDeviceId, a.requesterShared),
    onClose: () => {
      const cur = activeProxies.get(a.requesterDeviceId);
      if (cur?.proxy === proxy) {
        activeProxies.delete(a.requesterDeviceId);
        for (const g of cur.grants) cur.revokeHash(g.hostId, g.hash);
      }
    },
  });
  activeProxies.set(a.requesterDeviceId, { proxy, grants, revokeHash: revoke });
  deps.log?.(`[PEER-BROWSER] direct proxy for ${a.requesterDeviceId.slice(0, 8)} (${a.tailnet.ip}) on ${bind.ip}:${proxy.port} -> 127.0.0.1:${bridgePort}`);
  return {
    result: JSON.stringify({
      ok: true,
      ip: bind.ip,
      name: self.name,
      port: proxy.port,
      host_id: hostId,
      laptop: (deps.label ?? deviceLabel)(),
      device: (deps.selfDeviceId ?? deviceId)(),
    }),
  };
}
