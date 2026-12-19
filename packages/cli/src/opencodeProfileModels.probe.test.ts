// How the models probe runs: in an empty folder of the profile, behind a marker a launch waits for, and killed outright
// when it outlives its timeout. OpenCode is a stub script on PATH (never a real binary); HOME and the codecast dir are
// in a temp dir. The timeout case goes through the real kill path with a stub that ignores SIGTERM, and a stub that
// starts a grandchild (the shape of the npm install: a wrapper whose child is the binary) shows the whole group dies.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import {
  MODELS_RETRY_MS,
  opencodeProfileRunModels,
  refreshOpencodeProfileModels,
  resetOpencodeProfileModelsForTests,
  type ModelsDeps,
} from "./opencodeProfileModels.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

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

/** A stand-in `opencode`: `models` records the folder it runs in, then prints models.txt.
 *  When `hang` exists it ignores SIGTERM and sleeps (the ignore survives the exec, so the sleep is the process the
 *  timeout has to kill). When `fork` exists it starts a grandchild, records its pid in `gpid` and waits for
 *  it, like a wrapper whose child is the real binary. */
function installStub(): void {
  fs.writeFileSync(path.join(stub, "models.txt"), "go/one\n");
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'if [ "$1" = "models" ]; then',
    '  pwd -P >> "$dir/cwds"',
    '  if [ -e "$dir/fork" ]; then sleep 8 & echo $! > "$dir/gpid"; wait; fi',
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

describe("a probe that outlives its timeout", () => {
  test("is killed even when it ignores SIGTERM: the pass settles, the old list stays, and a later pass runs", async () => {
    profile("go");
    const clock = { t: 1_000_000 };
    await refreshOpencodeProfileModels(["go"], deps({ clock }));
    expect(opencodeProfileRunModels("go")).toEqual(["go/one"]);

    fs.writeFileSync(path.join(stub, "hang"), "");
    fs.writeFileSync(path.join(stub, "models.txt"), "go/two\n");
    clock.t += 6 * 60 * 60 * 1000;
    const started = Date.now();
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock, timeoutMs: 300 }))).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000); // not the stub's 30 s sleep
    expect(opencodeProfileRunModels("go")).toEqual(["go/one"]);
    expect(cwds()).toHaveLength(2);

    // The failure is scheduled like any other: not before the retry delay, then the pass runs again.
    fs.rmSync(path.join(stub, "hang"));
    await refreshOpencodeProfileModels(["go"], deps({ clock }));
    expect(cwds()).toHaveLength(2);
    clock.t += MODELS_RETRY_MS;
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock }))).toBe(true);
    expect(opencodeProfileRunModels("go")).toEqual(["go/two"]);
  }, 20_000);
});

/** A pid that no longer runs: the kill fails with ESRCH, or (a container with no init to reap it) it is a zombie. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
  try {
    return /^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}
const grandchild = (): number => Number(fs.readFileSync(path.join(stub, "gpid"), "utf8"));

describe("a probe whose OpenCode starts a process of its own", () => {
  test("a timeout kills the whole group: the grandchild is dead when the pass settles", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "fork"), "");
    const started = Date.now();
    expect(await refreshOpencodeProfileModels(["go"], deps({ timeoutMs: 300 }))).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000); // not the grandchild's 8 s sleep
    const pid = grandchild();
    await pollUntil(() => gone(pid), "the grandchild to die");
  }, 20_000);

  test("output over the cap fails the run and kills the group", async () => {
    profile("go");
    // A stub that floods stdout past the cap, with the grandchild still running.
    fs.writeFileSync(path.join(stub, "opencode"), [
      "#!/bin/sh",
      'dir="$(dirname "$0")"',
      'if [ "$1" = "models" ]; then',
      '  sleep 8 & echo $! > "$dir/gpid"',
      '  yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -c 2000000; wait',
      "fi",
      "",
    ].join("\n"), { mode: 0o755 });
    expect(await refreshOpencodeProfileModels(["go"], deps({ timeoutMs: 20_000 }))).toBe(false);
    expect(opencodeProfileRunModels("go")).toBeNull();
    const pid = grandchild();
    await pollUntil(() => gone(pid), "the grandchild to die");
  }, 30_000);
});
