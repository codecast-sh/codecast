import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { CdpConnection, browserSocketUrl } from "../browser/cdp.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { probeLaptopLink } from "../browser/bridge/laptopLink.js";
import {
  allowPeerBrowserDevice, disallowPeerBrowserDevice, isPeerDeviceAllowed,
  readBridgeState, registerHostClientHash, startBridgeHost, writeBridgeState,
} from "../browser/bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "../browser/bridge/host.testutil.js";
import { freePort } from "../browser/instance.js";
import { parseShotArgs, readEvalScript, SHOT_FLAGS } from "../browser/cliEngine.js";
import { tokenize } from "../stepBatch.js";
import { validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { inlineImageMarker } from "../inlineImage.js";
import { closePeerBrowserProxy, handlePeerBrowserLinkCommand, openPeerBrowserProxy, rewriteProxyRequestHead } from "./browserGrant.js";
import { collectRelayedShots, handlePeerBrowserExecCommand, MAX_RELAY_RESULT_BYTES } from "./browserExec.js";
import { materializeRelayedImages } from "./browserClient.js";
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
