import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { CdpConnection, browserSocketUrl } from "../browser/cdp.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { probeLaptopLink, readLaptopLinks } from "../browser/bridge/laptopLink.js";
import { readBridgeState, registerHostClientHash, startBridgeHost, writeBridgeState } from "../browser/bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "../browser/bridge/host.testutil.js";
import { freePort } from "../browser/instance.js";
import { handlePeerBrowserLinkCommand, openPeerBrowserProxy, rewriteProxyRequestHead } from "./browserGrant.js";
import { handlePeerBrowserExecCommand } from "./browserExec.js";
import { stripOnFlag, writePeerLinkFile } from "./browserClient.js";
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
    }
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
      // Proof + status via probeLaptopLink
      const verdict = await probeLaptopLink(link, 5_000);
      expect(verdict.mode).toBe("laptop");
      if (verdict.mode !== "laptop") return;

      // Full CDP WebSocket over the proxy: create a tab and verify the extension received it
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

      // Spoofed Host header is rejected with 403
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
      JSON.stringify({ requester_device_id: "aws128gb", token_hash: tokenHash, tailnet: { ip: "100.64.0.9", name: "aws.ts.net." } }),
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
          return { port: 54321, bindIp: o.bindIp, allowFrom: o.allowFrom, close: () => {} };
        },
        label: () => "Camerons-Mac-mini",
        selfDeviceId: () => "7f1f14f4",
      },
    );
    expect(out.error).toBeUndefined();
    const res = JSON.parse(out.result!);
    expect(res).toMatchObject({ ok: true, ip: "100.64.0.2", port: 54321, host_id: "peer-aws128gb", laptop: "Camerons-Mac-mini" });
    expect(openedArgs).toMatchObject({ bindIp: "100.64.0.2", allowFrom: "100.64.0.9", targetPort: 41729 });
    // Bridge state holds only the hash, never the secret token
    const stored = readBridgeState()?.hostClients?.["peer-aws128gb"];
    expect(stored?.hash).toBe(tokenHash);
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
});

describe("handlePeerBrowserExecCommand", () => {
  test("runs validated cast browser verb in isolated session env and blocks recursive relay", async () => {
    let seenArgs: string[] = [];
    let seenEnv: Record<string, string> | undefined;
    const out = await handlePeerBrowserExecCommand(
      JSON.stringify({
        requester_device_id: "aws128gb9999",
        argv: ["open", "https://www.upwork.com/nx/wm/client/contracts/45099643"],
        conversation_id: "jx79c4v",
        session_key: "sess-1",
      }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        runCastCommand: async (args, opts) => {
          seenArgs = args;
          seenEnv = opts.env;
          return { code: 0, stdout: "✓ Upwork\n", stderr: "" };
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
    expect(JSON.parse(out.result!)).toMatchObject({ ok: true, code: 0, stdout: "✓ Upwork\n", laptop: "Camerons-Mac-mini" });
  });

  test("refuses forbidden flags and non-page verbs", async () => {
    const out = await handlePeerBrowserExecCommand(
      JSON.stringify({ requester_device_id: "aws128gb", argv: ["extension", "setup"] }),
      {
        isCloudHost: () => false,
        isPeerOff: () => false,
        isBridgeReady: () => true,
        runCastCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      },
    );
    expect(out.error).toContain("cannot run on a peer device");
  });

  test("refuses when peer browser access is turned off", async () => {
    const out = await handlePeerBrowserExecCommand(
      JSON.stringify({ requester_device_id: "aws128gb", argv: ["open", "https://upwork.com"] }),
      {
        isCloudHost: () => false,
        isPeerOff: () => true,
        isBridgeReady: () => true,
        runCastCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      },
    );
    expect(out.error).toContain("turned off");
  });
});

describe("peer link storage and argv helpers", () => {
  test("writePeerLinkFile is discovered by readLaptopLinks and ignores expired entries", () => {
    const home = path.join(os.tmpdir(), `cast-peer-links-${process.pid}-${Date.now()}`);
    fs.mkdirSync(home, { recursive: true });
    try {
      writePeerLinkFile({
        v: 1,
        host: "100.64.0.2",
        port: 55111,
        token: "tok-live",
        hostId: "peer-aws",
        laptop: "Camerons-Mac-mini",
        device: "7f1f14f4",
        linkedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }, home);
      writePeerLinkFile({
        v: 1,
        host: "100.64.0.3",
        port: 55222,
        token: "tok-expired",
        hostId: "peer-old",
        laptop: "Old Mac",
        device: "deadbeef",
        linkedAt: Date.now() - 120_000,
        expiresAt: Date.now() - 1_000,
      }, home);
      const links = readLaptopLinks(home, null);
      expect(links.map((l) => l.device)).toEqual(["7f1f14f4"]);
      expect(links[0]?.host).toBe("100.64.0.2");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("stripOnFlag strips --on <val> and --on=<val>", () => {
    expect(stripOnFlag(["--on", "laptop", "open", "https://upwork.com"])).toEqual(["open", "https://upwork.com"]);
    expect(stripOnFlag(["--on=Camerons-Mac-mini", "snapshot", "-i"])).toEqual(["snapshot", "-i"]);
  });
});
