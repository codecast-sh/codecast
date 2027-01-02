import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  chromeBinaryProbes,
  ChromeNotFoundError,
  findChromeBinary,
  isPidAlive,
  keychainArgs,
  launchChrome,
  stopChrome,
  automationChromeBinary,
  chromeForTestingDir,
  type ChromeInstance,
} from "./chrome.js";
import { isPortFree } from "./ports.js";
import { freePorts } from "./ports.testkit.js";
import { loadScaledMs } from "../test-helpers/machineLoad.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

const CHROME_PATH = findChromeBinary();
const HAVE_CHROME = CHROME_PATH !== null;

/** Reserve a high port that's currently free for use as a CDP port. */
async function pickPort(start = 39600): Promise<number> {
  for (let p = start; p < start + 200; p++) {
    if (await isPortFree(p)) return p;
  }
  throw new Error("could not find a free port for test");
}

let tmpDir: string;
const launched: ChromeInstance[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-chrome-test-"));
});

afterEach(async () => {
  for (const inst of launched.splice(0)) {
    await stopChrome(inst.pid, { timeoutMs: 2000 });
  }
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Keychain flags
// ---------------------------------------------------------------------------

describe("keychainArgs", () => {
  test("a macOS home without a login keychain gets the mock keychain flag", () => {
    expect(keychainArgs(null, { HOME: tmpDir }, "darwin")).toEqual(["--use-mock-keychain"]);
  });

  test("a macOS home with a login keychain keeps the real keychain", () => {
    const dir = path.join(tmpDir, "Library", "Keychains");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "login.keychain-db"), "");
    expect(keychainArgs(null, { HOME: tmpDir }, "darwin")).toEqual([]);
  });

  test("Chrome for Testing gets the mock keychain even in a home with a login keychain", () => {
    const dir = path.join(tmpDir, "Library", "Keychains");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "login.keychain-db"), "");
    const cft = "/u/.codecast/chrome-for-testing/158/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    expect(keychainArgs(cft, { HOME: tmpDir }, "darwin")).toEqual(["--use-mock-keychain"]);
    expect(keychainArgs("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", { HOME: tmpDir }, "darwin")).toEqual([]);
  });

  test("other platforms never pass the flag", () => {
    expect(keychainArgs(null, { HOME: tmpDir }, "linux")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

describe("findChromeBinary / probes", () => {
  test("probes include user override env var when set", () => {
    const oldEnv = process.env.CODECAST_CHROMIUM;
    process.env.CODECAST_CHROMIUM = "/custom/path/chromium";
    try {
      const probes = chromeBinaryProbes();
      expect(probes[0]).toBe("/custom/path/chromium");
    } finally {
      if (oldEnv === undefined) delete process.env.CODECAST_CHROMIUM;
      else process.env.CODECAST_CHROMIUM = oldEnv;
    }
  });

  test("probes contain expected macOS + Linux paths", () => {
    const probes = chromeBinaryProbes();
    expect(probes).toContain(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
    expect(probes).toContain("/usr/bin/chromium");
  });

  test("findChromeBinary returns null when none exist (env override)", () => {
    const oldEnv = process.env.CODECAST_CHROMIUM;
    process.env.CODECAST_CHROMIUM = "/definitely/not/exist/xyzzy";
    try {
      // On dev machines this'll still find system Chrome via fallback paths;
      // we can only assert the env override doesn't accidentally short-circuit
      // to true.
      const found = findChromeBinary();
      // If system has Chrome, found is non-null; else null. Either way the env
      // override pointing at a nonexistent path didn't trick us.
      if (found !== null) expect(found).not.toBe("/definitely/not/exist/xyzzy");
    } finally {
      if (oldEnv === undefined) delete process.env.CODECAST_CHROMIUM;
      else process.env.CODECAST_CHROMIUM = oldEnv;
    }
  });
});

describe("automationChromeBinary", () => {
  const platformName = process.arch === "arm64" ? "mac-arm64" : "mac-x64";
  const install = (version: string) => {
    const p = path.join(chromeForTestingDir(tmpDir), version, `chrome-${platformName}`, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "");
    return p;
  };
  const run = (platform: NodeJS.Platform = "darwin") => {
    const installs: string[] = [];
    const binary = automationChromeBinary({ home: tmpDir, platform, install: (dir) => installs.push(dir) });
    return { binary, installs };
  };

  test("macOS runs codecast's newest Chrome for Testing, never the human's Chrome", () => {
    install("998.0.1.0");
    const newest = install("999.0.2.0");
    expect(run()).toEqual({ binary: newest, installs: [] });
  });

  test("a copy a major version behind the human's Chrome still runs, and a newer one downloads", () => {
    if (humanChromeMajor() < 2) return;
    const old = install("1.0.0.0");
    expect(run()).toEqual({ binary: old, installs: [chromeForTestingDir(tmpDir)] });
  });

  test("with none installed it downloads one and runs the human's Chrome meanwhile", () => {
    expect(run()).toEqual({ binary: findChromeBinary(), installs: [chromeForTestingDir(tmpDir)] });
  });

  test("an explicit binary override and other platforms keep the system probe and download nothing", () => {
    install("999.0.2.0");
    const fake = path.join(tmpDir, "fake-chrome");
    fs.writeFileSync(fake, "");
    const prev = process.env.CHROME_PATH;
    process.env.CHROME_PATH = fake;
    try {
      expect(run()).toEqual({ binary: fake, installs: [] });
    } finally {
      if (prev === undefined) delete process.env.CHROME_PATH;
      else process.env.CHROME_PATH = prev;
    }
    expect(run("linux")).toEqual({ binary: findChromeBinary(), installs: [] });
  });
});

/** The installed Google Chrome's major version, 0 without one. */
function humanChromeMajor(): number {
  try {
    const plist = fs.readFileSync("/Applications/Google Chrome.app/Contents/Info.plist", "utf-8");
    return Number(plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>(\d+)/)?.[1]) || 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// isPidAlive (cheap helper, no Chrome needed)
// ---------------------------------------------------------------------------

describe("isPidAlive", () => {
  test("returns true for own process", () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });
  test("returns false for invalid pid", () => {
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw new Error("invalid PID was probed");
    });
    try {
      for (const pid of [0, -1, NaN, Infinity, 1.5, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
        expect(isPidAlive(pid)).toBe(false);
      }
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
  test("returns false for an unused pid", () => {
    // PID 999999999 is well above typical max; safe assumption.
    expect(isPidAlive(999999999)).toBe(false);
  });
});

describe("stopChrome exit confirmation", () => {
  const pid = 999999998;

  function stubKill(handler: (signal: string | number) => true) {
    const original = process.kill.bind(process);
    return spyOn(process, "kill").mockImplementation((target, signal = "SIGTERM") =>
      target === pid ? handler(signal) : original(target, signal),
    );
  }

  test.each(["EPERM", "EACCES"])("treats a signal-0 %s probe as alive", async (code) => {
    const denied = Object.assign(new Error("permission denied"), { code });
    const kill = stubKill(() => { throw denied; });
    try {
      expect(isPidAlive(pid)).toBe(true);
      await expect(stopChrome(pid)).rejects.toBe(denied);
    } finally {
      kill.mockRestore();
    }
  });

  test.each(["EIO", undefined])("propagates an unexpected signal-0 error (%s)", async (code) => {
    const unexpected = Object.assign(new Error("probe failed"), { code });
    const kill = stubKill(() => { throw unexpected; });
    try {
      expect(() => isPidAlive(pid)).toThrow(unexpected);
      await expect(stopChrome(pid)).rejects.toBe(unexpected);
    } finally {
      kill.mockRestore();
    }
  });

  test("does not mistake a failed post-SIGKILL probe for exit", async () => {
    let killed = false;
    const unexpected = Object.assign(new Error("probe failed"), { code: "EIO" });
    const kill = stubKill((signal) => {
      if (signal === "SIGKILL") killed = true;
      if (signal === 0 && killed) throw unexpected;
      return true;
    });
    try {
      await expect(stopChrome(pid, { timeoutMs: 0 })).rejects.toBe(unexpected);
      expect(killed).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  test("accepts ESRCH as proof that the process is gone", async () => {
    const kill = stubKill(() => {
      throw Object.assign(new Error("process exited"), { code: "ESRCH" });
    });
    try {
      expect(isPidAlive(pid)).toBe(false);
      await stopChrome(pid);
    } finally {
      kill.mockRestore();
    }
  });

  test("waits for exit after SIGKILL before resolving", async () => {
    let alive = true;
    let finished = false;
    const signals: Array<string | number> = [];
    const kill = stubKill((signal) => {
      if (!alive) throw Object.assign(new Error("process exited"), { code: "ESRCH" });
      if (signal !== 0) signals.push(signal);
      return true;
    });
    const stopping = stopChrome(pid, { timeoutMs: 0 }).then(() => { finished = true; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(finished).toBe(false);
      alive = false;
      await stopping;
      expect(finished).toBe(true);
      expect(isPidAlive(pid)).toBe(false);
    } finally {
      alive = false;
      kill.mockRestore();
      await stopping;
    }
  });

  test("rejects when the process survives the final deadline", async () => {
    const signals: Array<string | number> = [];
    const kill = stubKill((signal) => {
      if (signal !== 0) signals.push(signal);
      return true;
    });
    try {
      await expect(stopChrome(pid, { timeoutMs: 0, killTimeoutMs: 0 })).rejects.toMatchObject({
        name: "ChromeStopError",
        pid,
      });
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      kill.mockRestore();
    }
  });

  test.each(["SIGTERM", "SIGKILL"] as const)("rejects a %s permission failure", async (deniedSignal) => {
    const denied = Object.assign(new Error("permission denied"), { code: "EPERM" });
    const kill = stubKill((signal) => {
      if (signal === deniedSignal) throw denied;
      return true;
    });
    try {
      await expect(stopChrome(pid, { timeoutMs: 0 })).rejects.toBe(denied);
    } finally {
      kill.mockRestore();
    }
  });

  test.each(["SIGTERM", "SIGKILL"] as const)("accepts exit just before %s", async (exitSignal) => {
    const signals: Array<string | number> = [];
    const kill = stubKill((signal) => {
      if (signal !== 0) {
        signals.push(signal);
        if (signal === exitSignal) throw Object.assign(new Error("process exited"), { code: "ESRCH" });
      }
      return true;
    });
    try {
      await stopChrome(pid, { timeoutMs: 0 });
      expect(signals).toEqual(exitSignal === "SIGTERM" ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
    } finally {
      kill.mockRestore();
    }
  });

  test("does not escalate after a graceful exit", async () => {
    let alive = true;
    const signals: Array<string | number> = [];
    const kill = stubKill((signal) => {
      if (!alive) throw Object.assign(new Error("process exited"), { code: "ESRCH" });
      if (signal !== 0) {
        signals.push(signal);
        alive = false;
      }
      return true;
    });
    try {
      await stopChrome(pid);
      expect(signals).toEqual(["SIGTERM"]);
      expect(isPidAlive(pid)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Launch / stop — gated on having Chrome installed
// ---------------------------------------------------------------------------

// It once asked whether the port was free by binding it, and a Chrome that wanted its port in that moment died.
test("launchChrome never holds the port it waits for Chrome to open", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-chrome-wait-"));
  const fake = path.join(dir, "fake-chrome");
  fs.writeFileSync(fake, `#!${process.execPath}
const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))!.split("=")[1]);
setTimeout(() => Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }), 500);
setInterval(() => {}, 1 << 30);
`, { mode: 0o755 });
  const port = await freePorts(1);
  const bind = spyOn(net, "createServer");
  let pid = 0;
  try {
    const inst = await launchChrome({ cdpPort: port, userDataDir: path.join(dir, "profile"), binaryPath: fake });
    pid = inst.pid;
    expect(inst.cdpPort).toBe(port);
    expect(isPidAlive(pid)).toBe(true);
    expect(bind).not.toHaveBeenCalled();
  } finally {
    bind.mockRestore();
    if (pid) process.kill(pid, "SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

describe.if(!HAVE_CHROME)("launchChrome without Chrome installed", () => {
  test("throws ChromeNotFoundError", async () => {
    const oldEnv = process.env.CODECAST_CHROMIUM;
    process.env.CODECAST_CHROMIUM = "/definitely/not/exist/xyzzy";
    try {
      await expect(
        launchChrome({ cdpPort: 39999, userDataDir: tmpDir }),
      ).rejects.toBeInstanceOf(ChromeNotFoundError);
    } finally {
      if (oldEnv === undefined) delete process.env.CODECAST_CHROMIUM;
      else process.env.CODECAST_CHROMIUM = oldEnv;
    }
  });
});

describe.if(HAVE_CHROME)("launchChrome — real Chrome", () => {
  test("spawns Chrome and exposes a listening CDP port", async () => {
    const port = await pickPort();
    // The machine's first Chrome start: 6 to over 20 s on a CI runner, whose disk has read none of it yet.
    const inst = await launchChrome({
      readyTimeoutSec: 60,
      cdpPort: port,
      userDataDir: path.join(tmpDir, "single"),
    });
    launched.push(inst);

    expect(inst.pid).toBeGreaterThan(0);
    expect(inst.cdpPort).toBe(port);
    expect(inst.headless).toBe(true);
    expect(fs.existsSync(inst.userDataDir)).toBe(true);
    expect(isPidAlive(inst.pid)).toBe(true);

    // CDP /json/version handshake is the canonical readiness check.
    const res = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) =>
      r.json(),
    );
    expect(typeof (res as { Browser?: string }).Browser).toBe("string");
    expect((res as { Browser: string }).Browser).toMatch(/Chrome|Chromium/i);
  }, loadScaledMs(75_000));

  test("two simultaneous instances get distinct ports and PIDs", async () => {
    const portA = await pickPort(39700);
    const portB = await pickPort(portA + 1);
    const a = await launchChrome({
      cdpPort: portA,
      userDataDir: path.join(tmpDir, "a"),
    });
    launched.push(a);
    const b = await launchChrome({
      cdpPort: portB,
      userDataDir: path.join(tmpDir, "b"),
    });
    launched.push(b);

    expect(a.pid).not.toBe(b.pid);
    expect(a.cdpPort).not.toBe(b.cdpPort);
    expect(a.userDataDir).not.toBe(b.userDataDir);
    expect(isPidAlive(a.pid)).toBe(true);
    expect(isPidAlive(b.pid)).toBe(true);

    // Both expose CDP endpoints independently.
    const verA = (await fetch(`http://127.0.0.1:${portA}/json/version`).then((r) =>
      r.json(),
    )) as { Browser?: string };
    const verB = (await fetch(`http://127.0.0.1:${portB}/json/version`).then((r) =>
      r.json(),
    )) as { Browser?: string };
    expect(verA.Browser).toBeTruthy();
    expect(verB.Browser).toBeTruthy();
  }, loadScaledMs(25000));

  test.each([3000, 0])("stopChrome terminates the process with a %ims grace period", async (timeoutMs) => {
    const port = await pickPort(39800);
    const inst = await launchChrome({
      cdpPort: port,
      userDataDir: path.join(tmpDir, "stoptest"),
    });
    launched.push(inst);

    expect(isPidAlive(inst.pid)).toBe(true);
    await stopChrome(inst.pid, { timeoutMs });
    expect(isPidAlive(inst.pid)).toBe(false);
    // The kernel closes a killed process's sockets a moment after its pid reads as gone.
    await pollUntil(() => isPortFree(port), "the release of the CDP port");
  }, loadScaledMs(20000));

  test("launch errors with explicit bad binary path", async () => {
    await expect(
      launchChrome({
        cdpPort: 39900,
        userDataDir: tmpDir,
        binaryPath: "/definitely/not/exist/xyzzy/chromium",
        readyTimeoutSec: 2,
      }),
    ).rejects.toBeInstanceOf(Error);
  }, 10000);
});
