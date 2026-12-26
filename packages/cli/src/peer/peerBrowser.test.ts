import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { CdpConnection, browserSocketUrl } from "../browser/cdp.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { probeLaptopLink } from "../browser/bridge/laptopLink.js";
import { Command } from "commander";
import { registerBridgeCommands } from "../browser/bridge/commands.js";
import {
  allowPeerBrowserDevice, disallowPeerBrowserDevice, grantTab, isPeerDeviceAllowed,
  readBridgeState, registerHostClientHash, startBridgeHost, writeBridgeState,
} from "../browser/bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "../browser/bridge/host.testutil.js";
import { ensurePinnedTab, listCastTabs, readBoundTarget } from "../browser/pinnedTab.js";
import { selectHostBrowser } from "../browser/bridge/real.js";
import { freePort } from "../browser/instance.js";
import { parseShotArgs, readEvalScript, SHOT_FLAGS } from "../browser/cliEngine.js";
import { tokenize } from "../stepBatch.js";
import { validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { inlineImageMarker } from "../inlineImage.js";
import { closePeerBrowserProxy, handlePeerBrowserLinkCommand, openPeerBrowserProxy, rewriteProxyRequestHead, rewriteProxyResponseHead } from "./browserGrant.js";
import { collectRelayedShots, handlePeerBrowserExecCommand, MAX_RELAY_RESULT_BYTES } from "./browserExec.js";
import {
  clearActiveBrowserRouteRecord, filePeerSessionStickyStore, materializeRelayedImages,
  recordActiveBrowserPageOpened, resolveCloudBrowserRoute, runCloudBrowserPreAction, writePeerLinkFile,
} from "./browserClient.js";
import { PAGE_OPENED_MARKER_ENV } from "./browserRoute.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { onPersonsMachineEachTest } from "../test-helpers/personsMachine.js";

onPersonsMachineEachTest();

let codecastDir: IsolatedCodecastDir;
beforeEach(() => { codecastDir = isolateCodecastDir("cast-peer-browser-"); });
afterEach(() => codecastDir.restore());

describe("rewriteProxyRequestHead", () => {
  test("rewrites matching Host header to loopback target and closes non-upgrade HTTP", () => {
    const r = rewriteProxyRequestHead(
      "GET /healthz?client=peer-abc&nonce=123 HTTP/1.1\r\nHost: 100.64.0.2:55123\r\nConnection: keep-alive",
      "100.64.0.2:55123",
      41729,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.rewritten).toContain("Host: 127.0.0.1:41729");
      expect(r.rewritten).toContain("Connection: close");
      expect(r.isUpgrade).toBe(false);
    }
  });

  test("rewriteProxyResponseHead enforces Connection: close on HTTP responses and preserves 101 upgrades", () => {
    const ok200 = rewriteProxyResponseHead("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: keep-alive");
    expect(ok200).not.toContain("keep-alive");
    expect(ok200).toContain("Connection: close");
    const upg101 = rewriteProxyResponseHead("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade");
    expect(upg101).toContain("Connection: Upgrade");
    expect(upg101).not.toContain("Connection: close");
  });

  test("preserves Upgrade: websocket without adding Connection: close", () => {
    const r = rewriteProxyRequestHead(
      "GET /devtools/browser/tok HTTP/1.1\r\nHost: 100.64.0.2:55123\r\nUpgrade: websocket\r\nConnection: Upgrade",
      "100.64.0.2:55123",
      41729,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.rewritten).toContain("Host: 127.0.0.1:41729");
      expect(r.rewritten).toContain("Connection: Upgrade");
      expect(r.rewritten).not.toContain("Connection: close");
    }
  });

  test("rejects mismatched Host header (DNS rebinding guard)", () => {
    const r = rewriteProxyRequestHead(
      "GET /healthz HTTP/1.1\r\nHost: evil.example:55123",
      "100.64.0.2:55123",
      41729,
    );
    expect(r.ok).toBe(false);
  });
});

describe("openPeerBrowserProxy end-to-end with bridge host", () => {
  test("forwards /healthz proof, /status, /json/version and full CDP WebSocket over peer proxy", async () => {
    const port = await freePort();
    writeBridgeState({ port, token: TEST_TOKEN });
    const host = await startBridgeHost({ port, token: TEST_TOKEN, hostClients: () => readBridgeState()?.hostClients ?? {} });
    const ext = await new FakeExtension([FakeExtension.tab(42, "https://www.upwork.com/nx/wm/client/contracts/1")]).connect(host.port);
    const token = crypto.randomBytes(32).toString("hex");
    const hostId = "peer-aws128gb";
    registerHostClientHash(hostId, "peer Union AWS 128GB", hashHostToken(token));

    const proxy = await openPeerBrowserProxy({
      bindIp: "127.0.0.1",
      allowFrom: "127.0.0.1",
      targetPort: host.port,
    });
    try {
      const link = {
        v: 1 as const,
        host: "127.0.0.1",
        port: proxy.port,
        token,
        hostId,
        laptop: "Camerons-Mac-mini",
        device: "7f1f14f4",
        linkedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };
      const verdict = await probeLaptopLink(link, 5_000);
      expect(verdict.mode).toBe("laptop");
      if (verdict.mode !== "laptop") return;

      const wsUrl = await browserSocketUrl({ host: "127.0.0.1", port: proxy.port, token, session: "sess-upwork" });
      expect(wsUrl).toContain(`/devtools/browser/${token}`);
      const conn = await CdpConnection.connect(wsUrl);
      try {
        const created = await conn.send<{ targetId: string }>("Target.createTarget", { url: "https://www.upwork.com/" });
        expect(created.targetId).toBeTruthy();
        expect(ext.seen.some((m) => m.op === "tabs.create")).toBe(true);
      } finally {
        conn.close();
      }

      const rawStatus = await new Promise<string>((resolve, reject) => {
        const s = net.createConnection({ host: "127.0.0.1", port: proxy.port }, () => {
          s.write("GET /healthz HTTP/1.1\r\nHost: evil.example\r\n\r\n");
        });
        let data = "";
        s.on("data", (d) => { data += d.toString("latin1"); });
        s.on("end", () => resolve(data));
        s.on("error", reject);
      });
      expect(rawStatus).toContain("403 Forbidden");
    } finally {
      proxy.close();
      ext.ws.close();
      await host.close();
    }
  });
});

describe("handlePeerBrowserLinkCommand", () => {
  test("verifies same Tailscale user, stores only token_hash, and opens proxy", async () => {
    writeBridgeState({ port: 41729, token: "a".repeat(64), hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
    const tokenHash = hashHostToken("secret-token-never-in-convex");
    const status = {
      BackendState: "Running",
      Self: { DNSName: "mac.ts.net.", TailscaleIPs: ["100.64.0.2"], UserID: 7 },
      Peer: {
        aws: { DNSName: "aws.ts.net.", TailscaleIPs: ["100.64.0.9"], Online: true, UserID: 7 },
      },
    };
    let openedArgs: any = null;
    const out = await handlePeerBrowserLinkCommand(
      JSON.stringify({ requester_device_id: "aws128gb", requester_shared: false, token_hash: tokenHash, tailnet: { ip: "100.64.0.9", name: "aws.ts.net." } }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        bridgePort: () => 41729,
        tailnetStatus: async () => status,
        firewallBlocks: async () => false,
        bindAddress: () => ({ ok: true, ip: "100.64.0.2" }),
        openProxy: async (o) => {
          openedArgs = o;
          return { port: 54321, bindIp: o.bindIp, allowFrom: o.allowFrom, targetPort: o.targetPort, touch: () => {}, close: () => {} };
        },
        label: () => "Camerons-Mac-mini",
        selfDeviceId: () => "7f1f14f4",
      },
    );
    expect(out.error).toBeUndefined();
    const res = JSON.parse(out.result!);
    const expectedHostId = `peer-aws128gb-${tokenHash.slice(0, 8)}`;
      expect(res).toMatchObject({ ok: true, ip: "100.64.0.2", port: 54321, host_id: expectedHostId, laptop: "Camerons-Mac-mini" });
    expect(openedArgs).toMatchObject({ bindIp: "100.64.0.2", allowFrom: "100.64.0.9", targetPort: 41729 });
    const stored = readBridgeState()?.hostClients?.[expectedHostId];
    expect(stored?.hash).toBe(tokenHash);
    closePeerBrowserProxy("aws128gb");
  });

  test("`extension peer disallow <device>` revokes every per-grant token, closes live sockets, and blocks new requests (real bridge + proxy)", async () => {
    const port = await freePort();
    const host = await startBridgeHost({ port, token: TEST_TOKEN, hostClients: () => readBridgeState()?.hostClients ?? {} });
    const ext = await new FakeExtension([]).connect(host.port);
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashHostToken(token);
    writeBridgeState({ port, token: TEST_TOKEN, hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
    allowPeerBrowserDevice("shared-rev-1");

    const status = {
      BackendState: "Running",
      Self: { DNSName: "mac.ts.net.", TailscaleIPs: ["127.0.0.1"], UserID: 9 },
      Peer: { box: { DNSName: "box.ts.net.", TailscaleIPs: ["127.0.0.1"], Online: true, UserID: 9 } },
    };
    const out = await handlePeerBrowserLinkCommand(
      JSON.stringify({ requester_device_id: "shared-rev-1", requester_shared: true, token_hash: tokenHash, tailnet: { ip: "127.0.0.1", name: "box.ts.net." } }),
      {
        isCloudHost: () => false,
        bridgePort: () => port,
        tailnetStatus: async () => status,
        firewallBlocks: async () => false,
        bindAddress: () => ({ ok: true, ip: "127.0.0.1" }),
        label: () => "Mac",
        selfDeviceId: () => "mac-1",
      },
    );
    const granted = JSON.parse(out.result!);
    expect(granted.ok).toBe(true);

    // Live WebSocket & HTTP request work before disallow
    const ws = new WebSocket(`ws://127.0.0.1:${granted.port}/devtools/browser/${token}?session=s-rev`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (e) => reject(e), { once: true });
    });
    const wsClosed = new Promise<number>((resolve) => {
      ws.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });
    const beforeRes = await fetch(`http://127.0.0.1:${granted.port}/json/list?token=${token}&session=s-rev`);
    expect(beforeRes.status).toBe(200);

    try {
      // Run the real `extension peer disallow shared-rev-1` CLI command
      const br = new Command("browser");
      registerBridgeCommands(br, { me: () => null });
      await br.parseAsync(["extension", "peer", "disallow", "shared-rev-1"], { from: "user" });

      expect(isPeerDeviceAllowed("shared-rev-1", true)).toBe(false);
      expect(Object.keys(readBridgeState()?.hostClients ?? {}).filter((k) => k.startsWith("peer-shared-rev-1"))).toEqual([]);

      // New HTTP request is immediately refused (403 or closed by proxy)
      const afterStatus = await fetch(`http://127.0.0.1:${granted.port}/json/list?token=${token}&session=s-rev`)
        .then((r) => r.status)
        .catch(() => 0);
      expect(afterStatus).not.toBe(200);

      // Existing live CDP WebSocket is closed by bridge host's revoke sweep (<= 3.5s)
      const code = await Promise.race([
        wsClosed,
        new Promise<number>((resolve) => setTimeout(() => resolve(-1), 3_500)),
      ]);
      expect(code).not.toBe(-1);
    } finally {
      try { ws.close(); } catch { /* ignore */ }
      closePeerBrowserProxy("shared-rev-1");
      ext.ws.close();
      await host.close();
    }
  });

  test("direct link renewal preserves session tab ownership across new grant tokens", async () => {
    const port = await freePort();
    const host = await startBridgeHost({ port, token: TEST_TOKEN, hostClients: () => readBridgeState()?.hostClients ?? {} });
    const ext = await new FakeExtension([]).connect(host.port);
    writeBridgeState({ port, token: TEST_TOKEN, hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });

    const tok1 = crypto.randomBytes(32).toString("hex");
    const tok2 = crypto.randomBytes(32).toString("hex");
    const h1 = hashHostToken(tok1);
    const h2 = hashHostToken(tok2);
    registerHostClientHash(`peer-aws-renew-${h1.slice(0, 8)}`, "peer aws", h1);
    const proxy = await openPeerBrowserProxy({ bindIp: "127.0.0.1", allowFrom: "127.0.0.1", targetPort: port });

    try {
      // Session opens a tab under grant token 1
      const c1 = await CdpConnection.fromPort({ host: "127.0.0.1", port: proxy.port, token: tok1, session: "sess-renew-real" });
      const created = await c1.send<{ targetId: string }>("Target.createTarget", { url: "https://example.com/renew" });
      c1.close();

      // Link renews 25 minutes later with a fresh token hash under the same device
      registerHostClientHash(`peer-aws-renew-${h2.slice(0, 8)}`, "peer aws", h2);
      const listRes = await fetch(`http://127.0.0.1:${proxy.port}/json/list?token=${tok2}&session=sess-renew-real`);
      expect(listRes.status).toBe(200);
      const tabs = (await listRes.json()) as Array<{ id: string }>;
      expect(tabs.some((t) => t.id === created.targetId)).toBe(true);

      // Claiming our own tab via grantTab({ own: true }) under the renewed token succeeds (no 403)
      const owned = await grantTab({ host: "127.0.0.1", port: proxy.port, token: tok2 }, "sess-renew-real", created.targetId, { own: true });
      expect(owned).toBe(true);
    } finally {
      proxy.close();
      ext.ws.close();
      await host.close();
    }
  });

  test("three consecutive ensurePinnedTab calls succeed over a non-127.0.0.1 direct peer link (host never dropped)", async () => {
    // Pick a real non-loopback IPv4 interface on this machine so any accidental
    // fallback to 127.0.0.1 hits ECONNREFUSED immediately.
    const nonLoopbackIp = Object.values(os.networkInterfaces())
      .flat()
      .find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    if (!nonLoopbackIp) return; // isolated container with no non-loopback IPv4

    const port = await freePort();
    const tok = crypto.randomBytes(32).toString("hex");
    const hash = hashHostToken(tok);
    const hostId = `peer-lanbox-${hash.slice(0, 8)}`;
    // Keep the simulated Mac's hostClients in memory so the simulated cloud
    // host's `codecastDir` has no local paired human bridge.json.
    const macClients = { [hostId]: { hash, label: "peer lanbox", mintedAt: Date.now() } };
    const host = await startBridgeHost({ port, token: TEST_TOKEN, hostClients: () => macClients });
    const ext = await new FakeExtension([]).connect(host.port);

    const proxy = await openPeerBrowserProxy({ bindIp: nonLoopbackIp, allowFrom: nonLoopbackIp, targetPort: port });
    const prevCloud = process.env.CODECAST_CLOUD;
    process.env.CODECAST_CLOUD = "1";
    try {
      const peerHome = path.join(codecastDir.dir, "browser");
      writePeerLinkFile({
        v: 1,
        host: nonLoopbackIp,
        port: proxy.port,
        token: tok,
        hostId,
        laptop: "Mac-LAN",
        device: "mac-lan-1",
        linkedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }, peerHome);
      const picked = await selectHostBrowser();
      expect(picked?.mode).toBe("laptop");

      const sess = `peer-nonloop-${Date.now()}-real`;
      const r1 = await ensurePinnedTab(sess, "https://example.com/1");
      const bound1 = readBoundTarget(sess);
      expect(r1).toBe(true);
      expect(bound1).toBeTruthy();

      // Second and third consecutive commands MUST reuse the non-loopback host (never ECONNREFUSED on 127.0.0.1)
      // ensurePinnedTab returns false when the existing bound tab is still alive and reused.
      const r2 = await ensurePinnedTab(sess);
      const r3 = await ensurePinnedTab(sess);
      expect(r2).toBe(false);
      expect(r3).toBe(false);
      expect(readBoundTarget(sess)).toBe(bound1);

      const listed = await listCastTabs({ host: nonLoopbackIp, port: proxy.port, token: tok });
      expect(listed.some((t) => t.targetId === bound1)).toBe(true);
    } finally {
      delete process.env.CODECAST_CLOUD;
      await selectHostBrowser(() => {});
      if (prevCloud !== undefined) process.env.CODECAST_CLOUD = prevCloud;
      proxy.close();
      ext.ws.close();
      await host.close();
    }
  });

  test("refuses shared host unless explicitly opted in on this desktop", async () => {
    writeBridgeState({ port: 41729, token: "a".repeat(64), hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
    const tokenHash = hashHostToken("secret");
    const denied = await handlePeerBrowserLinkCommand(
      JSON.stringify({ requester_device_id: "shared-team-1", requester_shared: true, token_hash: tokenHash, tailnet: { ip: "100.64.0.9", name: "aws.ts.net." } }),
      { isCloudHost: () => false, isPeerOff: () => false, isBridgeReady: () => true, bridgePort: () => 41729 },
    );
    expect(denied.error).toContain("not opted in");

    allowPeerBrowserDevice("shared-team-1");
    expect(isPeerDeviceAllowed("shared-team-1", true)).toBe(true);
    disallowPeerBrowserDevice("shared-team-1");
    expect(isPeerDeviceAllowed("shared-team-1", true)).toBe(false);
  });

  test("returns direct_unavailable when peer belongs to a different Tailscale user", async () => {
    const tokenHash = hashHostToken("secret");
    const status = {
      BackendState: "Running",
      Self: { DNSName: "mac.ts.net.", TailscaleIPs: ["100.64.0.2"], UserID: 7 },
      Peer: {
        aws: { DNSName: "aws.ts.net.", TailscaleIPs: ["100.64.0.9"], Online: true, UserID: 99 },
      },
    };
    const out = await handlePeerBrowserLinkCommand(
      JSON.stringify({ requester_device_id: "aws128gb", token_hash: tokenHash, tailnet: { ip: "100.64.0.9", name: "aws.ts.net." } }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        bridgePort: () => 41729,
        tailnetStatus: async () => status,
      },
    );
    expect(out.error).toBeUndefined();
    expect(JSON.parse(out.result!)).toMatchObject({ ok: false, direct_unavailable: true });
  });

  test("concurrent peer_browser_link renewals from the same host share one live proxy without cutting open connections", async () => {
    let opens = 0;
    let closes = 0;
    let touches = 0;
    const registered: Array<{ hostId: string; hash: string }> = [];
    const revoked: Array<{ hostId: string; hash: string }> = [];
    const deps = {
      isCloudHost: () => false,
      isPeerOff: () => false,
      isBridgeReady: () => true,
      bridgePort: () => 55756,
      tailnetStatus: async () => ({
        BackendState: "Running",
        Self: { TailscaleIPs: ["100.64.0.2"], DNSName: "mac.ts.net.", UserID: 42 },
        Peer: { p1: { TailscaleIPs: ["100.64.0.10"], DNSName: "aws.ts.net.", UserID: 42, Online: true } },
      }),
      bindAddress: () => ({ ok: true as const, ip: "100.64.0.2" }),
      firewallBlocks: async () => false,
      registerHash: (hostId: string, _label: string, hash: string) => { registered.push({ hostId, hash }); },
      revokeHash: (hostId: string, hash: string) => { revoked.push({ hostId, hash }); },
      openProxy: async (opts: any) => {
        opens++;
        return {
          port: 55111,
          bindIp: opts.bindIp,
          allowFrom: opts.allowFrom,
          targetPort: opts.targetPort,
          touch: () => { touches++; },
          close: () => { closes++; },
        };
      },
      label: () => "Ashot Main Mac",
      selfDeviceId: () => "76e7d3d6",
    };

    try {
      const r1 = await handlePeerBrowserLinkCommand(
        JSON.stringify({ requester_device_id: "aws-shared-live", requester_shared: false, token_hash: "a".repeat(64), tailnet: { ip: "100.64.0.10", name: "aws.ts.net." } }),
        deps,
      );
      const r2 = await handlePeerBrowserLinkCommand(
        JSON.stringify({ requester_device_id: "aws-shared-live", requester_shared: false, token_hash: "b".repeat(64), tailnet: { ip: "100.64.0.10", name: "aws.ts.net." } }),
        deps,
      );
      const p1 = JSON.parse(r1.result!);
      const p2 = JSON.parse(r2.result!);
      expect(p1.ok).toBe(true);
      expect(p2.ok).toBe(true);
      expect(p1.port).toBe(55111);
      expect(p2.port).toBe(55111);
      expect(p1.host_id).not.toBe(p2.host_id);
      expect(opens).toBe(1);
      expect(closes).toBe(0);
      expect(touches).toBe(1);
      expect(registered).toHaveLength(2);
    } finally {
      closePeerBrowserProxy("aws-shared-live");
    }
    expect(closes).toBe(1);
    expect(revoked).toHaveLength(2);
  });
});

describe("handlePeerBrowserExecCommand", () => {
  test("runs validated cast browser verb in isolated session env, relays screenshots, and blocks recursive relay", async () => {
    const shotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-mac-shots-"));
    const localShotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-host-shots-"));
    const shotPath = path.join(shotsDir, "cast-shot-123.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
    fs.writeFileSync(shotPath, pngBytes);
    try {
      let seenArgs: string[] = [];
      let seenEnv: Record<string, string> | undefined;
      const out = await handlePeerBrowserExecCommand(
        JSON.stringify({
          requester_device_id: "aws128gb9999",
          requester_shared: false,
          argv: ["open", "https://www.upwork.com/nx/wm/client/contracts/45099643"],
          expires_at: Date.now() + 60_000,
          conversation_id: "jx79c4v",
          session_key: "sess-1",
        }),
        {
          isCloudHost: () => false,
          isPeerOff: () => false,
          isBridgeReady: () => true,
          shotsDir: () => shotsDir,
          runCastCommand: async (args, opts) => {
            seenArgs = args;
            seenEnv = opts.env;
            return {
              code: 0,
              stdout: `✓ Upwork\n${shotPath}\n${inlineImageMarker(shotPath)}\n`,
              stderr: "",
            };
          },
          label: () => "Camerons-Mac-mini",
          selfDeviceId: () => "7f1f14f4",
        },
      );
      expect(out.error).toBeUndefined();
      expect(seenArgs).toEqual(["browser", "open", "https://www.upwork.com/nx/wm/client/contracts/45099643"]);
      expect(seenEnv?.CAST_BROWSER_NO_PEER_RELAY).toBe("1");
      expect(seenEnv?.CAST_SESSION_ID).toBe("peer-aws128gb-sess-1");
      expect(seenEnv?.CODECAST_CONVERSATION_ID).toBe("jx79c4v");
      expect(seenEnv?.CLAUDE_CODE_SESSION_ID).toBeUndefined();

      const parsed = JSON.parse(out.result!);
      expect(parsed.images).toHaveLength(1);
      expect(parsed.images[0].remotePath).toBe(shotPath);

      // Materializing on the requesting host writes the local image and rewrites both the plain path and inline marker
      const localPath = path.join(localShotsDir, "relayed-shot.png");
      const rewritten = materializeRelayedImages(parsed.stdout, parsed.images, () => localPath);
      expect(rewritten).toContain(localPath);
      expect(rewritten).toContain(inlineImageMarker(localPath));
      expect(rewritten).not.toContain(shotPath);
      expect(fs.readFileSync(localPath).equals(pngBytes)).toBe(true);

      // collectRelayedShots never reads files outside shotsDir
      expect(collectRelayedShots(inlineImageMarker("/etc/passwd"), shotsDir)).toEqual([]);
    } finally {
      fs.rmSync(shotsDir, { recursive: true, force: true });
      fs.rmSync(localShotsDir, { recursive: true, force: true });
    }
  });

  test("refuses every file/stdin/do bypass before running cast browser", async () => {
    let called = false;
    const run = async (argv: string[]) => handlePeerBrowserExecCommand(
      JSON.stringify({ requester_device_id: "aws128gb", argv }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        runCastCommand: async () => { called = true; return { code: 0, stdout: "", stderr: "" }; },
      },
    );
    for (const argv of [
      ["shot", "--out", "/tmp/evil.png"],
      ["shot", "/tmp/evil.png"],
      ["shot", "-o/tmp/evil.png"],
      ["do", "upload #e1 /etc/passwd"],
      ["do", "shot -o /tmp/evil.png"],
      ["do", "-"],
      ["eval", "--file", "/etc/passwd"],
      ["eval", "--stdin"],
      ["fill", "#e1", "--stdin"],
      ["extension", "setup"],
    ]) {
      const res = await run(argv);
      expect(res.error).toBeTruthy();
    }
    expect(called).toBe(false);
  });

  test("refuses expired commands so timed-out calls never run late", async () => {
    let called = false;
    const out = await handlePeerBrowserExecCommand(
      JSON.stringify({
        requester_device_id: "aws128gb",
        argv: ["click", "#e14"],
        expires_at: 1000,
      }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        now: () => 2000,
        runCastCommand: async () => { called = true; return { code: 0, stdout: "", stderr: "" }; },
      },
    );
    expect(out.error).toContain("expired");
    expect(called).toBe(false);
  });

  test("refuses shared host that has not been opted in on this desktop", async () => {
    const out = await handlePeerBrowserExecCommand(
      JSON.stringify({ requester_device_id: "shared-aws", requester_shared: true, argv: ["open", "https://upwork.com"] }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        runCastCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      },
    );
    expect(out.error).toContain("not opted in");
  });

  test("budgets combined stdout + two 440 KB screenshots under Convex 1 MiB limit", async () => {
    const shotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-budget-shots-"));
    const shot1 = path.join(shotsDir, "shot1.png");
    const shot2 = path.join(shotsDir, "shot2.png");
    // Two 440 KB non-image blobs (sips can't shrink random bytes, so both would
    // base64-encode to ~1.17 MiB if not budgeted together).
    fs.writeFileSync(shot1, crypto.randomBytes(440_000));
    fs.writeFileSync(shot2, crypto.randomBytes(440_000));
    try {
      const out = await handlePeerBrowserExecCommand(
        JSON.stringify({
          requester_device_id: "aws128gb9999",
          requester_shared: false,
          argv: ["do", "open https://example.com", "shot", "shot"],
          expires_at: Date.now() + 60_000,
        }),
        {
          isCloudHost: () => false,
          isPeerOff: () => false,
          isBridgeReady: () => true,
          shotsDir: () => shotsDir,
          runCastCommand: async () => ({
            code: 0,
            stdout: `${"a".repeat(50_000)}\n${shot1}\n${shot2}\n`,
            stderr: "",
          }),
          label: () => "Camerons-Mac-mini",
          selfDeviceId: () => "7f1f14f4",
        },
      );
      expect(out.error).toBeUndefined();
      expect(out.result).toBeTruthy();
      const totalBytes = Buffer.byteLength(out.result!, "utf8");
      expect(totalBytes).toBeLessThanOrEqual(MAX_RELAY_RESULT_BYTES);
      expect(totalBytes).toBeLessThan(1_048_576);
      const parsed = JSON.parse(out.result!);
      expect(parsed.images.length).toBeLessThanOrEqual(1);
    } finally {
      fs.rmSync(shotsDir, { recursive: true, force: true });
    }
  });

  test("reports page_opened: true when `do` opens a page and a later step fails, and false when open fails", async () => {
    let seenMarker = "";
    const partial = await handlePeerBrowserExecCommand(
      JSON.stringify({ requester_device_id: "cloud-do-1", requester_shared: false, argv: ["do", "open https://a.test", "click #e99"] }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isDeviceAllowed: () => true,
        isBridgeReady: () => true,
        runCastCommand: async (_args, opts) => {
          seenMarker = opts.env?.[PAGE_OPENED_MARKER_ENV] ?? "";
          // Simulate step 1 (`open`) succeeding -> writes marker, then step 2 (`click #e99`) failing -> exit 1
          const prev = process.env[PAGE_OPENED_MARKER_ENV];
          process.env[PAGE_OPENED_MARKER_ENV] = seenMarker;
          try { recordActiveBrowserPageOpened(); } finally {
            if (prev === undefined) delete process.env[PAGE_OPENED_MARKER_ENV];
            else process.env[PAGE_OPENED_MARKER_ENV] = prev;
          }
          return { code: 1, stdout: "› open https://a.test\n✗ click #e99\n", stderr: "" };
        },
        label: () => "Mac-Mini",
        selfDeviceId: () => "mac-1",
      },
    );
    expect(partial.error).toBeUndefined();
    const parsedPartial = JSON.parse(partial.result!);
    expect(parsedPartial.code).toBe(1);
    expect(parsedPartial.page_opened).toBe(true);
    expect(fs.existsSync(seenMarker)).toBe(false); // marker cleaned up

    const failedOpen = await handlePeerBrowserExecCommand(
      JSON.stringify({ requester_device_id: "cloud-do-1", requester_shared: false, argv: ["open", "https://nope.invalid"] }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isDeviceAllowed: () => true,
        isBridgeReady: () => true,
        runCastCommand: async () => ({ code: 1, stdout: "", stderr: "navigation failed" }),
        label: () => "Mac-Mini",
        selfDeviceId: () => "mac-1",
      },
    );
    expect(JSON.parse(failedOpen.result!).page_opened).toBe(false);

    // Route function pins relay on partial `do` failure (pageOpened: true) from BOTH a fresh session and a host session
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-r8-${process.pid}-${Date.now()}`));
    const relayedVerbs: string[] = [];
    const base = {
      hostHasNoHumanChrome: () => true,
      isCloudHost: () => true,
      selectHostBrowser: async () => null,
      peerEnabled: () => true,
      tryPeerLink: async () => ({ mode: "relay" as const }),
      stickySession: sticky,
      tryPeerExec: async ({ argv }: { argv: string[] }) => {
        relayedVerbs.push(argv[0]!);
        return argv[0] === "do"
          ? { mode: "executed" as const, code: 1, stdout: "opened then failed", stderr: "", laptop: "Mac-Mini", device: "mac-1", pageOpened: true }
          : { mode: "executed" as const, code: 0, stdout: "snap", stderr: "", laptop: "Mac-Mini", device: "mac-1", pageOpened: false };
      },
    };

    // Fresh session: bare `do` opens then fails -> next bare `snapshot` MUST relay to Mac
    await resolveCloudBrowserRoute(
      { verb: "do", on: undefined, sessionKey: "sess-fresh-partial" },
      { ...base, rawArgv: () => ["do", "open https://a.test", "click #e99"] },
    );
    expect(sticky.read("sess-fresh-partial")?.mode).toBe("relay");
    const snap1 = await resolveCloudBrowserRoute(
      { verb: "snapshot", on: undefined, sessionKey: "sess-fresh-partial" },
      { ...base, rawArgv: () => ["snapshot"] },
    );
    expect(snap1.action).toBe("relayed");

    // Existing host session: `--on laptop do` opens then fails -> replaces host pin with relay, next bare `snapshot` relays to Mac
    await resolveCloudBrowserRoute({ verb: "open", on: "host", sessionKey: "sess-host-partial" }, { ...base, rawArgv: () => ["open", "https://local.test"] });
    expect(sticky.read("sess-host-partial")?.mode).toBe("host");
    await resolveCloudBrowserRoute(
      { verb: "do", on: "laptop", sessionKey: "sess-host-partial" },
      { ...base, rawArgv: () => ["do", "open https://a.test", "click #e99"] },
    );
    expect(sticky.read("sess-host-partial")?.mode).toBe("relay");
    const snap2 = await resolveCloudBrowserRoute(
      { verb: "snapshot", on: undefined, sessionKey: "sess-host-partial" },
      { ...base, rawArgv: () => ["snapshot"] },
    );
    expect(snap2.action).toBe("relayed");
    expect(relayedVerbs).toEqual(["do", "snapshot", "do", "snapshot"]);
  });

  test("ensurePinnedTab creating a blank tab does NOT prematurely pin sticky memory before navigation succeeds", async () => {
    const port = await freePort();
    const host = await startBridgeHost({ port, token: TEST_TOKEN });
    const ext = await new FakeExtension([]).connect(host.port);
    const prevCloud = process.env.CODECAST_CLOUD;
    const prevNoRelay = process.env.CAST_BROWSER_NO_PEER_RELAY;
    process.env.CODECAST_CLOUD = "1";
    delete process.env.CAST_BROWSER_NO_PEER_RELAY;
    try {
      const sessKey = `sess-blank-${Date.now()}`;
      const sticky = filePeerSessionStickyStore();
      // Start with an existing laptop link remembered for this session
      sticky.write(sessKey, { mode: "link", laptop: "MacBook-Pro", at: Date.now() });
      // Arm pre-action for `--on host open https://nope.invalid` (deferLocalRecord: true)
      await runCloudBrowserPreAction({
        verb: "open",
        on: "host",
        sessionKey: sessKey,
        selectHostBrowser,
        die: (m) => { throw new Error(m); },
      });
      // Real ensurePinnedTab creates a blank tab in Chrome BEFORE navigation
      writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now(), hostChrome: true });
      const created = await ensurePinnedTab(`${sessKey}-real`, "https://nope.invalid");
      expect(created).toBe(true);
      // Sticky memory MUST still be `link` because navigation has NOT succeeded yet!
      expect(sticky.read(sessKey)?.mode).toBe("link");
    } finally {
      clearActiveBrowserRouteRecord();
      delete process.env.CODECAST_CLOUD;
      await selectHostBrowser(() => {});
      if (prevCloud !== undefined) process.env.CODECAST_CLOUD = prevCloud;
      if (prevNoRelay === undefined) delete process.env.CAST_BROWSER_NO_PEER_RELAY;
      else process.env.CAST_BROWSER_NO_PEER_RELAY = prevNoRelay;
      ext.ws.close();
      await host.close();
    }
  });
});

describe("real parser parity for validatePeerBrowserArgv", () => {
  test("matches SHOT_FLAGS: every non-output flag passes, every output flag fails", () => {
    for (const [flag, spec] of Object.entries(SHOT_FLAGS)) {
      const argv = spec.value ? ["shot", flag, "value"] : ["shot", flag];
      const check = validatePeerBrowserArgv(argv);
      if (spec.key === "out") {
        expect(check.ok).toBe(false);
      } else {
        expect(check).toEqual({ ok: true, verb: "shot" });
      }
    }
  });

  test("rejects apostrophe-in-word do shot and eval -b --file that real parsers would act on", () => {
    // Confirm the real `tokenize` + `parseShotArgs` WOULD extract out=/tmp/x.png
    const trickyStep = "shot -s a'b --out=/tmp/x.png'";
    const tokens = tokenize(trickyStep);
    const parsedShot = parseShotArgs(tokens.slice(1));
    expect("opts" in parsedShot && parsedShot.opts.out).toBe("/tmp/x.png");
    // And validatePeerBrowserArgv rejects it using the exact same tokenizer!
    expect(validatePeerBrowserArgv(["do", trickyStep]).ok).toBe(false);

    // Confirm real `readEvalScript` WOULD read a local file when passed `-b --file <path>`
    const secretFile = path.join(os.tmpdir(), `cast-eval-parity-${process.pid}.txt`);
    fs.writeFileSync(secretFile, "SECRET_TOKEN");
    try {
      expect(readEvalScript(["-b", "--file", secretFile], null)).toBe("SECRET_TOKEN");
      expect(validatePeerBrowserArgv(["eval", "-b", "--file", secretFile]).ok).toBe(false);
      expect(validatePeerBrowserArgv(["do", `eval -b --file ${secretFile}`]).ok).toBe(false);
    } finally {
      fs.rmSync(secretFile, { force: true });
    }
  });
});
