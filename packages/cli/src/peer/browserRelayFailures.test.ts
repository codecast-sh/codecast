import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { startBridgeHost } from "../browser/bridge/host.js";
import { FakeExtension, TEST_TOKEN } from "../browser/bridge/host.testutil.js";
import { hashHostToken } from "../browser/bridge/hostClients.js";
import { freePort } from "../browser/instance.js";
import { resolveCloudBrowserRoute, tryPeerBrowserExec, writePeerLinkFile } from "./browserClient.js";
import { relayedLoopbackNote } from "./browserRoute.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { onPersonsMachineEachTest } from "../test-helpers/personsMachine.js";

onPersonsMachineEachTest();

let codecastDir: IsolatedCodecastDir;
beforeEach(() => { codecastDir = isolateCodecastDir("cast-peer-relay-"); });
afterEach(() => codecastDir.restore());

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

  test("a refused local page names the machine it was looked for on, why it cannot load there, and what needs the person's yes", () => {
    const note = relayedLoopbackNote(["open", "http://127.0.0.1:40323/?theme=light"], refused, "MacBook-Pro");
    expect(note).toContain("127.0.0.1 is MacBook-Pro and not this host");
    expect(note).toContain("only once your person has said yes");
    expect(note).toContain("cast dev --fixture");
    // Never a ready command for the host's browser.
    expect(note).not.toContain("--on host open");
    expect(relayedLoopbackNote(["do", "open localhost:3000/a", "shot"], refused, "MacBook-Pro")).toContain("localhost is MacBook-Pro");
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
    expect(res.action === "relayed" && res.stderr).toContain("only once your person has said yes");
  });

  test("silent for a site that refused, and for a local page that failed another way", () => {
    expect(relayedLoopbackNote(["open", "https://example.com"], refused, "MacBook-Pro")).toBeNull();
    expect(relayedLoopbackNote(["open", "http://127.0.0.1:3000/"], "✗ timed out", "MacBook-Pro")).toBeNull();
  });
});

// A linked desktop's Chrome is driven from here, with no relay in between: the
// engine reports the refused connection itself.
test("a refused local page over the direct link says the same", async () => {
  const token = "ab".repeat(32);
  const hostId = "peer-box-12345678";
  const host = await startBridgeHost({ port: await freePort(), token: TEST_TOKEN, hostClients: () => ({ [hostId]: { hash: hashHostToken(token), label: "box", mintedAt: Date.now() } }) });
  const ext = await new FakeExtension([]).connect(host.port);
  const engine = path.join(codecastDir.dir, "fake-agent-browser");
  fs.writeFileSync(engine, `#!/bin/sh
case "$*" in
  *--version*) echo "agent-browser 0.34.0" ;;
  *"session list"*) echo '{"sessions":[]}' ;;
  "tab "*) echo '[{"id":"t1","url":"about:blank","title":"","active":true}]' ;;
  "open "*) echo "✗ Navigation failed: net::ERR_CONNECTION_REFUSED" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  writePeerLinkFile({ v: 1, port: host.port, token, hostId, laptop: "MacBook-Pro", device: "mac-1", linkedAt: Date.now(), expiresAt: Date.now() + 60_000 }, path.join(codecastDir.dir, "browser"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "../main.ts"), "browser", "open", "http://127.0.0.1:40323/", "--no-shot"], {
      env: { PATH: process.env.PATH!, HOME: codecastDir.dir, CODECAST_DIR: codecastDir.dir, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", CODECAST_CLOUD: "1", CAST_BROWSER_ENGINE: engine, AGENT_BROWSER_SOCKET_DIR: path.join(codecastDir.dir, "sock"), CLAUDE_CODE_SESSION_ID: "dddd1111-2222-3333-4444-555555555551" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 25_000, killSignal: "SIGKILL",
    });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(err).toContain("ERR_CONNECTION_REFUSED");
    expect(err).toContain("127.0.0.1 is MacBook-Pro and not this host");
    expect(err).toContain("only once your person has said yes");
    expect(code).toBe(1);
  } finally {
    ext.ws.close();
    await host.close();
  }
}, 30_000);
