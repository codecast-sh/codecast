/**
 * Where a headed Chrome paints on Linux: agents on a cloud host inherit a
 * daemon environment with no DISPLAY, and a headed launch there died before
 * CDP came up. It lands on the host's Xvfb when that is up, else headless.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { hasLinuxDesktopDisplay, isCloudBrowserHost, isScreenlessLinux, linuxDisplayPlan, SCREEN_DISPLAY, xSocketPath } from "./hostScreen.js";
import { BRIDGE_DEFAULT_PORT } from "./bridge/protocol.js";
import { ensureBridgeConfig, isLocalRealBrowserReady, readBridgeState, REMOTE_BRIDGE_PORT_BASE, REMOTE_BRIDGE_PORT_SPAN, startBridgeHost, writeBridgeState } from "./bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "./bridge/host.testutil.js";
import { hashHostToken } from "./bridge/hostClients.js";
import { mintPairingCode } from "./bridge/pairing.js";
import { hostHasNoHumanChrome, hostOwnsBrowser, realModeHint, selectHostBrowser, stickyTarget } from "./bridge/real.js";
import { freePort } from "./instance.js";
import { writePeerLinkFile } from "../peer/browserClient.js";
import { landingSignInNote } from "./cliEngine.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";

const xvfbUp = (p: string) => p === "/tmp/.X11-unix/X99";
const noX = () => false;

describe("linuxDisplayPlan", () => {
  test("no DISPLAY on a host with Xvfb: the host's screen", () => {
    expect(linuxDisplayPlan({}, false, xvfbUp)).toEqual({ display: SCREEN_DISPLAY, headless: false });
  });
  test("no DISPLAY and no X server: headless instead of a launch that dies", () => {
    expect(linuxDisplayPlan({}, false, noX)).toEqual({ display: null, headless: true });
  });
  test("a desktop session's own display is left alone", () => {
    expect(linuxDisplayPlan({ DISPLAY: ":0" }, false, xvfbUp)).toEqual({ display: null, headless: false });
    expect(linuxDisplayPlan({ WAYLAND_DISPLAY: "wayland-0" }, false, noX)).toEqual({ display: null, headless: false });
  });
  test("an asked-for headless launch stays headless", () => {
    expect(linuxDisplayPlan({}, true, xvfbUp)).toEqual({ display: null, headless: true });
  });
  test("the socket path drops the colon and any screen number", () => {
    expect(xSocketPath(":99")).toBe("/tmp/.X11-unix/X99");
    expect(xSocketPath(":1.0")).toBe("/tmp/.X11-unix/X1");
  });
});

describe("isCloudBrowserHost / shared & screenless Linux hosts (ct-111228, ct-112196)", () => {
  let codecastDir: IsolatedCodecastDir;
  let prevCloud: string | undefined;
  let prevBridgePort: string | undefined;

  beforeEach(() => {
    codecastDir = isolateCodecastDir("cast-hostscreen-");
    prevCloud = process.env.CODECAST_CLOUD;
    prevBridgePort = process.env.CAST_BRIDGE_PORT;
    delete process.env.CODECAST_CLOUD;
    delete process.env.CAST_BRIDGE_PORT;
  });

  afterEach(() => {
    if (prevCloud === undefined) delete process.env.CODECAST_CLOUD;
    else process.env.CODECAST_CLOUD = prevCloud;
    if (prevBridgePort === undefined) delete process.env.CAST_BRIDGE_PORT;
    else process.env.CAST_BRIDGE_PORT = prevBridgePort;
    codecastDir.restore();
  });

  test("recognises remote devices, CODECAST_CLOUD=1, shared Linux hosts, and screenless Linux (excluding WSL and live Linux desktops)", () => {
    expect(isScreenlessLinux({}, "linux", false, false)).toBe(true);
    expect(isScreenlessLinux({}, "linux", false, true)).toBe(false);
    expect(isScreenlessLinux({ DISPLAY: ":0" }, "linux", false, false)).toBe(false);
    expect(isScreenlessLinux({ WSL_DISTRO_NAME: "Ubuntu" }, "linux", undefined, false)).toBe(false);
    expect(isScreenlessLinux({ WSL_INTEROP: "/run/WSL/1_interop" }, "linux", undefined, false)).toBe(false);
    expect(isScreenlessLinux({}, "linux", true, false)).toBe(false);
    expect(isScreenlessLinux({}, "darwin")).toBe(false);

    expect(isCloudBrowserHost({}, { isRemote: true, platform: "darwin", sharedMarker: false })).toBe(true);
    expect(isCloudBrowserHost({ CODECAST_CLOUD: "1" }, { isRemote: false, platform: "linux", sharedMarker: false, desktopDisplay: true })).toBe(true);
    expect(isCloudBrowserHost({ DISPLAY: ":0" }, { isRemote: false, platform: "linux", sharedMarker: true })).toBe(true);
    expect(isCloudBrowserHost({}, { isRemote: false, platform: "linux", sharedMarker: false, desktopDisplay: false })).toBe(true);
    expect(isCloudBrowserHost({}, { isRemote: false, platform: "linux", sharedMarker: false, desktopDisplay: true })).toBe(false);
    expect(isCloudBrowserHost({ WSL_DISTRO_NAME: "Ubuntu" }, { isRemote: false, platform: "linux", sharedMarker: false, desktopDisplay: false })).toBe(false);
    expect(isCloudBrowserHost({ DISPLAY: ":0" }, { isRemote: false, platform: "linux", sharedMarker: false, desktopDisplay: false })).toBe(false);
    expect(isCloudBrowserHost({}, { isRemote: false, platform: "darwin", sharedMarker: false })).toBe(false);
  });

  test("unpaired Linux desktop without DISPLAY is detected via live X11/Wayland sockets (ignoring cloud Xvfb :99)", async () => {
    const empty = () => [] as string[];
    expect(hasLinuxDesktopDisplay({}, empty, 1000)).toBe(false);
    // Cloud Xvfb :99 alone is NOT a desktop display
    expect(hasLinuxDesktopDisplay({}, (d) => (d === "/tmp/.X11-unix" ? ["X99"] : []), 1000)).toBe(false);
    // Live X11 desktop socket (:0 or :1) IS a desktop display even without DISPLAY in env
    expect(hasLinuxDesktopDisplay({}, (d) => (d === "/tmp/.X11-unix" ? ["X99", "X0"] : []), 1000)).toBe(true);
    // Live Wayland socket in XDG_RUNTIME_DIR or /run/user/<uid> IS a desktop display; lock files are ignored
    expect(hasLinuxDesktopDisplay({}, (d) => (d === "/run/user/1000" ? ["wayland-0.lock", "bus"] : []), 1000)).toBe(false);
    expect(hasLinuxDesktopDisplay({}, (d) => (d === "/run/user/1000" ? ["wayland-0"] : []), 1000)).toBe(true);
    expect(hasLinuxDesktopDisplay({ XDG_RUNTIME_DIR: "/run/custom" }, (d) => (d === "/run/custom" ? ["wayland-1"] : []), 1000)).toBe(true);

    // Real unix domain socket check (fs.lstatSync().isSocket()): regular files and Xvfb :99 do not match, live desktop sockets do
    const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wl-"));
    const x11Dir = path.join(tmpRuntime, "x11");
    fs.mkdirSync(x11Dir, { recursive: true });
    const sockPath = path.join(tmpRuntime, "wayland-0");
    const xvfbSock = path.join(x11Dir, "X99");
    const desktopX11Sock = path.join(x11Dir, "X0");
    const listen = (p: string) => new Promise<net.Server>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(p, () => resolve(s));
    });
    const servers: net.Server[] = [];
    try {
      fs.writeFileSync(sockPath, "not-a-socket");
      servers.push(await listen(xvfbSock));
      expect(hasLinuxDesktopDisplay({ XDG_RUNTIME_DIR: tmpRuntime }, undefined, null, x11Dir)).toBe(false);
      fs.rmSync(sockPath);
      servers.push(await listen(sockPath));
      expect(hasLinuxDesktopDisplay({ XDG_RUNTIME_DIR: tmpRuntime }, undefined, null, x11Dir)).toBe(true);
      await new Promise<void>((r) => servers.pop()!.close(() => r()));
      expect(hasLinuxDesktopDisplay({ XDG_RUNTIME_DIR: tmpRuntime }, undefined, null, x11Dir)).toBe(false);
      servers.push(await listen(desktopX11Sock));
      expect(hasLinuxDesktopDisplay({ XDG_RUNTIME_DIR: tmpRuntime }, undefined, null, x11Dir)).toBe(true);
    } finally {
      for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
      fs.rmSync(tmpRuntime, { recursive: true, force: true });
    }
  });

  test("pairing a human Chrome profile clears stale hostChrome flag so target and peer readiness recover", async () => {
    process.env.CODECAST_CLOUD = "1";
    const port = await freePort();
    const host = await startBridgeHost({ port, token: TEST_TOKEN });
    let extHost: FakeExtension | null = null;
    let extHuman: FakeExtension | null = null;
    try {
      // Simulate a stale hostChrome: true left in bridge.json
      writeBridgeState({ port, token: TEST_TOKEN, hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now(), hostChrome: true });
      expect(hostHasNoHumanChrome()).toBe(true);
      expect(hostOwnsBrowser()).toBe(true);
      expect(isLocalRealBrowserReady()).toBe(false);

      // A hostExtension.ts code (hostChrome: true) keeps hostChrome set
      const hostCode = mintPairingCode(null, Date.now(), { hostChrome: true });
      extHost = await new FakeExtension([]).connect(port, {}, { mode: "code", key: "host_managed_profile_key_01", code: hostCode });
      expect(readBridgeState()?.hostChrome).toBe(true);
      expect(hostHasNoHumanChrome()).toBe(true);
      expect(isLocalRealBrowserReady()).toBe(false);

      // A human setup code clears hostChrome immediately on pairing exchange
      const humanCode = mintPairingCode({ dir: "Default", name: "Ashot" });
      extHuman = await new FakeExtension([]).connect(port, {}, { mode: "code", key: "human_desktop_profile_key_01", code: humanCode });
      expect(readBridgeState()?.hostChrome).toBeUndefined();
      expect(hostHasNoHumanChrome()).toBe(false);
      expect(hostOwnsBrowser()).toBe(false);
      expect(stickyTarget("s-desktop")).toBe("real");
      expect(isLocalRealBrowserReady()).toBe(true);
    } finally {
      extHost?.ws.close();
      extHuman?.ws.close();
      await host.close();
    }
  });

  test("paired human Chrome on a cloud/headless box keeps human sign-in advice and reports isLocalRealBrowserReady()", () => {
    process.env.CODECAST_CLOUD = "1";
    // Ordinary non-login pages on a shared host return null (never treated as sign-in pages)
    for (const u of ["https://example.com/", "https://github.com/dev", "http://127.0.0.1:3000/dashboard", "about:blank"]) {
      expect(landingSignInNote(u, { real: false, owner: "s-1", signin: null })).toBeNull();
    }
    // Unpaired box on a real sign-in URL -> has no human Chrome, not ready as a peer desktop, shows shared-host sign-in hint
    expect(hostHasNoHumanChrome()).toBe(true);
    expect(isLocalRealBrowserReady()).toBe(false);
    expect(landingSignInNote("https://upwork.com/ab/account-security/login", { real: false, owner: "s-1", signin: null })).toContain("shared host's browser");

    // Paired human Chrome (no hostChrome flag, live hostPid, extensionConnected: true) -> keeps human advice & reports ready
    writeBridgeState({ port: BRIDGE_DEFAULT_PORT, token: "t".repeat(64), hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
    expect(hostHasNoHumanChrome()).toBe(false);
    expect(isLocalRealBrowserReady()).toBe(true);
    const note = landingSignInNote("https://upwork.com/ab/account-security/login", { real: true, owner: "s-1", signin: null });
    expect(note).toContain("human's own Chrome");
    expect(note).not.toContain("shared host's browser");

    // Host-managed Chrome (hostChrome: true) is NOT a human's desktop browser
    writeBridgeState({ port: 41234, token: "t".repeat(64), hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now(), hostChrome: true });
    expect(hostHasNoHumanChrome()).toBe(true);
    expect(isLocalRealBrowserReady()).toBe(false);
  });

  test("shared host driving a live laptop/peer link gets human Chrome sign-in advice (not shared-host peer allow)", async () => {
    process.env.CODECAST_CLOUD = "1";
    const port = await freePort();
    const tok = "a".repeat(64);
    const hash = hashHostToken(tok);
    const hostId = `peer-linktest-${hash.slice(0, 8)}`;
    const macClients = { [hostId]: { hash, label: "peer linktest", mintedAt: Date.now() } };
    const host = await startBridgeHost({ port, token: TEST_TOKEN, hostClients: () => macClients });
    const ext = await new FakeExtension([]).connect(host.port);
    try {
      writePeerLinkFile({
        v: 1,
        host: "127.0.0.1",
        port: host.port,
        token: tok,
        hostId,
        laptop: "Test-Mac",
        device: "mac-1",
        linkedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
      const picked = await selectHostBrowser(() => {});
      expect(picked?.mode).toBe("laptop");
      expect(hostOwnsBrowser()).toBe(false);
      expect(landingSignInNote("https://example.com/", { real: true, owner: "s-link", signin: null })).toBeNull();
      const loginNote = landingSignInNote("https://github.com/login", { real: true, owner: "s-link", signin: null });
      expect(loginNote).toContain("human's own Chrome");
      expect(loginNote).not.toContain("shared host's browser");
      expect(loginNote).not.toContain("peer allow");
    } finally {
      await selectHostBrowser(() => {}, "host", { explicitDestination: false });
      ext.ws.close();
      await host.close();
    }
  });

  test("a shared cloud host (CODECAST_CLOUD=1, not is_remote) owns its browser, suppresses realModeHint, and relocates stuck port 41729", () => {
    process.env.CODECAST_CLOUD = "1";
    // Simulate a stuck bridge.json written by an earlier CLI on Union AWS 128GB
    writeBridgeState({ port: BRIDGE_DEFAULT_PORT, token: "t".repeat(64) });
    expect(hostOwnsBrowser()).toBe(true);
    expect(realModeHint("s-shared")).toBeNull();

    const cfg = ensureBridgeConfig();
    expect(cfg.port).not.toBe(BRIDGE_DEFAULT_PORT);
    expect(cfg.port).toBeGreaterThanOrEqual(REMOTE_BRIDGE_PORT_BASE);
    expect(cfg.port).toBeLessThan(REMOTE_BRIDGE_PORT_BASE + REMOTE_BRIDGE_PORT_SPAN);

    // Explicit CAST_BRIDGE_PORT override also relocates an unpaired config
    process.env.CAST_BRIDGE_PORT = "41234";
    expect(ensureBridgeConfig().port).toBe(41234);
  });
});
