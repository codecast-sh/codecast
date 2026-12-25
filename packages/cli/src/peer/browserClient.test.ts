import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readLaptopLinks, revokedVerdict } from "../browser/bridge/laptopLink.js";
import { registerBrowserCommand } from "../browser/cli.js";
import { engineSession, setBrowserDestination } from "../browser/engine.js";
import { browserDestination, selectHostBrowser } from "../browser/bridge/real.js";
import { runBrowserSync } from "../browser/sync.js";
import {
  clearActiveBrowserRouteRecord, extractTabName, fileApprovalHintTracker,
  filePeerSessionStickyStore, isPageOpeningVerb, recordActiveBrowserPageOpened,
  resolveCloudBrowserRoute, stickySlotKey, stripOnFlag, tryPeerBrowserExec, writePeerLinkFile, writeStreamAll,
} from "./browserClient.js";
import { relayedLoopbackNote } from "./browserRoute.js";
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

    // Explicit `--on host open` intentionally switches and binds the session to host Chrome with destination "host"
    const switched = await resolveCloudBrowserRoute(
      { verb: "open", on: "host", sessionKey },
      { ...baseDeps(), stickySession: sticky },
    );
    expect(switched).toEqual({ action: "continue", choice: null, destination: "host" });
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

    // 4. `--on host open` remembers host sticky + destination "host" so a following bare `click` hits the same tab slot
    const onHostOpen = await resolveCloudBrowserRoute({ verb: "open", on: "host", sessionKey }, { ...baseDeps(), stickySession: sticky });
    expect(onHostOpen).toEqual({ action: "continue", choice: null, destination: "host" });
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
    expect(afterOnHost).toEqual({ action: "continue", choice: null, destination: "host" });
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

    // 2. Another session opens a live laptop link; 1.5h later this session runs bare `click #e5` -> MUST stay on host & refresh timestamp & keep destination "host"
    clock += 90 * 60 * 1000;
    const clickRes = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e5"] });
    expect(clickRes).toEqual({ action: "continue", choice: null, destination: "host" });
    expect(seenOnArgs).toEqual(["host", "host"]);
    expect((sticky.read(sessionKey)?.at ?? 0) >= firstAt).toBe(true);
  });

  test("non-page `--on host` commands (sync, status) never pin a session or hijack an existing laptop link session", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-nonpage-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-nonpage-host";
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "MacBook-Pro",
      bridge: { port: 48394, token: "t", extensionSeenAt: Date.now(), proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    const seenOn: Array<string | undefined> = [];
    const deps = {
      ...baseDeps(),
      stickySession: sticky,
      selectHostBrowser: async (_note?: (l: string) => void, on?: string) => {
        seenOn.push(on);
        return on === "host" ? null : liveLinkVerdict;
      },
    };

    // 1. Bare `open` on laptop link remembers `{ mode: "link" }`
    const openRes = await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey }, deps);
    expect(openRes).toEqual({ action: "continue", choice: liveLinkVerdict, destination: undefined });
    expect(sticky.read(sessionKey)?.mode).toBe("link");

    // 2. `--on host sync upwork.com` and `--on host status` run on host once, NEVER overwrite sticky
    const syncRes = await resolveCloudBrowserRoute({ verb: "sync", on: "host", sessionKey }, { ...deps, rawArgv: () => ["sync", "upwork.com"] });
    expect(syncRes).toEqual({ action: "continue", choice: null, destination: "host" });
    const statusRes = await resolveCloudBrowserRoute({ verb: "status", on: "host", sessionKey }, { ...deps, rawArgv: () => ["status"] });
    expect(statusRes).toEqual({ action: "continue", choice: null, destination: "host" });
    expect(sticky.read(sessionKey)?.mode).toBe("link");

    // 3. Next bare `click #e5` stays on the laptop's Chrome!
    const clickRes = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e5"] });
    expect(clickRes).toEqual({ action: "continue", choice: liveLinkVerdict, destination: undefined });
    expect(seenOn).toEqual([undefined, "host", "host", undefined]);
  });

  test("brief link drop never pins a laptop-link session to host or jumps to relay; returning link resumes on laptop", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-drop-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-link-drop";
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "MacBook-Pro",
      bridge: { port: 48394, token: "t", extensionSeenAt: Date.now(), proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    const droppedVerdict = { mode: "host" as const, laptop: "MacBook-Pro", reason: "MacBook-Pro's link is closed" };
    let linkUp = true;
    let relayCalls = 0;
    const deps = {
      ...baseDeps(),
      stickySession: sticky,
      selectHostBrowser: async (_note?: (l: string) => void, on?: string) => {
        if (on === "host") return null;
        return linkUp ? liveLinkVerdict : droppedVerdict;
      },
      tryPeerLink: async () => ({ mode: "relay" as const }),
      tryPeerExec: async () => {
        relayCalls++;
        return { mode: "executed" as const, code: 0, stdout: "relayed", stderr: "", laptop: "MacBook-Pro", device: "mac-1" };
      },
    };

    // 1. Open on live SSH/direct laptop link
    const openRes = await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey }, deps);
    expect(openRes.action).toBe("continue");
    expect(sticky.read(sessionKey)?.mode).toBe("link");

    // 2. Link briefly drops for one bare `click`: must NOT pin host and must NOT jump to relay
    linkUp = false;
    const droppedClick = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e5"] });
    expect(droppedClick).toEqual({ action: "continue", choice: droppedVerdict, destination: undefined });
    expect(relayCalls).toBe(0);
    expect(sticky.read(sessionKey)?.mode).toBe("link");

    // 3. Link comes back: next bare `click` resumes on the laptop's Chrome!
    linkUp = true;
    const resumedClick = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e5"] });
    expect(resumedClick).toEqual({ action: "continue", choice: liveLinkVerdict, destination: undefined });
    expect(relayCalls).toBe(0);
  });

  test("explicit `--on laptop open` replaces a prior `--on host open` pin and keeps the laptop tab destination", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-switch-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-host-to-laptop";
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "MacBook-Pro",
      bridge: { port: 48394, token: "t", extensionSeenAt: Date.now(), proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    const deps = {
      ...baseDeps(),
      stickySession: sticky,
      selectHostBrowser: async (_note?: (l: string) => void, on?: string) => (on === "host" ? null : liveLinkVerdict),
    };

    // 1. `--on host open` pins host with destination "host"
    const hostOpen = await resolveCloudBrowserRoute({ verb: "open", on: "host", sessionKey }, deps);
    expect(hostOpen).toEqual({ action: "continue", choice: null, destination: "host" });
    expect(sticky.read(sessionKey)).toMatchObject({ mode: "host", destination: "host" });

    // 2. `--on laptop open` replaces sticky with `{ mode: "link", destination: "link-48394" }`
    const laptopOpen = await resolveCloudBrowserRoute({ verb: "open", on: "laptop", sessionKey }, deps);
    expect(laptopOpen).toEqual({ action: "continue", choice: liveLinkVerdict, destination: "link-48394" });
    expect(sticky.read(sessionKey)).toMatchObject({ mode: "link", laptop: "MacBook-Pro", destination: "link-48394" });

    // 3. Following bare `click` stays on laptop Chrome with the same `link-48394` destination
    const bareClick = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e5"] });
    expect(bareClick).toEqual({ action: "continue", choice: liveLinkVerdict, destination: "link-48394" });
  });

  test("real `cli.ts` preAction keeps `browserDestination()` and tab slot in agreement for `--on host open`, bare `open`, `--tab` workers, and `do -`", async () => {
    const prevCloud = process.env.CODECAST_CLOUD;
    const prevLegacy = process.env.CAST_BROWSER_LEGACY;
    const prevSess = process.env.CLAUDE_CODE_SESSION_ID;
    const prevNoRelay = process.env.CAST_BROWSER_NO_PEER_RELAY;
    const prevHostExt = process.env.CAST_BROWSER_HOST_EXTENSION;
    const prevTabEnv = process.env.CAST_BROWSER_TAB;
    process.env.CODECAST_CLOUD = "1";
    process.env.CAST_BROWSER_LEGACY = "1";
    process.env.CAST_BROWSER_HOST_EXTENSION = "0";
    delete process.env.CAST_BROWSER_NO_PEER_RELAY;
    delete process.env.CAST_BROWSER_TAB;
    try {
      const runViaRealCli = async (
        sessionId: string,
        argv: string[],
        opts?: { simulateOpenOnDo?: boolean; failOpen?: boolean },
      ): Promise<{ session: string; dest: string | undefined }> => {
        process.env.CLAUDE_CODE_SESSION_ID = sessionId;
        const program = new Command().exitOverride();
        registerBrowserCommand(program, {
          detectCurrentSessionId: () => process.env.CLAUDE_CODE_SESSION_ID ?? null,
        } as any);
        const br = program.commands.find((c) => c.name() === "browser")!;
        // Match the engine path (`cliEngine.ts:1726`) which registers --tab/--session on `browser`.
        br.option("--tab <name>").option("--session <name>");
        let captured: { session: string; dest: string | undefined } | null = null;
        for (const name of ["open", "click", "stop", "do"]) {
          const cmds = br.commands as Command[];
          const existing = cmds.find((c) => c.name() === name);
          if (existing) cmds.splice(cmds.indexOf(existing), 1);
          br.command(name).allowUnknownOption().allowExcessArguments().action(() => {
            if ((name === "open" && !opts?.failOpen) || (name === "do" && opts?.simulateOpenOnDo)) {
              recordActiveBrowserPageOpened();
            }
            const tab = (br.opts().tab ?? br.opts().session ?? process.env.CAST_BROWSER_TAB) as string | undefined;
            const env = tab ? { ...process.env, CAST_BROWSER_TAB: tab } : process.env;
            captured = { session: engineSession(undefined, env), dest: browserDestination() };
          });
        }
        await program.parseAsync(["node", "cast", "browser", ...argv]);
        return captured!;
      };

      // 0. Failed `--on host open` (never calls recordActiveBrowserPageOpened) must NOT pin the session!
      const s0 = "11111111-2222-3333-4444-555555555550";
      await runViaRealCli(s0, ["--on", "host", "open", "https://blocked.test"], { failOpen: true });
      const afterFailedOpen = await runViaRealCli(s0, ["click", "#e1"]);
      expect(afterFailedOpen.dest).toBeUndefined();
      expect(afterFailedOpen.session).not.toContain("__h_");

      // 1. `--on host open` then bare `click`: BOTH use `__h_` slot AND browserDestination() === "host"
      const s1 = "11111111-2222-3333-4444-555555555551";
      const explicitOpen = await runViaRealCli(s1, ["--on", "host", "open", "https://example.com"]);
      const explicitFollow = await runViaRealCli(s1, ["click", "#e5"]);
      expect(explicitOpen.session).toContain("__h_");
      expect(explicitOpen.dest).toBe("host");
      expect(explicitFollow).toEqual(explicitOpen);

      // 2. Bare `open` (no laptop) then bare `click`: BOTH use plain slot (no `__h_`) AND browserDestination() === undefined
      const s2 = "11111111-2222-3333-4444-555555555552";
      const bareOpen = await runViaRealCli(s2, ["open", "https://example.com"]);
      const bareFollow = await runViaRealCli(s2, ["click", "#e5"]);
      expect(bareOpen.session).not.toContain("__h_");
      expect(bareOpen.dest).toBeUndefined();
      expect(bareFollow).toEqual(bareOpen);

      // 3. Per-tab isolation (`--tab w` vs parent): worker `--tab w --on host open` and `--tab w stop`
      //    never disturb parent's bare slot or destination!
      const s3 = "11111111-2222-3333-4444-555555555553";
      const parentOpen = await runViaRealCli(s3, ["open", "https://parent.test"]);
      const workerOpen = await runViaRealCli(s3, ["--tab", "w", "--on", "host", "open", "https://worker.test"]);
      const workerClick = await runViaRealCli(s3, ["--tab", "w", "click", "#e1"]);
      const parentClick1 = await runViaRealCli(s3, ["click", "#e2"]);
      await runViaRealCli(s3, ["--tab", "w", "stop"]);
      const parentClick2 = await runViaRealCli(s3, ["click", "#e3"]);
      expect(workerOpen.session).toContain("__h_w");
      expect(workerOpen.dest).toBe("host");
      expect(workerClick).toEqual(workerOpen);
      expect(parentClick1).toEqual(parentOpen);
      expect(parentClick2).toEqual(parentOpen);

      // 4. `do -` (stdin): `--on host do -` opening a page pins `__h_` + "host"; bare `do -` opening a page pins plain + undefined;
      //    `--on host do -` running a non-page step (no recordActiveBrowserPageOpened) does NOT pin!
      const s4 = "11111111-2222-3333-4444-555555555554";
      await runViaRealCli(s4, ["--on", "host", "do", "-"], { simulateOpenOnDo: false });
      const afterNoPageDo = await runViaRealCli(s4, ["click", "#e1"]);
      expect(afterNoPageDo.dest).toBeUndefined();
      expect(afterNoPageDo.session).not.toContain("__h_");

      const hostStdinOpen = await runViaRealCli(s4, ["--on", "host", "do", "-"], { simulateOpenOnDo: true });
      const afterHostStdinOpen = await runViaRealCli(s4, ["click", "#e2"]);
      expect(hostStdinOpen.dest).toBe("host");
      expect(afterHostStdinOpen).toEqual(hostStdinOpen);
    } finally {
      clearActiveBrowserRouteRecord();
      setBrowserDestination(undefined);
      delete process.env.CODECAST_CLOUD;
      await selectHostBrowser(() => {});
      if (prevCloud !== undefined) process.env.CODECAST_CLOUD = prevCloud;
      if (prevLegacy === undefined) delete process.env.CAST_BROWSER_LEGACY;
      else process.env.CAST_BROWSER_LEGACY = prevLegacy;
      if (prevHostExt === undefined) delete process.env.CAST_BROWSER_HOST_EXTENSION;
      else process.env.CAST_BROWSER_HOST_EXTENSION = prevHostExt;
      if (prevSess === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = prevSess;
      if (prevNoRelay === undefined) delete process.env.CAST_BROWSER_NO_PEER_RELAY;
      else process.env.CAST_BROWSER_NO_PEER_RELAY = prevNoRelay;
      if (prevTabEnv === undefined) delete process.env.CAST_BROWSER_TAB;
      else process.env.CAST_BROWSER_TAB = prevTabEnv;
    }
  });

  test("per-tab isolation in `resolveCloudBrowserRoute`: worker `--tab w` never hijacks or clears parent's laptop/host session", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-tabs-${process.pid}-${Date.now()}`));
    const sessionKey = "sess-shared-agent";
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "MacBook-Pro",
      bridge: { port: 48394, token: "t", extensionSeenAt: Date.now(), proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    const deps = {
      ...baseDeps(),
      stickySession: sticky,
      selectHostBrowser: async (_note?: (l: string) => void, on?: string) => (on === "host" ? null : liveLinkVerdict),
    };

    // Parent opens on laptop link
    await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey }, deps);
    // Worker opens `--tab w --on host open`
    await resolveCloudBrowserRoute({ verb: "open", on: "host", sessionKey }, { ...deps, rawArgv: () => ["--tab", "w", "open", "https://local.test"] });
    // Parent's bare `click` MUST still route to laptop link!
    const parentClick = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["click", "#e1"] });
    expect(parentClick).toEqual({ action: "continue", choice: liveLinkVerdict, destination: undefined });
    // Worker's bare `--tab w click` stays on host with destination "host"!
    const workerClick = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["--tab", "w", "click", "#e1"] });
    expect(workerClick).toEqual({ action: "continue", choice: null, destination: "host" });
    // Worker `--tab w stop` clears only `w`, leaving parent untouched!
    await resolveCloudBrowserRoute({ verb: "stop", on: undefined, sessionKey }, { ...deps, rawArgv: () => ["--tab", "w", "stop"] });
    expect(sticky.read(stickySlotKey(sessionKey, "w")!)).toBeNull();
    expect(sticky.read(stickySlotKey(sessionKey)!)).toMatchObject({ mode: "link" });
  });

  test("relayed commands forward CAST_BROWSER_TAB via --tab, failed relayed open is not pinned, and opening a page while link is down switches to host", async () => {
    const sticky = filePeerSessionStickyStore(path.join(os.tmpdir(), `cast-sticky-r7-${process.pid}-${Date.now()}`));
    const sentArgvs: string[][] = [];
    // 1. Failed relayed open (code 1) does NOT pin sticky memory
    const failRes = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey: "sess-fail-open", env: { CAST_BROWSER_TAB: "w1" } },
      {
        ...baseDeps(),
        stickySession: sticky,
        tryPeerExec: async ({ argv }) => {
          sentArgvs.push([...argv]);
          return { mode: "executed", code: 1, stdout: "", stderr: "err", laptop: "Mac", device: "m1" };
        },
      },
    );
    expect(failRes.action).toBe("relayed");
    expect(sentArgvs[0]).toEqual(["--tab", "w1", "open", "https://www.upwork.com"]);
    expect(sticky.read(stickySlotKey("sess-fail-open", "w1")!)).toBeNull();

    // 2. Successful relayed open with CAST_BROWSER_TAB=w1 pins slot and forwards --tab w1 on follow-up click
    await resolveCloudBrowserRoute(
      { verb: "open", on: undefined, sessionKey: "sess-tab-relay", env: { CAST_BROWSER_TAB: "w1" } },
      {
        ...baseDeps(),
        stickySession: sticky,
        tryPeerExec: async ({ argv }) => {
          sentArgvs.push([...argv]);
          return { mode: "executed", code: 0, stdout: "ok", stderr: "", laptop: "Mac", device: "m1" };
        },
      },
    );
    await resolveCloudBrowserRoute(
      { verb: "click", on: undefined, sessionKey: "sess-tab-relay", env: { CAST_BROWSER_TAB: "w1" } },
      {
        ...baseDeps(),
        stickySession: sticky,
        rawArgv: () => ["click", "#e5"],
        tryPeerExec: async ({ argv }) => {
          sentArgvs.push([...argv]);
          return { mode: "executed", code: 0, stdout: "ok", stderr: "", laptop: "Mac", device: "m1" };
        },
      },
    );
    expect(sentArgvs[2]).toEqual(["--tab", "w1", "click", "#e5"]);

    // 3. `open A` on laptop -> link drops -> `open B` on host -> link returns -> bare `click` stays on host's page B!
    const liveLinkVerdict = {
      mode: "laptop" as const,
      laptop: "MacBook-Pro",
      bridge: { port: 48394, token: "t", extensionSeenAt: Date.now(), proven: true as const },
      status: { extensionConnected: true, profiles: [] },
    };
    const droppedVerdict = { mode: "host" as const, laptop: "MacBook-Pro", reason: "closed" };
    let linkUp = true;
    const linkDeps = {
      ...baseDeps(),
      stickySession: sticky,
      selectHostBrowser: async (_n?: (l: string) => void, on?: string) => (on === "host" ? null : linkUp ? liveLinkVerdict : droppedVerdict),
    };
    await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey: "sess-drop-open" }, linkDeps);
    linkUp = false;
    await resolveCloudBrowserRoute({ verb: "open", on: undefined, sessionKey: "sess-drop-open" }, { ...linkDeps, rawArgv: () => ["open", "https://b.test"] });
    expect(sticky.read("sess-drop-open")?.mode).toBe("host");
    linkUp = true;
    const afterReturn = await resolveCloudBrowserRoute({ verb: "click", on: undefined, sessionKey: "sess-drop-open" }, { ...linkDeps, rawArgv: () => ["click", "#e5"] });
    expect(afterReturn).toEqual({ action: "continue", choice: null, destination: undefined });
  });

  test("isPageOpeningVerb and extractTabName cover `open`, `tab new`, `do` steps, and `--tab`/`--session`/env", () => {
    expect(isPageOpeningVerb("open")).toBe(true);
    expect(isPageOpeningVerb("tab", ["tab", "new", "https://example.com"])).toBe(true);
    expect(isPageOpeningVerb("tab", ["tab", "switch", "abcd1234"])).toBe(false);
    expect(isPageOpeningVerb("do", ["do", "open https://upwork.com", "snapshot -i"])).toBe(true);
    expect(isPageOpeningVerb("do", ["do", "tab new https://upwork.com"])).toBe(true);
    expect(isPageOpeningVerb("do", ["--json", "do", "click #e1", "wait --text ok"])).toBe(false);
    expect(isPageOpeningVerb("do", ["do", "-"])).toBe(false);
    expect(isPageOpeningVerb("sync")).toBe(false);
    expect(isPageOpeningVerb("status")).toBe(false);
    expect(isPageOpeningVerb("click")).toBe(false);
    expect(extractTabName(["--tab", "worker-1", "open"], {})).toBe("worker-1");
    expect(extractTabName(["--session=worker-2", "click"], {})).toBe("worker-2");
    expect(extractTabName(["click"], { CAST_BROWSER_TAB: "worker-3" })).toBe("worker-3");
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
    expect(res).toEqual({ action: "continue", choice: null, destination: "host" });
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

describe("tryPeerBrowserExec against a busy server", () => {
  // Dec 25: a click reported the laptop's Chrome as unavailable because a host
  // report wrote a devices row while the request was being queued.
  test("asks again when the request loses a write race, and reports the server's own answer", async () => {
    let asks = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        asks++;
        return asks === 1
          ? Response.json({ code: "OptimisticConcurrencyControlFailure", message: 'Documents read from or written to the "devices" table changed while this mutation was being run and on every subsequent retry.' }, { status: 503 })
          : Response.json({ status: "success", value: { ok: false, reason: "laptop asleep" }, logLines: [] });
      },
    });
    try {
      fs.writeFileSync(path.join(codecastDir.dir, "config.json"), JSON.stringify({ auth_token: "t", convex_url: `http://127.0.0.1:${server.port}` }));
      expect(await tryPeerBrowserExec({ argv: ["reload"], selector: "laptop" })).toEqual({ mode: "not_queued", reason: "laptop asleep" });
      expect(asks).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});

describe("relayedLoopbackNote", () => {
  const refused = "✗ Navigation failed: net::ERR_CONNECTION_REFUSED";

  test("a refused local page names the machine it was looked for on, and the command that opens it here", () => {
    const note = relayedLoopbackNote(["open", "http://127.0.0.1:40323/?theme=light"], refused, "MacBook-Pro");
    expect(note).toContain("127.0.0.1 is MacBook-Pro and not this host");
    expect(note).toContain("cast browser --on host open 'http://127.0.0.1:40323/?theme=light'");
    expect(relayedLoopbackNote(["do", "open localhost:3000/a", "shot"], refused, "MacBook-Pro")).toContain("--on host open 'localhost:3000/a'");
  });

  test("the relayed command's own error output carries it", async () => {
    const res = await resolveCloudBrowserRoute(
      { verb: "open", on: undefined },
      {
        hostHasNoHumanChrome: () => true,
        isCloudHost: () => true,
        selectHostBrowser: async () => null,
        peerEnabled: () => true,
        tryPeerLink: async () => ({ mode: "relay" as const }),
        tryPeerExec: async () => ({ mode: "executed", code: 1, stdout: "", stderr: `${refused}\n`, laptop: "MacBook-Pro", device: "76e7d3d6" }),
        rawArgv: () => ["open", "http://127.0.0.1:40323/"],
      },
    );
    expect(res.action === "relayed" && res.stderr).toContain("cast browser --on host open 'http://127.0.0.1:40323/'");
  });

  test("silent for a site that refused, and for a local page that failed another way", () => {
    expect(relayedLoopbackNote(["open", "https://example.com"], refused, "MacBook-Pro")).toBeNull();
    expect(relayedLoopbackNote(["open", "http://127.0.0.1:3000/"], "✗ timed out", "MacBook-Pro")).toBeNull();
  });
});
