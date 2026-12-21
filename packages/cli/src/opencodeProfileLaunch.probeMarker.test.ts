// A launch under a profile waits for the models probe's marker (opencodeProfileProbeMarker.ts) before it starts
// anything, so no second OpenCode runs on the login the probe is using. OpenCode is a stub on PATH that only answers
// --version; the wait is real (its poll is 100 ms) and the markers are written by the test.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "./proc.js";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import { resetOpencodeVersionProbeForTests, startOpencodeProfileLaunch } from "./opencodeProfileLaunch.js";
import { PROBE_MARKER_STALE_MS, launchedRecently } from "./opencodeProfileProbeMarker.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

let root: string;
let stub: string;
let saved: NodeJS.ProcessEnv;
let marker: string;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-launch-marker-"));
  stub = path.join(root, "stub");
  fs.mkdirSync(stub);
  fs.mkdirSync(path.join(root, "home"));
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = path.join(root, "home");
  process.env.PATH = `${stub}:/usr/bin:/bin`;
  resetOpencodeVersionProbeForTests();
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'echo "$@" >> "$dir/calls"',
    'if [ "$1" = "--version" ]; then echo "opencode v2.5.1"; exit 0; fi',
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
  const { data, config, state } = opencodeProfileDirs("work");
  for (const d of [data, config, state]) fs.mkdirSync(path.join(d, "opencode"), { recursive: true });
  marker = path.join(opencodeProfileDirs("work").dir, "models-probe.marker");
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

const server = () => ({ getProjectInfo: async () => null, setSessionError: async () => {} });
const calls = (): string[] => (fs.existsSync(path.join(stub, "calls")) ? fs.readFileSync(path.join(stub, "calls"), "utf8").trimEnd().split("\n") : []);
const launch = () => startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work" });

describe("a launch while the models probe runs", () => {
  test("waits while the marker is held, and proceeds once it is removed", async () => {
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, at: Date.now() }));
    let settled = false;
    const pending = launch().then((l) => { settled = true; return l; });
    await new Promise((r) => setTimeout(r, 350));
    expect(settled).toBe(false);
    expect(calls()).toEqual([]); // not even the version probe has started OpenCode
    // Noted before it waits: a probe taking the marker from here on sees the launch and stays off the login.
    expect(launchedRecently("work")).toBe(true);
    fs.rmSync(marker);
    await pollUntil(() => settled, "the launch to proceed");
    expect((await pending)?.id).toBe("work");
    expect(calls()).toEqual(["--version"]);
  });

  test("a stale marker does not block it, by age or by a dead pid", async () => {
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, at: Date.now() - PROBE_MARKER_STALE_MS - 1 }));
    expect((await launch())?.id).toBe("work");
    expect(fs.existsSync(marker)).toBe(false);

    resetOpencodeVersionProbeForTests();
    const dead = spawnSync("true", [], {}).pid!;
    fs.writeFileSync(marker, JSON.stringify({ pid: dead, at: Date.now() }));
    expect((await launch())?.id).toBe("work");
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("with no marker it goes straight through and notes itself for the probe", async () => {
    expect(launchedRecently("work")).toBe(false);
    expect((await launch())?.id).toBe("work");
    expect(launchedRecently("work")).toBe(true);
  });
});
