// Each OpenCode profile's model list: parsing, the cap, the schedule, the skip rules and the report. OpenCode is a
// stub script on PATH that answers --version and `models`, counts every call and never runs a session. Clocks are
// injected and nothing waits, so no assertion depends on wall-clock time.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MAX_OPENCODE_MODELS_PER_PROFILE, MAX_OPENCODE_MODELS_TOTAL } from "@codecast/shared/contracts/opencodeProfile";
import { normalizeOpencodeProfileInventory } from "@codecast/shared/contracts/opencodeProfile";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import { resetOpencodeVersionProbeForTests } from "./opencodeProfileLaunch.js";
import {
  collectOpencodeProfileInventory,
  hashOpencodeProfiles,
  collectOpencodeProfiles,
  ensureOpencodeProfileInventoryFresh,
  resetOpencodeProfileInventoryForTests,
  setOpencodeModelsRefresherForTests,
} from "./opencodeProfileInventory.js";
import {
  MODELS_MAX_OUTPUT_BYTES,
  MODELS_REFRESH_MS,
  MODELS_RETRY_MS,
  opencodeProfileRunModels,
  parseProfileModels,
  refreshOpencodeProfileModels,
  resetOpencodeProfileModelsForTests,
  type ModelsDeps,
} from "./opencodeProfileModels.js";

let root: string;
let stub: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-models-"));
  stub = path.join(root, "stub");
  fs.mkdirSync(stub);
  fs.mkdirSync(path.join(root, "home"));
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = path.join(root, "home");
  process.env.PATH = `${stub}:/usr/bin:/bin`;
  resetOpencodeVersionProbeForTests();
  resetOpencodeProfileModelsForTests();
  resetOpencodeProfileInventoryForTests();
  installStub("opencode v2.5.1");
  writeModels(["go/one"]);
});

afterEach(() => {
  setOpencodeModelsRefresherForTests(() => {});
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

/** A stand-in `opencode`: --version from a file, `models` prints models.txt (or exits 1 when `fail` exists) and
 *  records its argv and the profile roots it ran under. */
function installStub(version: string): void {
  fs.writeFileSync(path.join(stub, "version"), `${version}\n`);
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'echo "$@" >> "$dir/calls"',
    'if [ "$1" = "--version" ]; then cat "$dir/version"; exit 0; fi',
    'if [ "$1" = "models" ]; then',
    '  echo "data=$XDG_DATA_HOME key=${OPENCODE_API_KEY:-none}" >> "$dir/envs"',
    '  if [ -e "$dir/fail" ]; then echo "boom" >&2; exit 1; fi',
    '  cat "$dir/models.txt"; exit 0',
    "fi",
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
}
const writeModels = (lines: string[]): void => fs.writeFileSync(path.join(stub, "models.txt"), lines.join("\n") + "\n");
const calls = (): string[] => (fs.existsSync(path.join(stub, "calls")) ? fs.readFileSync(path.join(stub, "calls"), "utf8").trimEnd().split("\n") : []);
const modelCalls = (): number => calls().filter((c) => c.startsWith("models")).length;

function profile(id: string, config?: string): void {
  const { data, config: cfg, state } = opencodeProfileDirs(id);
  for (const d of [data, cfg, state]) fs.mkdirSync(path.join(d, "opencode"), { recursive: true });
  if (config !== undefined) fs.writeFileSync(path.join(cfg, "opencode", "opencode.json"), config);
}

/** The deps of a pass that never looks at the machine: not live, v2, and a clock the test moves. */
function deps(over: Partial<ModelsDeps> & { clock?: { t: number } } = {}): ModelsDeps {
  const clock = over.clock ?? { t: 1_000_000 };
  return { now: () => clock.t, liveness: async () => "not-live", requireV2: async () => {}, ...over };
}

describe("parsing", () => {
  test("keeps provider/model ids, drops noise, duplicates and ids the contract rejects, sorted", () => {
    const out = [
      "opencode-go/kimi-k2", "warning: something", "", "  go/b  ", "go/a", "go/a", "https://evil.example/x",
      "bad id/with space", "a/" + "x".repeat(300),
    ].join("\n");
    expect(parseProfileModels(out)).toEqual(["go/a", "go/b", "opencode-go/kimi-k2"]);
  });

  test("is capped at the per-profile limit", () => {
    const out = Array.from({ length: MAX_OPENCODE_MODELS_PER_PROFILE + 50 }, (_, i) => `p/m${String(i).padStart(4, "0")}`).join("\n");
    expect(parseProfileModels(out)).toHaveLength(MAX_OPENCODE_MODELS_PER_PROFILE);
  });
});

describe("a pass", () => {
  test("runs `opencode models --standalone` under the profile's own environment and keeps the list", async () => {
    profile("go");
    process.env.OPENCODE_API_KEY = "fake-machine-key";
    writeModels(["go/b", "go/a"]);
    expect(await refreshOpencodeProfileModels(["go"], deps())).toBe(true);
    expect(opencodeProfileRunModels("go")).toEqual(["go/a", "go/b"]);
    expect(calls().filter((c) => c.startsWith("models"))).toEqual(["models --standalone"]);
    const envs = fs.readFileSync(path.join(stub, "envs"), "utf8");
    expect(envs).toContain(`data=${opencodeProfileDirs("go").data} `);
    expect(envs).toContain("key=none"); // the machine's key never reaches it
  });

  test("goes through the profiles one at a time, in order", async () => {
    for (const id of ["a", "b", "c"]) profile(id);
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    await refreshOpencodeProfileModels(["a", "b", "c"], deps({
      run: async (id) => {
        order.push(id);
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 0));
        active--;
        return "p/m";
      },
    }));
    expect(order).toEqual(["a", "b", "c"]);
    expect(peak).toBe(1);
  });

  test("a second pass started while one runs does nothing", async () => {
    profile("go");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let runs = 0;
    const first = refreshOpencodeProfileModels(["go"], deps({ run: async () => { runs++; await gate; return "p/m"; } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(await refreshOpencodeProfileModels(["go"], deps({ run: async () => { runs++; return "p/m"; } }))).toBe(false);
    release();
    await first;
    expect(runs).toBe(1);
  });

  test("a profile runs again only after six hours, and a failed run waits less", async () => {
    profile("go");
    const clock = { t: 1_000_000 };
    let runs = 0;
    const ok = async () => { runs++; return "p/m"; };
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: ok }));
    clock.t += MODELS_REFRESH_MS - 1;
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: ok }));
    expect(runs).toBe(1);
    clock.t += 1;
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: ok }));
    expect(runs).toBe(2);

    resetOpencodeProfileModelsForTests();
    runs = 0;
    const bad = async () => { runs++; throw new Error("x"); };
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: bad }));
    clock.t += MODELS_RETRY_MS - 1;
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: bad }));
    expect(runs).toBe(1);
    clock.t += 1;
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: bad }));
    expect(runs).toBe(2);
  });

  test("a failed or timed out run keeps the previous list, and a profile never run reports none", async () => {
    profile("go");
    const clock = { t: 1_000_000 };
    expect(opencodeProfileRunModels("go")).toBeNull();
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: async () => { throw new Error("timed out"); } }));
    expect(opencodeProfileRunModels("go")).toBeNull();
    clock.t += MODELS_RETRY_MS;
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: async () => "go/kept" }));
    clock.t += MODELS_REFRESH_MS;
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock, run: async () => { throw new Error("timed out"); } }))).toBe(false);
    expect(opencodeProfileRunModels("go")).toEqual(["go/kept"]);
    clock.t += MODELS_REFRESH_MS;
    await refreshOpencodeProfileModels(["go"], deps({ clock, run: async () => "\n\n" })); // empty output is not a list
    expect(opencodeProfileRunModels("go")).toEqual(["go/kept"]);
  });

  test("a real failing run (non-zero exit) keeps the list", async () => {
    profile("go");
    const clock = { t: 1_000_000 };
    await refreshOpencodeProfileModels(["go"], deps({ clock }));
    expect(opencodeProfileRunModels("go")).toEqual(["go/one"]);
    fs.writeFileSync(path.join(stub, "fail"), "");
    clock.t += MODELS_REFRESH_MS;
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock }))).toBe(false);
    expect(modelCalls()).toBe(2);
    expect(opencodeProfileRunModels("go")).toEqual(["go/one"]);
  });

  test("output over the size cap fails the run", async () => {
    profile("go");
    fs.writeFileSync(path.join(stub, "models.txt"), ("go/m\n").repeat(Math.ceil(MODELS_MAX_OUTPUT_BYTES / 5) + 10));
    await refreshOpencodeProfileModels(["go"], deps());
    expect(modelCalls()).toBe(1);
    expect(opencodeProfileRunModels("go")).toBeNull();
  });

  test("a profile with a session live in it is skipped, and tried again on the next pass", async () => {
    profile("go");
    let liveness: "live" | "unknown" | "not-live" = "live";
    let runs = 0;
    const d = deps({ liveness: async () => liveness, run: async () => { runs++; return "p/m"; } });
    await refreshOpencodeProfileModels(["go"], d);
    liveness = "unknown";
    await refreshOpencodeProfileModels(["go"], d);
    expect(runs).toBe(0);
    liveness = "not-live";
    await refreshOpencodeProfileModels(["go"], d); // the same clock: nothing was scheduled by the skips
    expect(runs).toBe(1);
  });

  test("only the live profile is skipped", async () => {
    profile("a");
    profile("b");
    const ran: string[] = [];
    await refreshOpencodeProfileModels(["a", "b"], deps({ liveness: async (id) => (id === "a" ? "live" : "not-live"), run: async (id) => { ran.push(id); return "p/m"; } }));
    expect(ran).toEqual(["b"]);
  });

  test("OpenCode v1 runs nothing but the version probe, and the next try waits", async () => {
    profile("go");
    installStub("opencode v1.9.0");
    const clock = { t: 1_000_000 };
    const real: ModelsDeps = { now: () => clock.t, liveness: async () => "not-live" };
    await refreshOpencodeProfileModels(["go"], real);
    await refreshOpencodeProfileModels(["go"], real);
    expect(calls()).toEqual(["--version"]);
    clock.t += MODELS_RETRY_MS;
    installStub("opencode v2.5.1");
    await refreshOpencodeProfileModels(["go"], real);
    expect(opencodeProfileRunModels("go")).toEqual(["go/one"]);
  });

  test("no profiles: nothing is spawned", async () => {
    expect(await refreshOpencodeProfileModels([], { now: () => 1 })).toBe(false);
    expect(calls()).toEqual([]);
  });

  test("a profile that went away forgets its list", async () => {
    profile("go");
    await refreshOpencodeProfileModels(["go"], deps());
    expect(opencodeProfileRunModels("go")).not.toBeNull();
    await refreshOpencodeProfileModels(["other"], deps());
    expect(opencodeProfileRunModels("go")).toBeNull();
  });
});

describe("the report", () => {
  test("a profile reports its config's models until a run lands, then the run's list", async () => {
    profile("go", JSON.stringify({ model: "cfg/model" }));
    const models = async () => (await collectOpencodeProfiles())[0].models.map((m) => m.id);
    expect(await models()).toEqual(["cfg/model"]);
    await refreshOpencodeProfileModels(["go"], deps());
    expect(await models()).toEqual(["go/one"]);
  });

  test("the hash changes only when a list does", async () => {
    profile("go");
    const clock = { t: 1_000_000 };
    await refreshOpencodeProfileModels(["go"], deps({ clock }));
    const first = hashOpencodeProfiles(await collectOpencodeProfiles());
    clock.t += MODELS_REFRESH_MS;
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock }))).toBe(false);
    expect(hashOpencodeProfiles(await collectOpencodeProfiles())).toBe(first);
    writeModels(["go/one", "go/two"]);
    clock.t += MODELS_REFRESH_MS;
    expect(await refreshOpencodeProfileModels(["go"], deps({ clock }))).toBe(true);
    expect(hashOpencodeProfiles(await collectOpencodeProfiles())).not.toBe(first);
  });

  test("the lists are the shape the server reads, within its total cap", async () => {
    for (const id of ["a", "b", "c"]) profile(id);
    const big = Array.from({ length: MAX_OPENCODE_MODELS_PER_PROFILE }, (_, i) => `p/m${String(i).padStart(4, "0")}`);
    writeModels(big);
    await refreshOpencodeProfileModels(["a", "b", "c"], deps());
    const report = await collectOpencodeProfileInventory();
    expect(report.profiles.reduce((n, p) => n + p.models.length, 0)).toBe(MAX_OPENCODE_MODELS_TOTAL);
    const seen = normalizeOpencodeProfileInventory(report)!;
    expect(seen.profiles.map((p) => p.models.length)).toEqual(report.profiles.map((p) => p.models.length));
    expect(JSON.stringify(report)).not.toContain(root);
  });
});

describe("the heartbeat's collection starts the refresh", () => {
  test("a machine with no profile spawns nothing", async () => {
    setOpencodeModelsRefresherForTests((ids) => { void import("./opencodeProfileModels.js").then((m) => m.refreshOpencodeProfileModels(ids)); });
    await ensureOpencodeProfileInventoryFresh();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls()).toEqual([]);
  });

  test("a machine with a profile refreshes it in the background", async () => {
    profile("go");
    const seen: string[][] = [];
    setOpencodeModelsRefresherForTests((ids) => { seen.push(ids); });
    await ensureOpencodeProfileInventoryFresh();
    expect(seen).toEqual([["go"]]);
  });
});
