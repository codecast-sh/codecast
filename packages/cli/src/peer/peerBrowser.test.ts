import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { CdpConnection, browserSocketUrl } from "../browser/cdp.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { probeLaptopLink, readLaptopLinks } from "../browser/bridge/laptopLink.js";
import {
  allowPeerBrowserDevice, disallowPeerBrowserDevice, isPeerDeviceAllowed,
  readBridgeState, registerHostClientHash, startBridgeHost, writeBridgeState,
} from "../browser/bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "../browser/bridge/host.testutil.js";
import { freePort } from "../browser/instance.js";
import { runBrowserSync } from "../browser/sync.js";
import { inlineImageMarker } from "../inlineImage.js";
import { handlePeerBrowserLinkCommand, openPeerBrowserProxy, rewriteProxyRequestHead } from "./browserGrant.js";
import { collectRelayedShots, handlePeerBrowserExecCommand } from "./browserExec.js";
import { materializeRelayedImages, resolveCloudBrowserRoute, stripOnFlag, writePeerLinkFile } from "./browserClient.js";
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
    const stored = readBridgeState()?.hostClients?.["peer-aws128gb"];
    expect(stored?.hash).toBe(tokenHash);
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
});

describe("resolveCloudBrowserRoute (cli.ts preAction routing)", () => {
  const baseDeps = () => ({
    isCloudHost: () => true,
    selectHostBrowser: async () => null,
    peerEnabled: () => true,
    tryPeerLink: async () => ({ mode: "relay" as const }),
    tryPeerExec: async () => ({ mode: "not_queued" as const, reason: "no online Mac" }),
    rawArgv: () => ["open", "https://www.upwork.com"],
    selfDeviceId: () => "aws-team-cam",
  });

  test("returns relayed result on successful peer exec", async () => {
    const res = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined },
      {
        ...baseDeps(),
        tryPeerExec: async () => ({ mode: "executed", code: 0, stdout: "✓ Upwork\n", stderr: "", laptop: "Camerons-Mac-mini", device: "7f1f14f4" }),
      },
    );
    expect(res).toEqual({ action: "relayed", code: 0, stdout: "✓ Upwork\n", stderr: "", laptop: "Camerons-Mac-mini" });
  });

  test("NEVER falls back to host Chrome when a queued command times out or fails (prevents double execution)", async () => {
    const res = await resolveCloudBrowserRoute(
      { verb: "click", on: undefined },
      {
        ...baseDeps(),
        rawArgv: () => ["click", "#e14"],
        tryPeerExec: async () => ({
          mode: "queued_failed",
          laptop: "Camerons-Mac-mini",
          mayHaveRun: true,
          reason: "Camerons-Mac-mini did not answer within 130s; the browser command may have already run",
        }),
      },
    );
    expect(res).toEqual({
      action: "error",
      message: "Camerons-Mac-mini did not answer within 130s; the browser command may have already run",
    });
  });

  test("falls back to host Chrome with approval hint when shared host is not opted in, and errors on explicit --on", async () => {
    const deps = {
      ...baseDeps(),
      tryPeerExec: async () => ({
        mode: "not_queued" as const,
        reason: "not opted in",
        needsApproval: { device_id: "7f1f14f4", label: "Camerons-Mac-mini" },
      }),
    };
    const bare = await resolveCloudBrowserRoute({ verb: "open", on: undefined }, deps);
    expect(bare.action).toBe("continue");
    if (bare.action === "continue") expect(bare.notice).toContain("cast browser extension peer allow aws-team-cam");

    const explicit = await resolveCloudBrowserRoute({ verb: "open", on: "laptop" }, deps);
    expect(explicit.action).toBe("error");
    if (explicit.action === "error") expect(explicit.message).toContain("cast browser extension peer allow aws-team-cam");
  });

  test("handles invalid relay argv (e.g. do -) cleanly: errors on --on laptop, falls back with notice on bare verb", async () => {
    const deps = { ...baseDeps(), rawArgv: () => ["do", "-"] };
    const bare = await resolveCloudBrowserRoute({ verb: "do", on: undefined }, deps);
    expect(bare.action).toBe("continue");
    if (bare.action === "continue") expect(bare.notice).toContain("stdin");

    const explicit = await resolveCloudBrowserRoute({ verb: "do", on: "laptop" }, deps);
    expect(explicit.action).toBe("error");
    if (explicit.action === "error") expect(explicit.message).toContain("stdin");
  });

  test("--on host skips peer link and relay completely", async () => {
    let linkCalled = false;
    let execCalled = false;
    const res = await resolveCloudBrowserRoute(
      { verb: "open", on: "host" },
      {
        ...baseDeps(),
        tryPeerLink: async () => { linkCalled = true; return { mode: "relay" }; },
        tryPeerExec: async () => { execCalled = true; return { mode: "not_queued", reason: "none" }; },
      },
    );
    expect(res).toEqual({ action: "continue", choice: null });
    expect(linkCalled).toBe(false);
    expect(execCalled).toBe(false);
  });

  test("shared host `cast browser sync` explains Vault sign-in and desktop peer opt-in instead of hitting requestBrowserSync", async () => {
    const errors: string[] = [];
    const code = await runBrowserSync("upwork.com", { wait: "30" }, {
      ensureBrowser: async () => {},
      me: () => null,
      isRemote: () => true,
      isSingleOwnerRemote: () => false,
      deviceId: () => "aws-team-cam",
      err: (l) => errors.push(l),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("cast vault request");
    expect(errors.join("\n")).toContain("cast browser extension peer allow aws-team-cam");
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
