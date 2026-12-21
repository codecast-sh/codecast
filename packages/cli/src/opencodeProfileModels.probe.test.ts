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
import { PROBE_MARKER_STALE_MS, launchedRecently, noteProfileLaunch, waitForProbeMarker } from "./opencodeProfileProbeMarker.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

// The timeout a hanging stub is given. It has to outlast the stub's own start (a shell that records its folder and starts
// its grandchild before it hangs), which takes seconds on a loaded Mac; shorter, the kill lands before the stub has done
// what the test then reads (ct-115678).
const HANG_TIMEOUT_MS = 3_000;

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
  // A grandchild that outlived its test (a group that was not killed) must not outlive the run.
  try {
    process.kill(Number(fs.readFileSync(path.join(stub, "gpid"), "utf8")), "SIGKILL");
  } catch {}
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

/** A stand-in `opencode`: `models` records the folder it runs in and the probe marker as it was at that moment, then
 *  prints models.txt. When `hang` exists it ignores SIGTERM and sleeps (the ignore survives the exec, so the sleep is the
 *  process the timeout has to kill). When `fork` exists it starts a grandchild, records its pid in `gpid` and waits for
 *  it, like a wrapper whose child is the real binary. */
function installStub(): void {
  fs.writeFileSync(path.join(stub, "models.txt"), "go/one\n");
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'if [ "$1" = "models" ]; then',
    '  pwd -P >> "$dir/cwds"',
    '  if [ -e "$dir/markerpath" ]; then cp "$(cat "$dir/markerpath")" "$dir/marker-at-exec"; fi',
    '  if [ -e "$dir/fork" ]; then sleep 30 & echo $! > "$dir/gpid"; wait; fi',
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
const markerFile = (id: string): string => path.join(opencodeProfileDirs(id).dir, "models-probe.marker");
const noteFile = (id: string): string => path.join(opencodeProfileDirs(id).dir, "launch.note");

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
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock, timeoutMs: HANG_TIMEOUT_MS }))).toBe(false);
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
/** The grandchild's pid is written by the stub a moment after the run starts. */
const grandchildStarted = (): Promise<number> => pollUntil(() => fs.existsSync(path.join(stub, "gpid")) && fs.readFileSync(path.join(stub, "gpid"), "utf8").trim() !== "", "the stub's grandchild to start");

describe("a probe whose OpenCode starts a process of its own", () => {
  test("a timeout kills the whole group: the grandchild is dead when the pass settles", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "fork"), "");
    const started = Date.now();
    expect(await refreshOpencodeProfileModels(["go"], deps({ timeoutMs: HANG_TIMEOUT_MS }))).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000); // not the grandchild's 30 s sleep
    const pid = grandchild();
    await pollUntil(() => gone(pid), "the grandchild to die", { ms: 1000 });
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  }, 20_000);

  test("output over the cap fails the run and kills the group", async () => {
    profile("go");
    // A stub that floods stdout past the cap, with the grandchild still running.
    fs.writeFileSync(path.join(stub, "opencode"), [
      "#!/bin/sh",
      'dir="$(dirname "$0")"',
      'if [ "$1" = "models" ]; then',
      '  sleep 30 & echo $! > "$dir/gpid"',
      '  yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -c 2000000; wait',
      "fi",
      "",
    ].join("\n"), { mode: 0o755 });
    expect(await refreshOpencodeProfileModels(["go"], deps({ timeoutMs: 20_000 }))).toBe(false);
    expect(opencodeProfileRunModels("go")).toBeNull();
    const pid = grandchild();
    await pollUntil(() => gone(pid), "the grandchild to die", { ms: 1000 });
  }, 30_000);

  test("a launch that arrives mid-probe kills the group, and the launch's wait ends quickly", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "fork"), "");
    const pass = refreshOpencodeProfileModels(["go"], deps({ timeoutMs: 20_000 }));
    const pid = await grandchildStarted().then(() => grandchild());
    expect(fs.existsSync(markerFile("go"))).toBe(true);
    const arrived = Date.now();
    noteProfileLaunch("go"); // what a launch does first, before it waits for the marker
    expect(launchedRecently("go")).toBe(true);
    await waitForProbeMarker("go");
    expect(Date.now() - arrived).toBeLessThan(3_000); // not the probe's 20 s timeout
    expect(fs.existsSync(markerFile("go"))).toBe(false);
    expect(await pass).toBe(false);
    await pollUntil(() => gone(pid), "the grandchild to die", { ms: 1000 });
    expect(opencodeProfileRunModels("go")).toBeNull();
  }, 30_000);

  test("a launch noted during the recheck, before OpenCode starts, ends the probe at once", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "hang"), "");
    let calls = 0;
    const liveness = async (): Promise<"not-live"> => {
      if (++calls === 2) noteProfileLaunch("go"); // the launch lands in the recheck, after the note check and before the run
      return "not-live";
    };
    const started = Date.now();
    expect(await refreshOpencodeProfileModels(["go"], deps({ liveness, timeoutMs: 4_000 }))).toBe(false);
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeLessThan(2_000); // not the probe's 4 s timeout
    expect(cwds()).toHaveLength(1);
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  }, 20_000);

  test("a note from before the probe began does not stop it", async () => {
    profile("go");
    // A recent note keeps the pass off the profile altogether, so this one is aged past the grace: older than the run.
    noteProfileLaunch("go", Date.now() - 70_000);
    expect(await refreshOpencodeProfileModels(["go"], deps())).toBe(true);
    expect(opencodeProfileRunModels("go")).toEqual(["go/one"]);
  });
});

describe("the marker a probe holds", () => {
  test("is refreshed just before OpenCode starts", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "markerpath"), markerFile("go"));
    let afterRecheck = 0;
    const answers: (() => Promise<"not-live">)[] = [
      async () => "not-live",
      async () => { await new Promise((r) => setTimeout(r, 80)); afterRecheck = Date.now(); return "not-live"; },
    ];
    await refreshOpencodeProfileModels(["go"], deps({ liveness: () => (answers.shift() ?? answers[0] ?? (async () => "not-live" as const))() }));
    const at = (JSON.parse(fs.readFileSync(path.join(stub, "marker-at-exec"), "utf8")) as { at: number }).at;
    expect(afterRecheck).toBeGreaterThan(0);
    expect(at).toBeGreaterThanOrEqual(afterRecheck); // written after the recheck, not when the marker was taken
  });

  test("is there while OpenCode runs and gone after a success", async () => {
    profile("go");
    let during: boolean | undefined;
    await refreshOpencodeProfileModels(["go"], deps({ run: async () => { during = fs.existsSync(markerFile("go")); return "p/m"; } }));
    expect(during).toBe(true);
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  });

  test("is gone after a failure", async () => {
    profile("go");
    await refreshOpencodeProfileModels(["go"], deps({ run: async () => { throw new Error("exit 1"); } }));
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  });

  test("is gone after a timeout", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "hang"), "");
    await refreshOpencodeProfileModels(["go"], deps({ timeoutMs: HANG_TIMEOUT_MS }));
    expect(cwds()).toHaveLength(1);
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  }, 20_000);

  test("held by a live marker: the profile is skipped, tried again on the next pass, and the marker is left alone", async () => {
    profile("go");
    const mine = JSON.stringify({ pid: process.pid, at: Date.now() });
    fs.writeFileSync(markerFile("go"), mine);
    let runs = 0;
    const d = deps({ run: async () => { runs++; return "p/m"; } });
    await refreshOpencodeProfileModels(["go"], d);
    expect(runs).toBe(0);
    expect(fs.readFileSync(markerFile("go"), "utf8")).toBe(mine);
    fs.rmSync(markerFile("go"));
    await refreshOpencodeProfileModels(["go"], d);
    expect(runs).toBe(1);
  });

  test("a stale marker does not stop a probe, and is replaced then removed", async () => {
    profile("go");
    fs.writeFileSync(markerFile("go"), JSON.stringify({ pid: process.pid, at: Date.now() - PROBE_MARKER_STALE_MS - 1000 }));
    let runs = 0;
    await refreshOpencodeProfileModels(["go"], deps({ run: async () => { runs++; return "p/m"; } }));
    expect(runs).toBe(1);
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  });
});

describe("a launch or session that appears first", () => {
  test("a launch that just prepared the profile keeps the probe off it until the next pass", async () => {
    profile("go");
    const clock = { t: 1_000_000 };
    fs.writeFileSync(noteFile("go"), String(clock.t - 1000));
    let runs = 0;
    const d = deps({ clock, run: async () => { runs++; return "p/m"; } });
    await refreshOpencodeProfileModels(["go"], d);
    expect(runs).toBe(0);
    expect(fs.existsSync(markerFile("go"))).toBe(false);
    clock.t += 10 * 60 * 1000;
    await refreshOpencodeProfileModels(["go"], d);
    expect(runs).toBe(1);
  });

  test("a session that went live after the first check, before the marker, skips the run", async () => {
    profile("go");
    const answers: ("not-live" | "live")[] = ["not-live", "live"];
    let runs = 0;
    await refreshOpencodeProfileModels(["go"], deps({ liveness: async () => answers.shift() ?? "live", run: async () => { runs++; return "p/m"; } }));
    expect(runs).toBe(0);
    expect(fs.existsSync(markerFile("go"))).toBe(false);
  });
});
