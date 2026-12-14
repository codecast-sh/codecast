/**
 * ct-111228: a screenless Linux server that was never marked remote (sessions
 * are started on it directly, not moved there) took itself for a laptop, so
 * `cast browser` looked for the person's paired Chrome and put the "Connect
 * your Chrome" setup card in front of them, which can never work on a box
 * with no screen. Such a machine owns its browser: its own Chrome, driven
 * without asking anyone to install or pair anything. A Mac without the
 * extension still asks, as it always has.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hostOwnsBrowser, realModeHint, stickyTarget } from "./real.js";
import { writeBridgeState } from "./host.js";
import { TEST_TOKEN } from "./host.testutil.js";

const SAVED = ["CODECAST_DIR", "CODECAST_REMOTE_DEVICE", "DISPLAY", "WAYLAND_DISPLAY"] as const;
let dir: string;
let saved: Record<string, string | undefined>;
const realPlatform = process.platform;

function setPlatform(p: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: p, configurable: true });
}

beforeEach(() => {
  saved = Object.fromEntries(SAVED.map((k) => [k, process.env[k]]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-screenless-test-"));
  process.env.CODECAST_DIR = dir;
  delete process.env.CODECAST_REMOTE_DEVICE;
  // A bridge config exists (the host was started once), but no extension ever paired.
  writeBridgeState({ port: 41997, token: TEST_TOKEN });
});

afterEach(() => {
  setPlatform(realPlatform);
  for (const k of SAVED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a screenless Linux server not marked remote", () => {
  test("drives its own Chrome rather than asking the person to pair one", () => {
    setPlatform("linux");
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    expect(hostOwnsBrowser()).toBe(true);
    expect(stickyTarget("session:screenless")).not.toBe("real");
    expect(realModeHint("session:screenless") ?? "").not.toContain("setup card");
  });

  test("a Mac without the extension still gets the setup card path", () => {
    setPlatform("darwin");
    expect(hostOwnsBrowser()).toBe(false);
    expect(stickyTarget("session:mac")).toBe("real");
  });
});
