// A host kept for its records starts no agent client by itself: agy and opencode can replace their own program when
// they start. The clients here are stubs on PATH that note each start.

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { currentModelInventory, ensureModelInventoryFresh } from "./modelInventory.js";
import { resetOpencodeVersionProbeForTests } from "./opencodeProfileLaunch.js";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import { collectOpencodeProfileInventory } from "./opencodeProfileInventory.js";
import { refreshOpencodeProfileModels, resetOpencodeProfileModelsForTests } from "./opencodeProfileModels.js";
import { shareProfiles } from "./servers/shareOut.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

let root: string;
let saved: NodeJS.ProcessEnv;
const started = () => fs.existsSync(path.join(root, "calls")) ? fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n").sort() : [];
const policy = (text: string) => fs.writeFileSync(path.join(root, "codecast", "host-trees.json"), text);

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "held-models-"));
  for (const dir of ["bin", "home", "codecast"]) fs.mkdirSync(path.join(root, dir));
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = path.join(root, "home");
  process.env.PATH = `${path.join(root, "bin")}:/usr/bin:/bin`;
  for (const name of ["agy", "opencode"]) {
    fs.writeFileSync(path.join(root, "bin", name), `#!/bin/sh\necho ${name} >> "${root}/calls"\nprintf 'go/one\\n'\n`, { mode: 0o755 });
  }
  fs.mkdirSync(opencodeProfileDirs("go").dir, { recursive: true });
  resetOpencodeProfileModelsForTests();
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

const profileRuns = async () => {
  let runs = 0;
  await refreshOpencodeProfileModels(["go"], { liveness: async () => "not-live", requireV2: async () => {}, run: async () => { runs++; return "p/m"; } });
  return runs;
};

test("a held host starts no client for its model lists, and starts them again once the hold is over", async () => {
  for (const held of ['{"hold":{"host":"records"}}', '{"hold":{"host":true}}', "{"]) {
    policy(held);
    expect(ensureModelInventoryFresh(process.env.HOME)).toBeUndefined();
    expect(await profileRuns()).toBe(0);
  }
  expect(started()).toEqual([]);

  // One held folder is no held host.
  policy('{"hold":{"paths":["/srv/kept"]}}');
  expect(await profileRuns()).toBe(1);
  await ensureModelInventoryFresh(process.env.HOME);
  expect(started()).toEqual(["agy", "opencode"]);
  expect(currentModelInventory()?.clients.opencode).toEqual(["go/one"]);
});

test("a hold that comes during a pass stops the next start: a version check, a profile's run, and the profiles after it", async () => {
  fs.mkdirSync(opencodeProfileDirs("two").dir, { recursive: true });
  const calls = path.join(root, "calls");
  const hold = path.join(root, "codecast", "host-trees.json");
  const stub = (onModels: string) => fs.writeFileSync(path.join(root, "bin", "opencode"),
    `#!/bin/sh\necho "$1" >> "${calls}"\nif [ "$1" = "--version" ]; then echo "opencode v2.5.1"; exit 0; fi\n${onModels}\nprintf 'p/m\\n'\n`, { mode: 0o755 });
  const holding = `echo '{"hold":{"host":"records"}}' > "${hold}"`;
  /** One pass over both profiles by the real launcher; the hold comes at liveness check number `heldAt`. */
  const pass = async (heldAt: number) => {
    resetOpencodeProfileModelsForTests();
    resetOpencodeVersionProbeForTests();
    fs.rmSync(calls, { force: true });
    policy("{}");
    let asked = 0;
    await refreshOpencodeProfileModels(["go", "two"], { liveness: async () => { if (++asked === heldAt) policy('{"hold":{"host":"records"}}'); return "not-live"; } });
    return started();
  };
  stub("");
  expect(await pass(1)).toEqual([]); // before the version check
  expect(await pass(2)).toEqual(["--version"]); // before the first profile's run
  stub(holding);
  expect(await pass(0)).toEqual(["--version", "models"]); // while the first profile's run goes on

  // Nothing was put off by the hold: with it gone, the second profile runs at once.
  stub("");
  fs.rmSync(calls);
  policy("{}");
  await refreshOpencodeProfileModels(["go", "two"], { liveness: async () => "not-live" });
  expect(started()).toEqual(["models"]);
}, 30_000);

test("after a restart on a held host the report says which lists are short, and is sent whole once the hold is over", async () => {
  fs.mkdirSync(path.join(opencodeProfileDirs("go").dir, "data", "opencode"), { recursive: true });
  policy("{}");
  expect(await profileRuns()).toBe(1);
  policy('{"hold":{"host":"records"}}');
  const before = await collectOpencodeProfileInventory();
  expect(before).toMatchObject({ profiles: [{ id: "go", models: [{ id: "p/m" }] }] });
  expect(before.models_short).toBeUndefined();

  resetOpencodeProfileModelsForTests(); // what a restart leaves
  const held = await collectOpencodeProfileInventory();
  expect(held).toMatchObject({ profiles: [{ id: "go", models: [] }], models_short: ["go"] });
  expect(shareProfiles("opencode", held)).toMatchObject({ profiles: [{ id: "go", models: [] }], models_short: ["go"] });

  policy("{}");
  const free = await collectOpencodeProfileInventory();
  expect(free.models_short).toBeUndefined();
  expect(free.hash).not.toBe(held.hash);
});
