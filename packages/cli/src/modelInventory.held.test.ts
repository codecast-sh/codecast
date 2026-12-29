// A host kept for its records starts no agent client by itself: agy and opencode can replace their own program when
// they start. The clients here are stubs on PATH that note each start.

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { currentModelInventory, ensureModelInventoryFresh } from "./modelInventory.js";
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
    ensureModelInventoryFresh(process.env.HOME);
    expect(await profileRuns()).toBe(0);
  }
  await Bun.sleep(300);
  expect(started()).toEqual([]);

  // One held folder is no held host.
  policy('{"hold":{"paths":["/srv/kept"]}}');
  expect(await profileRuns()).toBe(1);
  ensureModelInventoryFresh(process.env.HOME);
  for (let i = 0; i < 200 && !currentModelInventory(); i++) await Bun.sleep(25);
  expect(started()).toEqual(["agy", "opencode"]);
  expect(currentModelInventory()?.clients.opencode).toEqual(["go/one"]);
});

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
