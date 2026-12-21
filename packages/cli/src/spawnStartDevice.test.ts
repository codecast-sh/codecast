import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnStartDevice } from "./spawnArgs.js";
import { folderOutsideHome } from "./folderSync.js";
import { missingResumeFolderError } from "./resumePlacement.js";

const here = "dev-laptop";

const base = { worker: false, cloud: false, folderHere: true, folderOutsideHome: false, thisDevice: here };

test("a worker whose folder is on this machine starts on this machine", () => {
  expect(spawnStartDevice({ ...base, worker: true })).toBe(here);
});

test("any spawn into a folder outside home starts on this machine, worker or not", () => {
  expect(spawnStartDevice({ ...base, folderOutsideHome: true })).toBe(here);
  expect(spawnStartDevice({ ...base, worker: true, folderOutsideHome: true })).toBe(here);
});

test("a picked machine always wins", () => {
  expect(spawnStartDevice({ ...base, device: "nose", worker: true, folderOutsideHome: true })).toBe("nose");
});

test("routing is left to the server for a plain spawn in a home folder, a cloud start, or a folder not here", () => {
  expect(spawnStartDevice(base)).toBeUndefined();
  expect(spawnStartDevice({ ...base, worker: true, cloud: true, folderOutsideHome: true })).toBeUndefined();
  expect(spawnStartDevice({ ...base, worker: true, folderHere: false })).toBeUndefined();
});

test("only a folder outside home counts: home itself and its private folders are on every machine", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-"));
  expect(await folderOutsideHome(outside, home)).toBe(true);
  expect(await folderOutsideHome(home, home)).toBe(false);
  expect(await folderOutsideHome(path.join(home, ".claude", "x"), home)).toBe(false);
  expect(await folderOutsideHome(path.join(home, "code", "app"), home)).toBe(false);
  expect(await folderOutsideHome(outside, "")).toBe(false);
});

test("a folder that can't travel says so instead of blaming the other machines", () => {
  const p = "/private/tmp/claude-501/x/scratchpad/wt";
  const msg = missingResumeFolderError(p, `${p} is outside your home folder`, `${p} is outside your home folder`);
  expect(msg).toBe(`${p} is outside your home folder, so it can't be copied here from the machine that has it. Start the session on that machine.`);
  expect(msg).not.toContain("couldn't be fetched");
});

test("a real peer failure keeps its wording", () => {
  expect(missingResumeFolderError("/Users/a/p", "no machine answered")).toContain("couldn't be fetched from your other machines: no machine answered");
});
