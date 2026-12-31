/**
 * End-to-end verification that the REAL, unstubbed `open` action (not a test
 * stub) records both `CAST_BROWSER_PAGE_OPENED_FILE` and per-session sticky
 * memory under BOTH browser drivers:
 *   1. Built-in CDP driver (`CAST_BROWSER_LEGACY=1`) — both `openReal` and
 *      managed `--on host open` + `do "open ..."`.
 *   2. Engine driver (`cliEngine.ts`, via `CAST_BROWSER_ENGINE`) — `--on host
 *      open`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerBrowserCommand } from "../browser/cli.js";
import { startBridgeHost, writeBridgeState } from "../browser/bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "../browser/bridge/host.testutil.js";
import { selectHostBrowser } from "../browser/bridge/real.js";
import { setBrowserDestination } from "../browser/engine.js";
import { freePort, writeState } from "../browser/instance.js";
import { clearActiveBrowserRouteRecord, filePeerSessionStickyStore } from "./browserClient.js";
import { PAGE_OPENED_MARKER_ENV } from "./browserRoute.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { onPersonsMachineEachTest } from "../test-helpers/personsMachine.js";

onPersonsMachineEachTest();

let codecastDir: IsolatedCodecastDir;
beforeEach(() => { codecastDir = isolateCodecastDir("cast-driver-open-"); });
afterEach(() => {
  clearActiveBrowserRouteRecord();
  setBrowserDestination(undefined);
  codecastDir.restore();
});

/** Minimal in-process CDP HTTP + WebSocket server answering `open` and `do` without launching Chrome. */
function startFakeCdpServer(meta = { url: "https://example.test/", title: "Example" }) {
  const targets: Array<{ id: string; type: string; url: string; title: string; webSocketDebuggerUrl?: string }> = [
    { id: "TAB00001", type: "page", url: "about:blank", title: "" },
    { id: "TAB00002", type: "page", url: "about:blank", title: "" },
  ];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/version") {
        return Response.json({
          Browser: "FakeChrome/1.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/fake`,
        });
      }
      if (u.pathname === "/json/list" || u.pathname === "/json") {
        return Response.json(targets);
      }
      if (srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: any };
        let result: any = {};
        if (msg.method === "Target.getTargets") {
          result = { targetInfos: targets.map((t) => ({ targetId: t.id, type: t.type, url: t.url, title: t.title, attached: false })) };
        } else if (msg.method === "Target.createTarget") {
          const id = `TAB0000${targets.length + 1}`;
          targets.push({ id, type: "page", url: msg.params?.url || "about:blank", title: "" });
          result = { targetId: id };
        } else if (msg.method === "Target.attachToTarget") {
          result = { sessionId: `SESS-${msg.params?.targetId ?? "1"}` };
        } else if (msg.method === "Page.navigate") {
          if (targets[0] && msg.params?.url) targets[0].url = msg.params.url;
          result = { frameId: "F1" };
        } else if (msg.method === "Accessibility.getFullAXTree") {
          result = { nodes: [] };
        } else if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression ?? "");
          if (expr === "location.href") result = { result: { value: "about:blank" } };
          else if (expr.includes("readyState")) result = { result: { value: JSON.stringify(["complete", 0]) } };
          else if (expr.includes("contenteditable")) result = { result: { value: "[]" } };
          else if (expr.includes("JSON.stringify") || expr.includes("document.title")) result = { result: { value: JSON.stringify([meta.url, meta.title]) } };
          else result = { result: { value: "" } };
        }
        ws.send(JSON.stringify({ id: msg.id, result }));
      },
    },
  });
  return {
    port: server.port!,
    wsUrl: `ws://127.0.0.1:${server.port}/devtools/browser/fake`,
    stop: () => server.stop(true),
  };
}

describe("real `open` action records page_opened and sticky memory under BOTH drivers", () => {
  test("built-in driver (`CAST_BROWSER_LEGACY=1`): real `openReal` writes PAGE_OPENED_MARKER_ENV", async () => {
    const port = await freePort();
    const host = await startBridgeHost({ port, token: TEST_TOKEN });
    const ext = await new FakeExtension([]).connect(host.port);
    ext.cdpResult = (method, params) => {
      if (method === "Page.navigate") return { frameId: "F1" };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        if (expr.includes("contenteditable")) return { result: { value: "[]" } };
        return { result: { value: JSON.stringify(["https://example.test/", "Example"]) } };
      }
      return undefined;
    };
    const marker = path.join(os.tmpdir(), `cast-open-legacy-real-${process.pid}-${Date.now()}`);
    const prev = {
      legacy: process.env.CAST_BROWSER_LEGACY,
      cloud: process.env.CODECAST_CLOUD,
      marker: process.env[PAGE_OPENED_MARKER_ENV],
      sess: process.env.CLAUDE_CODE_SESSION_ID,
    };
    process.env.CAST_BROWSER_LEGACY = "1";
    delete process.env.CODECAST_CLOUD;
    process.env[PAGE_OPENED_MARKER_ENV] = marker;
    process.env.CLAUDE_CODE_SESSION_ID = "aaaa1111-2222-3333-4444-555555555551";
    try {
      writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
      const program = new Command().exitOverride();
      registerBrowserCommand(program, { detectCurrentSessionId: () => process.env.CLAUDE_CODE_SESSION_ID ?? null } as any);
      await program.parseAsync(["node", "cast", "browser", "open", "--no-wait", "https://example.test"]);
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      fs.rmSync(marker, { force: true });
      if (prev.legacy === undefined) delete process.env.CAST_BROWSER_LEGACY; else process.env.CAST_BROWSER_LEGACY = prev.legacy;
      if (prev.cloud === undefined) delete process.env.CODECAST_CLOUD; else process.env.CODECAST_CLOUD = prev.cloud;
      if (prev.marker === undefined) delete process.env[PAGE_OPENED_MARKER_ENV]; else process.env[PAGE_OPENED_MARKER_ENV] = prev.marker;
      if (prev.sess === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prev.sess;
      ext.ws.close();
      await host.close();
    }
  });

  test("built-in driver (`CAST_BROWSER_LEGACY=1`): real `--on host open` and `do` write PAGE_OPENED_MARKER_ENV and sticky host memory", async () => {
    const cdp = startFakeCdpServer();
    const marker1 = path.join(os.tmpdir(), `cast-open-legacy-host-${process.pid}-${Date.now()}`);
    const marker2 = path.join(os.tmpdir(), `cast-do-legacy-host-${process.pid}-${Date.now()}`);
    const prev = {
      legacy: process.env.CAST_BROWSER_LEGACY,
      cloud: process.env.CODECAST_CLOUD,
      hostExt: process.env.CAST_BROWSER_HOST_EXTENSION,
      noRelay: process.env.CAST_BROWSER_NO_PEER_RELAY,
      marker: process.env[PAGE_OPENED_MARKER_ENV],
      sess: process.env.CLAUDE_CODE_SESSION_ID,
    };
    process.env.CAST_BROWSER_LEGACY = "1";
    process.env.CODECAST_CLOUD = "1";
    process.env.CAST_BROWSER_HOST_EXTENSION = "0";
    delete process.env.CAST_BROWSER_NO_PEER_RELAY;
    try {
      writeState({
        pid: process.pid,
        port: cdp.port,
        wsUrl: cdp.wsUrl,
        userDataDir: codecastDir.dir,
        headless: true,
        sourceProfile: null,
        channel: "chrome",
        startedAt: Date.now(),
        activeTargetId: null,
      });

      // 1. Real `--on host open`
      const sess1 = "bbbb1111-2222-3333-4444-555555555551";
      process.env.CLAUDE_CODE_SESSION_ID = sess1;
      process.env[PAGE_OPENED_MARKER_ENV] = marker1;
      const p1 = new Command().exitOverride();
      registerBrowserCommand(p1, { detectCurrentSessionId: () => sess1 } as any);
      await p1.parseAsync(["node", "cast", "browser", "--on", "host", "open", "--no-wait", "--no-shot", "https://example.test"]);
      expect(fs.existsSync(marker1)).toBe(true);
      expect(filePeerSessionStickyStore().read(`env:${sess1}`)).toMatchObject({ mode: "host", destination: "host" });

      // 2. Real `--on host do "open https://example.test"`
      const sess2 = "bbbb1111-2222-3333-4444-555555555552";
      process.env.CLAUDE_CODE_SESSION_ID = sess2;
      process.env[PAGE_OPENED_MARKER_ENV] = marker2;
      const p2 = new Command().exitOverride();
      registerBrowserCommand(p2, { detectCurrentSessionId: () => sess2 } as any);
      await p2.parseAsync(["node", "cast", "browser", "--on", "host", "do", "--no-shot", "open https://example.test"]);
      expect(fs.existsSync(marker2)).toBe(true);
      expect(filePeerSessionStickyStore().read(`env:${sess2}`)).toMatchObject({ mode: "host", destination: "host" });
    } finally {
      fs.rmSync(marker1, { force: true });
      fs.rmSync(marker2, { force: true });
      delete process.env.CODECAST_CLOUD;
      await selectHostBrowser(() => {});
      if (prev.legacy === undefined) delete process.env.CAST_BROWSER_LEGACY; else process.env.CAST_BROWSER_LEGACY = prev.legacy;
      if (prev.cloud !== undefined) process.env.CODECAST_CLOUD = prev.cloud;
      if (prev.hostExt === undefined) delete process.env.CAST_BROWSER_HOST_EXTENSION; else process.env.CAST_BROWSER_HOST_EXTENSION = prev.hostExt;
      if (prev.noRelay === undefined) delete process.env.CAST_BROWSER_NO_PEER_RELAY; else process.env.CAST_BROWSER_NO_PEER_RELAY = prev.noRelay;
      if (prev.marker === undefined) delete process.env[PAGE_OPENED_MARKER_ENV]; else process.env[PAGE_OPENED_MARKER_ENV] = prev.marker;
      if (prev.sess === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prev.sess;
      cdp.stop();
    }
  }, 15_000);

  test("engine driver (`cliEngine.ts`): real `--on host open` writes PAGE_OPENED_MARKER_ENV and sticky host memory", async () => {
    const cdp = startFakeCdpServer();
    const fakeEngine = path.join(codecastDir.dir, "fake-agent-browser");
    fs.writeFileSync(
      fakeEngine,
      `#!/bin/sh
case "$*" in
  *--version*) echo "agent-browser 0.34.0" ;;
  *"session list"*) echo '{"sessions":[]}' ;;
  *" tab "*) echo '[{"id":"t1","url":"https://example.test/","title":"Example","active":true}]' ;;
  *) echo "Example" ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const marker = path.join(os.tmpdir(), `cast-open-engine-host-${process.pid}-${Date.now()}`);
    const prev = {
      legacy: process.env.CAST_BROWSER_LEGACY,
      engine: process.env.CAST_BROWSER_ENGINE,
      sockDir: process.env.AGENT_BROWSER_SOCKET_DIR,
      cloud: process.env.CODECAST_CLOUD,
      hostExt: process.env.CAST_BROWSER_HOST_EXTENSION,
      noRelay: process.env.CAST_BROWSER_NO_PEER_RELAY,
      marker: process.env[PAGE_OPENED_MARKER_ENV],
      sess: process.env.CLAUDE_CODE_SESSION_ID,
      exit: process.exit,
    };
    delete process.env.CAST_BROWSER_LEGACY;
    process.env.CAST_BROWSER_ENGINE = fakeEngine;
    process.env.AGENT_BROWSER_SOCKET_DIR = path.join(codecastDir.dir, "agent-browser-sock");
    process.env.CODECAST_CLOUD = "1";
    process.env.CAST_BROWSER_HOST_EXTENSION = "0";
    delete process.env.CAST_BROWSER_NO_PEER_RELAY;
    process.env[PAGE_OPENED_MARKER_ENV] = marker;
    const sess = "cccc1111-2222-3333-4444-555555555551";
    process.env.CLAUDE_CODE_SESSION_ID = sess;
    let exitCode: number | undefined;
    (process as any).exit = (code?: number) => {
      if (exitCode === undefined) exitCode = code ?? 0;
      throw new Error(`__TEST_EXIT_${code ?? 0}__`);
    };
    try {
      writeState({
        pid: process.pid,
        port: cdp.port,
        wsUrl: cdp.wsUrl,
        userDataDir: codecastDir.dir,
        headless: true,
        sourceProfile: null,
        channel: "chrome",
        startedAt: Date.now(),
        activeTargetId: null,
      });
      const program = new Command().exitOverride();
      registerBrowserCommand(program, { detectCurrentSessionId: () => sess } as any);
      try {
        await program.parseAsync(["node", "cast", "browser", "--on", "host", "open", "--no-shot", "https://example.test"]);
      } catch (err: any) {
        if (!String(err?.message).startsWith("__TEST_EXIT_")) throw err;
      }
      expect(exitCode).toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
      expect(filePeerSessionStickyStore().read(`env:${sess}`)).toMatchObject({ mode: "host", destination: "host" });
    } finally {
      (process as any).exit = prev.exit;
      fs.rmSync(marker, { force: true });
      delete process.env.CODECAST_CLOUD;
      await selectHostBrowser(() => {});
      if (prev.legacy !== undefined) process.env.CAST_BROWSER_LEGACY = prev.legacy;
      if (prev.engine === undefined) delete process.env.CAST_BROWSER_ENGINE; else process.env.CAST_BROWSER_ENGINE = prev.engine;
      if (prev.sockDir === undefined) delete process.env.AGENT_BROWSER_SOCKET_DIR; else process.env.AGENT_BROWSER_SOCKET_DIR = prev.sockDir;
      if (prev.cloud !== undefined) process.env.CODECAST_CLOUD = prev.cloud;
      if (prev.hostExt === undefined) delete process.env.CAST_BROWSER_HOST_EXTENSION; else process.env.CAST_BROWSER_HOST_EXTENSION = prev.hostExt;
      if (prev.noRelay === undefined) delete process.env.CAST_BROWSER_NO_PEER_RELAY; else process.env.CAST_BROWSER_NO_PEER_RELAY = prev.noRelay;
      if (prev.marker === undefined) delete process.env[PAGE_OPENED_MARKER_ENV]; else process.env[PAGE_OPENED_MARKER_ENV] = prev.marker;
      if (prev.sess === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prev.sess;
      cdp.stop();
    }
  });
});
