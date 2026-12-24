import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readLaptopLinks, revokedVerdict } from "../browser/bridge/laptopLink.js";
import { runBrowserSync } from "../browser/sync.js";
import {
  fileApprovalHintTracker, filePeerSessionStickyStore,
  resolveCloudBrowserRoute, stripOnFlag, writePeerLinkFile, writeStreamAll,
} from "./browserClient.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { onPersonsMachineEachTest } from "../test-helpers/personsMachine.js";

onPersonsMachineEachTest();

let codecastDir: IsolatedCodecastDir;
beforeEach(() => { codecastDir = isolateCodecastDir("cast-peer-client-"); });
afterEach(() => codecastDir.restore());

describe("resolveCloudBrowserRoute (cli.ts preAction routing)", () => {
  const baseDeps = () => ({
    hostHasNoHumanChrome: () => true,
    isCloudHost: () => true,
    selectHostBrowser: async () => null,
    peerEnabled: () => true,
    tryPeerLink: async () => ({ mode: "relay" as const }),
    tryPeerExec: async () => ({ mode: "not_queued" as const, reason: "no online Mac" }),
    rawArgv: () => ["open", "https://www.upwork.com"],
    selfDeviceId: () => "aws-team-cam",
    stickySession: filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-${process.pid}-${Math.random()}`)),
    approvalHintTracker: fileApprovalHintTracker(path.join(os.tmpdir(), `cast-hint-${process.pid}-${Math.random()}.json`)),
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

  test("once a session has relayed, desktop going offline or a non-relayable verb errors instead of silently switching to host Chrome", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-mid-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-midway";

    const openRes = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        tryPeerExec: async () => ({ mode: "executed", code: 0, stdout: "✓ Upwork\n", stderr: "", laptop: "Camerons-Mac-mini", device: "7f1f14f4" }),
      },
    );
    expect(openRes.action).toBe("relayed");

    const offlineClick = await resolveCloudBrowserRoute(
      { verb: "click", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        rawArgv: () => ["click", "#e5"],
        tryPeerLink: async () => ({ mode: "none", reason: "Camerons-Mac-mini is offline or asleep" }),
      },
    );
    expect(offlineClick.action).toBe("error");
    if (offlineClick.action === "error") {
      expect(offlineClick.message).toContain("Camerons-Mac-mini");
      expect(offlineClick.message).toContain("--on host");
    }

    for (const verb of ["upload", "cookies", "download"]) {
      const unsafe = await resolveCloudBrowserRoute(
        { verb, on: undefined, sessionKey },
        { ...baseDeps(), stickySession: sticky, rawArgv: () => [verb] },
      );
      expect(unsafe.action).toBe("error");
      if (unsafe.action === "error") {
        expect(unsafe.message).toContain("Camerons-Mac-mini");
        expect(unsafe.message).toContain("--on host");
      }
    }

    // Explicit `--on host` intentionally switches and binds the session to host Chrome
    const switched = await resolveCloudBrowserRoute(
      { verb: "open", on: "host", sessionKey },
      { ...baseDeps(), stickySession: sticky },
    );
    expect(switched).toEqual({ action: "continue", choice: null });
    expect(sticky.read(sessionKey)?.mode).toBe("host");
  });

  test("relayed stop clears sticky peer binding", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-stop-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-stop";
    const deps = {
      ...baseDeps(),
      stickySession: sticky,
      tryPeerExec: async () => ({ mode: "executed" as const, code: 0, stdout: "ok\n", stderr: "", laptop: "Camerons-Mac-mini", device: "7f1f14f4" }),
    };
    await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey }, deps);
    const afterOpen = sticky.read(sessionKey);
    expect(afterOpen?.mode === "relay" ? afterOpen.laptop : null).toBe("Camerons-Mac-mini");
    await resolveCloudBrowserRoute({ verb: "stop", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["stop"] });
    expect(sticky.read(sessionKey)).toBeNull();
  });

  test("Linux host with a paired human Chrome (hostHasNoHumanChrome === false) keeps its local Chrome on bare verbs", async () => {
    let linkCalled = false;
    let execCalled = false;
    const res = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey: "sess-paired-linux" },
      {
        ...baseDeps(),
        hostHasNoHumanChrome: () => false,
        isCloudHost: () => true,
        tryPeerLink: async () => { linkCalled = true; return { mode: "relay" }; },
        tryPeerExec: async () => { execCalled = true; return { mode: "not_queued", reason: "none" }; },
      },
    );
    expect(res).toEqual({ action: "continue", choice: null });
    expect(linkCalled).toBe(false);
    expect(execCalled).toBe(false);
  });

  test("a session that started in host Chrome (offline desktop or --on host) stays on host Chrome instead of jumping to Mac midway", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-host-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-host-sticky";
    let execCalls = 0;

    // 1. Desktop offline on `open` -> falls through to host Chrome and remembers `host`
    const openOffline = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        tryPeerLink: async () => ({ mode: "none", reason: "Camerons-Mac-mini is offline" }),
      },
    );
    expect(openOffline).toEqual({ action: "continue", choice: null });
    expect(sticky.read(sessionKey)?.mode).toBe("host");

    // 2. Desktop comes back online -> bare `click #e5` MUST stay on host Chrome
    const clickLater = await resolveCloudBrowserRoute(
      { verb: "click", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        rawArgv: () => ["click", "#e5"],
        tryPeerExec: async () => {
          execCalls++;
          return { mode: "executed", code: 0, stdout: "clicked", stderr: "", laptop: "Camerons-Mac-mini", device: "7f1f14f4" };
        },
      },
    );
    expect(clickLater).toEqual({ action: "continue", choice: null });
    expect(execCalls).toBe(0);

    // 3. `stop` on host clears host sticky so the next session open can route again
    await resolveCloudBrowserRoute({ verb: "stop", on: undefined, sessionKey }, { ...baseDeps(), stickySession: sticky, rawArgv: () => ["stop"] });
    expect(sticky.read(sessionKey)).toBeNull();

    // 4. `--on host open` remembers host sticky so a following bare `click` stays on host Chrome
    await resolveCloudBrowserRoute({ verb: "open", on: "host", sessionKey }, { ...baseDeps(), stickySession: sticky });
    expect(sticky.read(sessionKey)?.mode).toBe("host");
    const afterOnHost = await resolveCloudBrowserRoute(
      { verb: "click", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        rawArgv: () => ["click", "#e5"],
        tryPeerExec: async () => {
          execCalls++;
          return { mode: "executed", code: 0, stdout: "clicked", stderr: "", laptop: "Camerons-Mac-mini", device: "7f1f14f4" };
        },
      },
    );
    expect(afterOnHost).toEqual({ action: "continue", choice: null });
    expect(execCalls).toBe(0);
  });

  test("sticky host choice beats a newly live laptop link and refreshes its timestamp on active use", async () => {
    let clock = 10_000;
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-refresh-${process.pid}-${Date.now()}`), () => clock);
    const sessionKey = "sess-host-vs-link";
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "Camerons-Mac-mini",
      bridge: { host: "100.64.0.2", port: 55111, token: "t", extensionSeenAt: clock, proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    const seenOnArgs: Array<string | undefined> = [];
    const deps = {
      ...baseDeps(),
      stickySession: sticky,
      selectHostBrowser: async (_note?: (l: string) => void, on?: string) => {
        seenOnArgs.push(on);
        return on === "host" ? null : liveLinkVerdict;
      },
    };

    // 1. User opens on host explicitly
    await resolveCloudBrowserRoute({ verb: "open", on: "host", sessionKey }, deps);
    const firstAt = sticky.read(sessionKey)?.at ?? 0;

    // 2. Another session opens a live laptop link; 1.5h later this session runs bare `click #e5` -> MUST stay on host & refresh timestamp
    clock += 90 * 60 * 1000;
    const clickRes = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e5"] });
    expect(clickRes).toEqual({ action: "continue", choice: null });
    expect(seenOnArgs).toEqual(["host", "host"]);
    expect((sticky.read(sessionKey)?.at ?? 0) >= firstAt).toBe(true);
  });

  test("a relayed session stays on relay even if a direct link appears, and still permits diagnostic verbs like `extension`", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-relay-vs-link-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-relay-stable";
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "Camerons-Mac-mini",
      bridge: { host: "100.64.0.2", port: 55111, token: "t", extensionSeenAt: Date.now(), proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    let relayedClicks = 0;

    // 1. Session begins on relay
    const openRes = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        tryPeerExec: async () => ({ mode: "executed", code: 0, stdout: "opened", stderr: "", laptop: "Camerons-Mac-mini", device: "mac-1" }),
      },
    );
    expect(openRes.action).toBe("relayed");

    // 2. Direct link becomes available -> bare `click #e5` stays on relay (never jumps to direct link with a different session namespace)
    const clickRes = await resolveCloudBrowserRoute(
      { verb: "click", on: undefined, sessionKey },
      {
        ...baseDeps(),
        stickySession: sticky,
        rawArgv: () => ["click", "#e5"],
        selectHostBrowser: async () => liveLinkVerdict,
        tryPeerExec: async () => {
          relayedClicks++;
          return { mode: "executed", code: 0, stdout: "clicked", stderr: "", laptop: "Camerons-Mac-mini", device: "mac-1" };
        },
      },
    );
    expect(clickRes.action).toBe("relayed");
    expect(relayedClicks).toBe(1);

    // 3. Diagnostic / non-page verb (`extension`, `audit`, `hosts`, `target`) is allowed locally on a relayed session
    for (const verb of ["extension", "audit", "hosts", "target"]) {
      const diag = await resolveCloudBrowserRoute(
        { verb, on: undefined, sessionKey },
        { ...baseDeps(), stickySession: sticky, rawArgv: () => [verb, "status"] },
      );
      expect(diag).toEqual({ action: "continue", choice: null });
    }
  });

  test("when a newly opened direct peer link fails its local probe, falls through to relay instead of silently using host Chrome", async () => {
    let recordedDirectNeg = false;
    const res = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey: "sess-direct-fail" },
      {
        ...baseDeps(),
        tryPeerLink: async () => ({
          mode: "direct",
          link: { v: 1, host: "100.64.0.2", port: 55111, token: "t", hostId: "peer-x", laptop: "Mac", device: "mac-1", linkedAt: Date.now() },
        }),
        selectHostBrowser: async () => null,
        recordDirectUnavailable: () => { recordedDirectNeg = true; },
        tryPeerExec: async () => ({ mode: "executed", code: 0, stdout: "✓ Relayed\n", stderr: "", laptop: "Mac", device: "mac-1" }),
      },
    );
    expect(recordedDirectNeg).toBe(true);
    expect(res).toEqual({ action: "relayed", code: 0, stdout: "✓ Relayed\n", stderr: "", laptop: "Mac" });
  });

  test("revokedVerdict advises peer on / peer allow for peer links instead of SSH extension link", () => {
    const peerV = revokedVerdict("Camerons-Mac-mini", "peer-aws128gb-a1b2c3d4");
    expect(peerV.mode).toBe("host");
    if (peerV.mode === "host") {
      expect(peerV.reason).toContain("cast browser extension peer on");
      expect(peerV.reason).toContain("cast browser extension peer allow aws128gb");
      expect(peerV.reason).not.toContain("extension link --host");
    }
    const sshV = revokedVerdict("Camerons-Mac-mini", "my-cloud-box");
    expect(sshV.mode).toBe("host");
    if (sshV.mode === "host") {
      expect(sshV.reason).toContain("cast browser extension link --host my-cloud-box");
    }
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

  test("shows shared-host approval hint once per session on bare calls, and always errors on explicit --on", async () => {
    const deps = {
      ...baseDeps(),
      tryPeerExec: async () => ({
        mode: "not_queued" as const,
        reason: "not opted in",
        needsApproval: { device_id: "7f1f14f4", label: "Camerons-Mac-mini" },
      }),
    };
    const first = await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey: "sess-a" }, deps);
    expect(first.action).toBe("continue");
    if (first.action === "continue") expect(first.notice).toContain("cast browser extension peer allow aws-team-cam");

    const second = await resolveCloudBrowserRoute({ verb: "snapshot", on: undefined, sessionKey: "sess-a" }, { ...deps, rawArgv: () => ["snapshot"] });
    expect(second).toEqual({ action: "continue", choice: null });

    const explicit = await resolveCloudBrowserRoute({ verb: "open", on: "laptop", sessionKey: "sess-a" }, deps);
    expect(explicit.action).toBe("error");
    if (explicit.action === "error") expect(explicit.message).toContain("cast browser extension peer allow aws-team-cam");
  });

  test("writeStreamAll flushes 200 KB piped stdout cleanly before process.exit", async () => {
    let buf = "";
    const fakeStream = {
      write(chunk: string, cb?: () => void) {
        buf += chunk;
        setTimeout(() => cb?.(), 5);
        return false;
      },
    } as unknown as NodeJS.WritableStream;
    await writeStreamAll(fakeStream, "hello");
    expect(buf).toBe("hello");

    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { writeStreamAll } from ${JSON.stringify(path.resolve(import.meta.dir, "browserClient.ts"))};
         await writeStreamAll(process.stdout, "Z".repeat(200_000));
         process.exit(0);`,
      ],
      { stdout: "pipe" },
    );
    await new Promise((r) => setTimeout(r, 40));
    const delivered = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(delivered.length).toBe(200_000);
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
