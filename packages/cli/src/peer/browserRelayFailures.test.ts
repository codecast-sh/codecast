import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveCloudBrowserRoute, tryPeerBrowserExec } from "./browserClient.js";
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
