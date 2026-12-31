/**
 * Real-mode policy: sticky target precedence, tab ownership, and which tab a
 * caller may act on. File-backed, so each test runs against its own
 * CODECAST_DIR.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  bridgeEndpointIfConfigured, connectRealBridge, engineBrowserFor, requireRealBridge, explicitTarget, extensionReady, isRealMode, ownedRealTab, pruneRealTabs, realModeHint,
  realTabOwnership, rememberRealTab, resolveRealTarget, setStickyTarget, splitTargetFlags, stickyTarget, walledOffFromExtension,
  hostOwnsBrowser, isPaneMode, prepareHostChrome, selectHostBrowser, hostChromeExtension,
} from "./real.js";
import * as http from "node:http";
import { startBridgeHost, writeBridgeState, type BridgeState, type RunningHost } from "./host.js";
import { FakeExtension, TEST_TOKEN, testBridgeHost } from "./host.testutil.js";
import { freePort } from "../instance.js";
import { isRealSession, realSessionKey } from "../engine.js";
import { withAdvancedClone } from "../advanced.js";
import { BRIDGE_STORE_URL, tabIdOfTarget, targetIdOfTab } from "./protocol.js";
import { onPersonsMachineEachTest } from "../../test-helpers/personsMachine.js";

onPersonsMachineEachTest();

let dir: string;
let prevEnv: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-real-test-"));
  prevEnv = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
});

afterEach(() => {
  if (prevEnv === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = prevEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("target id minting", () => {
  test("round-trips any 32-bit tab id through 8 hex chars", () => {
    for (const id of [0, 1, 255, 4096, 1234567890, 2147483647, 4294967295]) {
      const t = targetIdOfTab(id);
      expect(t).toMatch(/^[0-9A-F]{8}$/);
      expect(tabIdOfTarget(t)).toBe(id);
    }
    expect(tabIdOfTarget("not-a-target")).toBeNull();
    expect(tabIdOfTarget("0123456789ABCDEF")).toBeNull();
  });
});

describe("sticky target", () => {
  test("defaults to the human Chrome even before an extension has paired", () => {
    expect(stickyTarget("session:a")).toBe("real");
    expect(isRealMode({}, "session:a")).toBe(true);
    writeBridgeState({ port: 41999, token: TEST_TOKEN });
    expect(isRealMode({}, "session:a")).toBe(true);
    expect(explicitTarget("session:a")).toBe("real");
  });

  test("ordinary commands refuse the old clone flag", () => {
    setStickyTarget("session:a", "real");
    expect(isRealMode({}, "session:a")).toBe(true);
    expect(isRealMode({}, "session:b")).toBe(true);
    expect(() => isRealMode({ clone: true }, "session:a")).toThrow("no longer supported");
    expect(isRealMode({ real: true }, "session:b")).toBe(true);
  });

  test("a keyless caller gets its own shared slot", () => {
    setStickyTarget(null, "real");
    expect(isRealMode({}, null)).toBe(true);
    expect(isRealMode({}, "session:a")).toBe(true);
  });

  test("the human's Chrome is the default while the extension is connected, and the choice settles per session", () => {
    // A live host (this process stands in for it) holding the extension.
    writeBridgeState({ port: 41999, token: "t".repeat(64), hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
    expect(extensionReady()).toBe(true);
    expect(explicitTarget("session:a")).toBeNull();
    expect(stickyTarget("session:a")).toBe("real");
    expect(isRealMode({}, "session:a")).toBe(true);
    // Settled: the extension going away does not move a session that already chose.
    expect(explicitTarget("session:a")).toBe("real");
    writeBridgeState({ port: 41999, token: "t".repeat(64), hostPid: process.pid, extensionConnected: false, extensionSeenAt: Date.now() });
    expect(extensionReady()).toBe(false);
    expect(isRealMode({}, "session:a")).toBe(true);
    expect(isRealMode({}, "session:b")).toBe(true);
    expect(explicitTarget("session:b")).toBe("real");
  });

  test("a paired extension remains the default when its host dies", () => {
    writeBridgeState({ port: 41999, token: "t".repeat(64), hostPid: 2 ** 22 + 12345, extensionConnected: true, extensionSeenAt: Date.now() });
    expect(extensionReady()).toBe(false);
    expect(stickyTarget("session:a")).toBe("real");
  });

  test("a disconnected extension never activates an old clone choice", () => {
    writeBridgeState({ port: 41999, token: TEST_TOKEN, hostPid: process.pid, extensionConnected: false, extensionSeenAt: 1 });
    expect(extensionReady()).toBe(false);
    expect(stickyTarget("session:a")).toBe("real");
    expect(() => isRealMode({ clone: true }, "session:a")).toThrow("no longer supported");
    expect(explicitTarget("session:a")).toBeNull();
    expect(isRealMode({}, "session:a")).toBe(true);
    expect(isRealMode({}, null)).toBe(true);
    setStickyTarget("session:b", "clone");
    expect(isRealMode({}, "session:b")).toBe(true);
    expect(isRealMode({ real: true }, "session:b")).toBe(true);
  });

  test("the sign-in hint names the step that fits the bridge's state", () => {
    expect(realModeHint("session:a")).toBeNull();
    setStickyTarget("session:a", "clone");
    expect(withAdvancedClone(() => realModeHint("session:a"))).toContain("setup card");
    expect(withAdvancedClone(() => realModeHint("session:a"))).not.toContain("extension setup");
    setStickyTarget("session:a", "real");
    writeBridgeState({ port: 41999, token: "t".repeat(64), hostPid: 2 ** 22 + 12345, extensionConnected: false, extensionSeenAt: Date.now() });
    expect(realModeHint("session:a")).toBeNull();
    setStickyTarget("session:a", "clone");
    expect(withAdvancedClone(() => realModeHint("session:a"))).toContain("not connected right now");
    // A session that settled on the clone before the extension came is told the way over.
    setStickyTarget("session:a", "clone");
    writeBridgeState({ port: 41999, token: "t".repeat(64), hostPid: process.pid, extensionConnected: true, extensionSeenAt: Date.now() });
    expect(withAdvancedClone(() => realModeHint("session:a"))).toContain("cast browser target real");
    // A fresh session defaults to the real Chrome, so it needs no hint; neither does one that chose it.
    expect(realModeHint("session:b")).toBeNull();
    setStickyTarget("session:a", "real");
    expect(realModeHint("session:a")).toBeNull();
  });
});

describe("real tab ownership", () => {
  const A = targetIdOfTab(11);
  const B = targetIdOfTab(22);

  test("remembers a tab per session and prunes dead ones", () => {
    rememberRealTab("session:a", A);
    rememberRealTab("session:b", B);
    expect(ownedRealTab("session:a")).toBe(A);
    expect(ownedRealTab("session:b")).toBe(B);

    pruneRealTabs(new Set([B]));
    expect(ownedRealTab("session:a")).toBeUndefined();
    expect(ownedRealTab("session:b")).toBe(B);
  });

  test("ownership marks mine vs another session's", () => {
    rememberRealTab("session:a", A);
    rememberRealTab("session:b", B);
    const { mine, others } = realTabOwnership("session:a");
    expect(mine).toBe(A);
    expect(others.has(B)).toBe(true);
    expect(others.has(A)).toBe(false);
  });
});

describe("real tab claims under concurrency", () => {
  // Each session's claim is a read-modify-write of one shared file; two that
  // overlapped each wrote back a copy without the other's claim, and the loser
  // was told it had no tab while its tab leaked (soak ct-87421).
  test("every session's claim survives many processes writing at once", async () => {
    const real = path.resolve(import.meta.dir, "real.ts");
    const writers = 8;
    const rounds = 25;
    const script = (i: number) => `
      const { rememberRealTab, pruneRealTabs } = await import(${JSON.stringify(real)});
      const live = new Set(Array.from({ length: ${writers * rounds} }, (_, n) => "T" + Math.floor(n / ${rounds}) + "-" + (n % ${rounds})));
      for (let r = 0; r < ${rounds}; r++) {
        rememberRealTab("session:${i}", "T${i}-" + r);
        // A claim on a closed tab, pruned by this writer while the others write theirs.
        rememberRealTab("session:dead-${i}", "GONE");
        pruneRealTabs(live);
      }`;
    const procs = Array.from({ length: writers }, (_, i) =>
      Bun.spawn(["bun", "-e", script(i)], { env: { ...process.env, CODECAST_DIR: dir }, stdout: "ignore", stderr: "pipe" }),
    );
    const results = await Promise.all(procs.map(async (p) => ({ code: await p.exited, stderr: await new Response(p.stderr).text() })));
    expect(results.filter((r) => r.code !== 0)).toEqual([]);
    for (let i = 0; i < writers; i++) {
      expect(ownedRealTab(`session:${i}`)).toBe(`T${i}-${rounds - 1}`);
      expect(ownedRealTab(`session:dead-${i}`)).toBeUndefined();
    }
  }, 60_000);
});

describe("real.json's lock", () => {
  test("a verb with nothing to record does not wait for another session's write", () => {
    const tab = targetIdOfTab(11);
    rememberRealTab("session:a", tab);
    setStickyTarget("session:a", "real");
    const lock = path.join(dir, "browser", "real.json.lock");
    expect(fs.existsSync(path.dirname(lock))).toBe(true);
    const held = JSON.stringify({ pid: process.pid, at: Date.now(), token: "another session" });
    fs.writeFileSync(lock, held);
    const began = Date.now();
    rememberRealTab("session:a", tab);
    setStickyTarget("session:a", "real");
    pruneRealTabs(new Set([tab]));
    // The lock goes stale after 10s: a verb that queued would come back only then, having taken it.
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(fs.readFileSync(lock, "utf-8")).toBe(held);
    expect(ownedRealTab("session:a")).toBe(tab);
  }, 60_000);

  test("a prune keeps a claim written after Chrome's tab list was read", () => {
    rememberRealTab("session:dead", "GONE");
    rememberRealTab("session:b", "NEW");
    pruneRealTabs(new Set(), new Set(["GONE"]));
    expect(ownedRealTab("session:dead")).toBeUndefined();
    expect(ownedRealTab("session:b")).toBe("NEW");
  });
});

describe("resolveRealTarget", () => {
  const targets = [
    { targetId: targetIdOfTab(1), type: "page", title: "Human's mail", url: "https://mail.example/inbox" },
    { targetId: targetIdOfTab(2), type: "page", title: "Agent's page", url: "https://app.example/" },
  ];

  test("an agent session gets its own tab, never someone else's", () => {
    rememberRealTab("session:a", targetIdOfTab(2));
    expect(resolveRealTarget(targets, undefined, "session:a").targetId).toBe(targetIdOfTab(2));
    expect(() => resolveRealTarget(targets, undefined, "session:b")).toThrow(/no tab of its own/);
  });

  test("a keyless human gets the most recent tab", () => {
    expect(resolveRealTarget(targets, undefined, null).targetId).toBe(targetIdOfTab(2));
  });

  test("--tab matches id prefix (case-insensitive), url substring, then title", () => {
    expect(resolveRealTarget(targets, targetIdOfTab(1).slice(0, 4).toLowerCase(), "session:x").targetId).toBe(targetIdOfTab(1));
    expect(resolveRealTarget(targets, "app.example", "session:x").targetId).toBe(targetIdOfTab(2));
    expect(resolveRealTarget(targets, "human's mail", "session:x").targetId).toBe(targetIdOfTab(1));
    expect(() => resolveRealTarget(targets, "nope", "session:x")).toThrow(/no real-browser tab/);
  });
});

describe("target flags on a raw argument line", () => {
  test("--real and --clone come off the line, everything else stays in order", () => {
    expect(splitTargetFlags(["https://x", "--real", "--new-tab"])).toEqual({ real: true, clone: undefined, args: ["https://x", "--new-tab"] });
    expect(splitTargetFlags(["--clone", "snapshot", "-i"])).toEqual({ real: undefined, clone: true, args: ["snapshot", "-i"] });
    expect(splitTargetFlags(["tab", "list"])).toEqual({ real: undefined, clone: undefined, args: ["tab", "list"] });
  });

  test("what comes off the line is what isRealMode reads", () => {
    setStickyTarget("session:a", "real");
    expect(() => isRealMode(splitTargetFlags(["--clone"]), "session:a")).toThrow("no longer supported");
    expect(isRealMode(splitTargetFlags([]), "session:a")).toBe(true);
    expect(isRealMode(splitTargetFlags(["--real"]), "session:b")).toBe(true);
  });
});

describe("the browser behind an engine session key", () => {
  test("a plain key drives the managed Chrome: no socket", async () => {
    expect(await engineBrowserFor("env-abc")).toEqual({ session: "env-abc" });
  });

  test("a -real key drives a PROVEN bridge host: its socket URL carrying the token", async () => {
    const host = await testBridgeHost();
    try {
      // The session rides on the socket URL: the host scopes discovery by it.
      expect(await engineBrowserFor(realSessionKey("env-abc"))).toEqual({
        session: "env-abc-real",
        cdp: `ws://127.0.0.1:${host.port}/devtools/browser/${host.token}?session=env-abc-real`,
      });
      expect(await bridgeEndpointIfConfigured()).toEqual({ port: host.port, token: host.token });
    } finally {
      await host.close();
    }
  });

  test("a -real key with no bridge set up is refused, never routed to the clone", async () => {
    await expect(engineBrowserFor("env-abc-real")).rejects.toThrow(/not set up/);
    expect(await bridgeEndpointIfConfigured()).toBeNull();
  });

  test("a -real key whose host is down, or squatted by a server that cannot prove the token, never gets the token", async () => {
    const port = await freePort();
    writeBridgeState({ port, token: "t".repeat(64) });
    await expect(engineBrowserFor("env-abc-real")).rejects.toThrow(/no bridge host is answering/);
    expect(await bridgeEndpointIfConfigured()).toBeNull();

    // A squatter that knows what a healthz body looks like, but not the token.
    const seen: string[] = [];
    const squatter = http.createServer((req, res) => {
      seen.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("cast-bridge protocol=4 proof=" + "0".repeat(64));
    });
    await new Promise<void>((r) => squatter.listen(port, "127.0.0.1", r));
    try {
      await expect(engineBrowserFor("env-abc-real")).rejects.toThrow(/cannot prove it holds the token/);
      expect(await bridgeEndpointIfConfigured()).toBeNull();
      // Everything it ever saw was a nonce; the token was never presented.
      expect(seen.length).toBeGreaterThan(0);
      for (const url of seen) expect(url).toMatch(/^\/healthz\?nonce=[0-9a-f]{64}$/);
    } finally {
      await new Promise<void>((r) => squatter.close(() => r()));
    }
  });
});

describe("bringing the bridge up for a verb", () => {
  test("a default verb waits for an extension reconnecting to an already running host", async () => {
    const host = await testBridgeHost();
    writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionSeenAt: 1, extensionConnected: false });
    const ext = new FakeExtension([]);
    let reconnect: Promise<FakeExtension> | undefined;
    const timer = setTimeout(() => { reconnect = ext.connect(host.port); }, 300);
    try {
      expect(isRealMode({}, "session:reconnecting")).toBe(true);
      const { bridge, status } = await connectRealBridge(async () => {
        throw new Error("the host is already running");
      });
      expect(bridge.started).toBe(false);
      expect(status.extensionConnected).toBe(true);
    } finally {
      clearTimeout(timer);
      await reconnect;
      ext.ws?.close();
      await host.close();
    }
  });

  test("a verb's engine context starts a down host and waits for the extension, where the bare lookup refuses", async () => {
    const port = await freePort();
    writeBridgeState({ port, token: TEST_TOKEN, extensionSeenAt: 1 });
    let host: RunningHost | null = null;
    let ext: FakeExtension | null = null;
    const starter = async (state: BridgeState) => {
      host = await startBridgeHost({ port: state.port, token: state.token });
      // background.js finds a new host a beat after it comes up; the grace
      // wait is what turns that beat into a connected answer.
      setTimeout(() => {
        ext = new FakeExtension([]);
        ext.connect(state.port).catch(() => {});
      }, 300);
    };
    try {
      expect(isRealMode({}, "session:restarted")).toBe(true);
      // The reaper's lookup: a down host is a refusal, never a start.
      await expect(engineBrowserFor("env-abc-real")).rejects.toThrow(/no bridge host is answering/);

      const { bridge, status } = await connectRealBridge(starter);
      expect(bridge.started).toBe(true);
      expect(status.extensionConnected).toBe(true);
      expect(await engineBrowserFor("env-abc-real", bridge)).toEqual({
        session: "env-abc-real",
        cdp: `ws://127.0.0.1:${port}/devtools/browser/${TEST_TOKEN}?session=env-abc-real`,
      });

      // The next verb finds the host up: nothing is started twice.
      let starts = 0;
      const again = await connectRealBridge(async () => {
        starts++;
      });
      expect(again.bridge.started).toBe(false);
      expect(again.status.extensionConnected).toBe(true);
      expect(starts).toBe(0);
    } finally {
      (ext as FakeExtension | null)?.ws.close();
      await (host as RunningHost | null)?.close();
    }
  });
});

describe("bringing Chrome and its extension back for a verb", () => {
  const waits = { grace: 100, alarm: 400, wake: 2_000, launch: 2_000 };

  test("Chrome not running: it is started in the background and the extension is waited for", async () => {
    const host = await testBridgeHost();
    writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionSeenAt: 1 });
    let ext: FakeExtension | null = null;
    const calls: string[] = [];
    try {
      const { status } = await connectRealBridge(undefined, {
        waits,
        note: (l) => calls.push("note:" + l),
        chromeRunning: () => false,
        launchChrome: () => {
          calls.push("launch");
          setTimeout(() => {
            ext = new FakeExtension([]);
            ext.connect(host.port).catch(() => {});
          }, 300);
          return true;
        },
        wakeExtension: () => {
          calls.push("wake");
          return true;
        },
      });
      expect(status.extensionConnected).toBe(true);
      expect(calls.filter((c) => !c.startsWith("note:"))).toEqual(["launch"]);
      expect(calls.some((c) => /starting it in the background/.test(c))).toBe(true);
    } finally {
      (ext as FakeExtension | null)?.ws.close();
      await host.close();
    }
  }, 30_000);

  test("Chrome running, worker silent: its alarm gets its window, then it is woken from the options page", async () => {
    const host = await testBridgeHost();
    writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionSeenAt: 1 });
    let ext: FakeExtension | null = null;
    const calls: string[] = [];
    const t0 = Date.now();
    try {
      const { status } = await connectRealBridge(undefined, {
        waits,
        note: () => {},
        chromeRunning: () => true,
        launchChrome: () => {
          calls.push("launch");
          return true;
        },
        chromePid: () => 4242,
        wakeExtension: (outage) => {
          calls.push(`wake@${Date.now() - t0}`);
          expect(outage).toBe("1:4242");
          setTimeout(() => {
            ext = new FakeExtension([]);
            ext.connect(host.port).catch(() => {});
          }, 200);
          return true;
        },
      });
      expect(status.extensionConnected).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/^wake@/);
      // Not before the alarm window: the worker is given its own chance first.
      expect(parseInt(calls[0].split("@")[1], 10)).toBeGreaterThanOrEqual(waits.alarm - 50);
    } finally {
      (ext as FakeExtension | null)?.ws.close();
      await host.close();
    }
  }, 30_000);

  test("a status call (repair: false) reports and never launches or wakes", async () => {
    const host = await testBridgeHost();
    writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionSeenAt: 1 });
    const calls: string[] = [];
    try {
      const { status } = await connectRealBridge(undefined, {
        waits,
        repair: false,
        note: () => {},
        chromeRunning: () => false,
        launchChrome: () => (calls.push("launch"), true),
        wakeExtension: () => (calls.push("wake"), true),
      });
      expect(status.extensionConnected).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      await host.close();
    }
  }, 30_000);

  test("a wake this outage already had is waited on, not repeated", async () => {
    const host = await testBridgeHost();
    writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionSeenAt: 1 });
    let ext: FakeExtension | null = null;
    const notes: string[] = [];
    try {
      const { status } = await connectRealBridge(undefined, {
        waits,
        note: (l) => notes.push(l),
        chromeRunning: () => true,
        launchChrome: () => true,
        wakeExtension: () => {
          // Another session holds the stamp; this one still waits for its effect.
          setTimeout(() => {
            ext = new FakeExtension([]);
            ext.connect(host.port).catch(() => {});
          }, 200);
          return false;
        },
      });
      expect(status.extensionConnected).toBe(true);
      expect(notes.some((n) => /already woken for this outage/.test(n))).toBe(true);
    } finally {
      (ext as FakeExtension | null)?.ws.close();
      await host.close();
    }
  }, 30_000);

  test("never paired: nothing is launched or woken; the setup steps are the answer", async () => {
    const host = await testBridgeHost();
    writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid });
    const calls: string[] = [];
    try {
      const { status } = await connectRealBridge(undefined, {
        waits,
        note: () => {},
        chromeRunning: () => false,
        launchChrome: () => (calls.push("launch"), true),
        wakeExtension: () => (calls.push("wake"), true),
      });
      expect(status.extensionConnected).toBe(false);
      expect(calls).toEqual([]);
      await expect(requireRealBridge(undefined, { waits, note: () => {}, chromeRunning: () => false, launchChrome: () => true, wakeExtension: () => true })).rejects.toThrow(/has not been paired/);
      await expect(requireRealBridge(undefined, { waits, repair: false })).rejects.toThrow(BRIDGE_STORE_URL);
      writeBridgeState({ port: host.port, token: TEST_TOKEN, hostPid: process.pid, extensionSeenAt: 1 });
      await expect(requireRealBridge(undefined, { waits, repair: false })).rejects.toThrow(BRIDGE_STORE_URL);
    } finally {
      await host.close();
    }
  }, 30_000);
});

describe("real session keys", () => {
  test("suffix once, never twice, and the key stays within the engine's length", () => {
    expect(realSessionKey("env-abc")).toBe("env-abc-real");
    expect(realSessionKey("env-abc-real")).toBe("env-abc-real");
    expect(isRealSession("env-abc-real")).toBe(true);
    expect(isRealSession("env-abc")).toBe(false);
    const long = realSessionKey("x".repeat(60));
    expect(long.length).toBe(60);
    expect(isRealSession(long)).toBe(true);
  });
});

describe("walledOffFromExtension", () => {
  test("names Chrome's own pages and the Web Store, dashboard included", () => {
    expect(walledOffFromExtension("chrome://extensions")).toMatch(/chrome:\/\//);
    expect(walledOffFromExtension("chrome-extension://abc/options.html")).toMatch(/chrome-extension/);
    expect(walledOffFromExtension("https://chrome.google.com/webstore/devconsole")).toMatch(/Web Store/);
    expect(walledOffFromExtension("https://chromewebstore.google.com/detail/x/abc")).toMatch(/Web Store/);
  });
  test("lets everything else through", () => {
    expect(walledOffFromExtension("https://chrome.google.com/")).toBeNull();
    expect(walledOffFromExtension("https://console.cloud.google.com/apis")).toBeNull();
    expect(walledOffFromExtension("example.com/page")).toBeNull();
    expect(walledOffFromExtension("not a url")).toBeNull();
  });
});

describe("a remote host's browser", () => {
  let prevRemote: string | undefined;
  beforeEach(() => { prevRemote = process.env.CODECAST_REMOTE_DEVICE; process.env.CODECAST_REMOTE_DEVICE = "1"; });
  afterEach(() => {
    if (prevRemote === undefined) delete process.env.CODECAST_REMOTE_DEVICE;
    else process.env.CODECAST_REMOTE_DEVICE = prevRemote;
  });

  test("a cloud host with no paired extension drives its own Chrome", () => {
    expect(hostOwnsBrowser()).toBe(true);
    expect(stickyTarget("s1", { settle: true })).toBe("clone");
    expect(isRealMode({}, "s1")).toBe(false);
    expect(isPaneMode({ pane: true }, "s1")).toBe(false);
  });

  describe("with the extension cast put in the host's own Chrome", () => {
    const hostPaired = (extra: Partial<BridgeState> = {}) =>
      writeBridgeState({ port: 41998, token: "t".repeat(64), extensionSeenAt: Date.now(), hostChrome: true, ...extra });
    test("cloud tab creation and cleanup follow the stored machine", async () => {
      const { sessionEndpoint } = await import("../engineReap.js");
      const { CdpConnection } = await import("../cdp.js");
      const { withTabName } = await import("../engine.js");
      const host = await startBridgeHost({ port: await freePort(), token: TEST_TOKEN });
      try {
        hostPaired({ port: host.port, token: TEST_TOKEN });
        const ext = await new FakeExtension([]).connect(host.port);
        const key = realSessionKey(withTabName("env-example", "login", "host"));
        const endpoint = await sessionEndpoint(key);
        expect(endpoint).toMatchObject({ port: host.port, session: key });
        const conn = await CdpConnection.fromPort(endpoint!);
        try {
          await conn.send("Target.createTarget", { url: "about:blank" });
          const created = ext.seen.find(m => m.op === "tabs.create");
          expect(created.background).toBe(true);
          expect(ext.seen.some(m => m.op === "tabs.activate")).toBe(false);
          const missing = realSessionKey(withTabName("env-example", "login", "link-49100"));
          expect(await sessionEndpoint(missing)).toBeNull();
        } finally {
          conn.close();
        }
      } finally {
        await host.close();
      }
    });
    let prevOptOut: string | undefined;
    beforeEach(() => { prevOptOut = process.env.CAST_BROWSER_HOST_EXTENSION; delete process.env.CAST_BROWSER_HOST_EXTENSION; });
    afterEach(() => {
      if (prevOptOut === undefined) delete process.env.CAST_BROWSER_HOST_EXTENSION;
      else process.env.CAST_BROWSER_HOST_EXTENSION = prevOptOut;
    });

    test("the host still owns its browser: the pairing is not a human's Chrome", () => {
      hostPaired();
      expect(hostOwnsBrowser()).toBe(true);
    });

    test("a verb without a page uses the extension only when it is already connected, and never launches Chrome", async () => {
      hostPaired();
      const notes: string[] = [];
      await prepareHostChrome("tabs", (l) => notes.push(l));
      expect(stickyTarget("s3")).toBe("clone");
      expect(notes).toEqual([]);
      hostPaired({ hostPid: process.pid, extensionConnected: true });
      await prepareHostChrome("status");
      expect(hostChromeExtension().live).toBe(true);
      expect(stickyTarget("s3")).toBe("real");
    });

    test("profile verbs (sync, login, grant) take CDP to the host's Chrome even with the extension up", async () => {
      hostPaired({ hostPid: process.pid, extensionConnected: true });
      for (const verb of ["sync", "login", "grant"]) {
        await prepareHostChrome(verb);
        expect(stickyTarget("s6")).toBe("clone");
      }
    });

    test("the bridge host's own verb never starts a bridge host or a Chrome", async () => {
      hostPaired();
      await prepareHostChrome("bridge-host");
      expect(stickyTarget("s4")).toBe("clone");
    });

    test("CAST_BROWSER_HOST_EXTENSION=0 keeps the host on CDP alone", async () => {
      hostPaired({ hostPid: process.pid, extensionConnected: true });
      process.env.CAST_BROWSER_HOST_EXTENSION = "0";
      await prepareHostChrome("open");
      expect(stickyTarget("s5")).toBe("clone");
    });

    test("explicit host sync stays on the box and a dead laptop never falls back", async () => {
      hostPaired({ hostPid: process.pid, extensionConnected: true });
      fs.writeFileSync(path.join(dir, "browser", "laptop-link.json"), JSON.stringify({ v: 1, port: await freePort(), token: "k".repeat(64), hostId: "i-test", laptop: "laptop-1", linkedAt: Date.now() }));
      await expect(selectHostBrowser(undefined, "laptop")).rejects.toThrow();
      await expect(selectHostBrowser(undefined, "unknown")).rejects.toThrow("no linked laptop matches");
      expect(await selectHostBrowser(undefined, "host")).toBeNull();
      await prepareHostChrome("sync");
      expect(isRealMode({}, "test")).toBe(false);
      await prepareHostChrome("status");
      expect(hostOwnsBrowser()).toBe(true);
      expect(isRealMode({}, "test")).toBe(true);
    });

    test("the laptop's link is still asked first", async () => {
      hostPaired();
      fs.writeFileSync(path.join(dir, "browser", "laptop-link.json"), JSON.stringify({ v: 1, port: await freePort(), token: "k".repeat(64), hostId: "i-test", laptop: "laptop-1", linkedAt: Date.now() }));
      const v = await selectHostBrowser(() => {});
      expect(v?.mode).toBe("host");
      expect(v?.laptop).toBe("laptop-1");
    });
  });

  test("a remote box someone paired an extension on keeps the human's Chrome", () => {
    writeBridgeState({ port: 41999, token: "t".repeat(64), extensionSeenAt: Date.now() });
    expect(hostOwnsBrowser()).toBe(false);
    expect(stickyTarget("s2")).toBe("real");
  });
});
