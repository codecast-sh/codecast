import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseShotArgs } from "../browser/cliEngine.js";
import { inlineImageMarker } from "../inlineImage.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { onPersonsMachineEachTest } from "../test-helpers/personsMachine.js";
import { resolveCloudBrowserRoute, tryPeerBrowserExec } from "./browserClient.js";
import { handlePeerBrowserExecCommand } from "./browserExec.js";
import { takeShotOutput } from "./relayedShot.js";

onPersonsMachineEachTest();

let codecastDir: IsolatedCodecastDir;
beforeEach(() => { codecastDir = isolateCodecastDir("cast-relayed-shot-"); });
afterEach(() => codecastDir.restore());

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** One command typed on a cloud host whose session drives a laptop's Chrome:
 *  the real route, the real request and the laptop's real handler, with only
 *  the browser itself stood in for. */
async function relay(argv: string[], picture: "sent" | "too large" = "sent") {
  const shotsDir = path.join(codecastDir.dir, "laptop-shots");
  fs.mkdirSync(shotsDir, { recursive: true });
  const taken = path.join(shotsDir, "cast-shot-1.png");
  if (picture === "sent") fs.writeFileSync(taken, PNG);
  const ranOnLaptop: string[][] = [];
  let result = "";
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { path: name, args } = await req.json() as { path: string; args: any[] };
      if (/requestPeerBrowserExec/.test(name)) {
        const answer = await handlePeerBrowserExecCommand(JSON.stringify({ requester_device_id: "host1234", argv: args[0].argv }), {
          isCloudHost: () => false, isPeerOff: () => false, isDeviceAllowed: () => true, isBridgeReady: () => true,
          shotsDir: () => shotsDir, label: () => "MacBook-Pro", selfDeviceId: () => "mac-1",
          runCastCommand: async (args) => {
            ranOnLaptop.push(args);
            return { code: 0, stdout: `✓ ${taken} (11 B)\n${inlineImageMarker(taken)}\n`, stderr: "" };
          },
        });
        if (answer.error) throw new Error(answer.error);
        result = answer.result!;
        return Response.json({ status: "success", value: { ok: true, command_id: "c1", device_id: "mac-1", label: "MacBook-Pro" }, logLines: [] });
      }
      return Response.json({ status: "success", value: { executed_at: 1, done: true, result, error: null }, logLines: [] });
    },
  });
  try {
    fs.writeFileSync(path.join(codecastDir.dir, "config.json"), JSON.stringify({ auth_token: "t", convex_url: `http://127.0.0.1:${server.port}` }));
    const outcome = await resolveCloudBrowserRoute({ verb: argv.includes("do") ? "do" : "shot", on: undefined, sessionKey: "s1" }, {
      hostHasNoHumanChrome: () => true, isCloudHost: () => true, selectHostBrowser: async () => null, peerEnabled: () => true,
      tryPeerLink: async () => ({ mode: "relay" as const }), tryPeerExec: tryPeerBrowserExec, rawArgv: () => argv,
      stickySession: { read: () => ({ mode: "relay", laptop: "MacBook-Pro", device: "mac-1", at: Date.now() }), write: () => {}, clear: () => {} },
    });
    return { outcome, ranOnLaptop };
  } finally {
    server.stop(true);
  }
}

// Dec 25: about 150 refusals in a day, "flag '-o' accesses local stdin or files"
// or "'shot' accepts at most 0 positional argument(s)", on six machines.
for (const [how, typed] of [
  ["-o", (out: string) => ["shot", "--full", "-o", out, "--no-inline"]],
  ["--path=", (out: string) => ["--tab", "w", "shot", `--path=${out}`]],
  ["a bare path", (out: string) => ["screenshot", out, "-s", "#pricing"]],
] as const) {
  test(`a shot saved with ${how} lands on the machine that asked, and the laptop never sees the path`, async () => {
    const out = path.join(codecastDir.dir, "new", "page.png");
    const { outcome, ranOnLaptop } = await relay(typed(out));
    expect(outcome.action === "relayed" && outcome.code).toBe(0);
    expect(fs.readFileSync(out).equals(PNG)).toBe(true);
    expect(outcome.action === "relayed" && outcome.stdout).toBe(`✓ ${out} (11 B)\n${inlineImageMarker(out)}\n`);
    expect(ranOnLaptop.flat().join(" ")).not.toContain("page.png");
  });
}

test("a picture that did not come back, or cannot be written, fails and says so", async () => {
  const out = path.join(codecastDir.dir, "page.png");
  const lost = (await relay(["shot", "--full", out], "too large")).outcome;
  expect(lost.action === "relayed" && [lost.code, lost.stdout]).toEqual([1, ""]);
  expect(lost.action === "relayed" && lost.stderr).toContain(`too large to send over peer relay, so ${out} was not written`);
  expect(fs.existsSync(out)).toBe(false);

  const unwritable = (await relay(["shot", codecastDir.dir])).outcome;
  expect(unwritable.action === "relayed" && unwritable.code).toBe(1);
  expect(unwritable.action === "relayed" && unwritable.stderr).toContain(`could not write ${codecastDir.dir}`);
});

test("a do step that saves to a path is refused with the command that works", async () => {
  const { outcome, ranOnLaptop } = await relay(["do", "open https://example.com", "shot /tmp/a.png"]);
  expect(outcome.action === "error" && outcome.message).toContain("run it as its own command: cast browser shot /tmp/a.png");
  expect(ranOnLaptop).toEqual([]);
});

test("takeShotOutput reads the path shot's own parser reads, and leaves everything else alone", () => {
  for (const args of [["/tmp/a.png", "--full"], ["-s", "#x", "-o", "/tmp/a.png"], ["--alt", "a b", "--out=/tmp/a.png"], ["--format", "jpeg", "--annotate"], ["--quality", "60", "a.jpg"]]) {
    const read = parseShotArgs(args);
    const taken = takeShotOutput(["shot", ...args]);
    expect(taken.out).toBe("opts" in read ? read.opts.out : "unreadable");
    expect(parseShotArgs(taken.argv.slice(1))).toEqual({ opts: { ...("opts" in read ? read.opts : {}), out: undefined } });
  }
  for (const argv of [["shot", "a.png", "-o", "b.png"], ["type", "#e1", "shot"], ["eval", "1", "-o", "x"], ["open", "https://a.b/shot"]]) {
    expect(takeShotOutput(argv)).toEqual({ argv });
  }
});
