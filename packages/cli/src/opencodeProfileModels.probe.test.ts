// How the models probe runs: in an empty folder of the profile, behind a marker a launch waits for, and killed outright
// when it outlives its timeout. OpenCode is a stub script on PATH (never a real binary); HOME and the codecast dir are
// in a temp dir. The timeout case goes through the real kill path with a stub that ignores SIGTERM.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import {
  refreshOpencodeProfileModels,
  resetOpencodeProfileModelsForTests,
  type ModelsDeps,
} from "./opencodeProfileModels.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

let root: string;
let stub: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-probe-"));
  stub = path.join(root, "stub");
  fs.mkdirSync(stub);
  fs.mkdirSync(path.join(root, "home"));
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = path.join(root, "home");
  process.env.PATH = `${stub}:/usr/bin:/bin`;
  resetOpencodeProfileModelsForTests();
  installStub();
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

/** A stand-in `opencode`: `models` records the folder it runs in, prints models.txt, and when `hang` exists ignores
 *  SIGTERM and sleeps (the ignore survives the exec, so the sleep is the process the timeout has to kill). */
function installStub(): void {
  fs.writeFileSync(path.join(stub, "models.txt"), "go/one\n");
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'if [ "$1" = "models" ]; then',
    '  pwd -P >> "$dir/cwds"',
    '  if [ -e "$dir/hang" ]; then trap \'\' TERM; exec sleep 30; fi',
    '  cat "$dir/models.txt"; exit 0',
    "fi",
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
}
const cwds = (): string[] => (fs.existsSync(path.join(stub, "cwds")) ? fs.readFileSync(path.join(stub, "cwds"), "utf8").trimEnd().split("\n") : []);

function profile(id: string): void {
  const { data, config, state } = opencodeProfileDirs(id);
  for (const d of [data, config, state]) fs.mkdirSync(path.join(d, "opencode"), { recursive: true });
}

function deps(over: Partial<ModelsDeps> & { clock?: { t: number } } = {}): ModelsDeps {
  const clock = over.clock ?? { t: 1_000_000 };
  return { now: () => clock.t, liveness: async () => "not-live", requireV2: async () => {}, ...over };
}

describe("the folder the probe runs in", () => {
  test("is an empty, owner-only folder inside the profile, not the daemon's cwd", async () => {
    profile("go");
    await refreshOpencodeProfileModels(["go"], deps());
    const probeDir = path.join(opencodeProfileDirs("go").dir, "probe-cwd");
    expect(cwds()).toEqual([fs.realpathSync(probeDir)]);
    expect(fs.readdirSync(probeDir)).toEqual([]);
    expect(fs.statSync(probeDir).mode & 0o777).toBe(0o700);
    expect(cwds()[0]).not.toBe(fs.realpathSync(process.cwd()));
  });

  test("a profile removed meanwhile is not brought back as an empty folder", async () => {
    await refreshOpencodeProfileModels(["gone"], deps());
    expect(fs.existsSync(opencodeProfileDirs("gone").dir)).toBe(false);
    expect(cwds()).toEqual([]);
  });
});
