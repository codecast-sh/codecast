import { expect, test } from "bun:test";
import { spawnStartDevice } from "./spawnArgs.js";
import { missingResumeFolderError } from "./resumePlacement.js";

const here = "dev-laptop";

test("a worker whose folder is on this machine starts on this machine", () => {
  expect(spawnStartDevice({ worker: true, cloud: false, folderHere: true, thisDevice: here })).toBe(here);
});

test("a picked machine always wins", () => {
  expect(spawnStartDevice({ device: "nose", worker: true, cloud: false, folderHere: true, thisDevice: here })).toBe("nose");
});

test("routing is left to the server for a folder not here, a cloud start, or a non-worker", () => {
  expect(spawnStartDevice({ worker: true, cloud: false, folderHere: false, thisDevice: here })).toBeUndefined();
  expect(spawnStartDevice({ worker: true, cloud: true, folderHere: true, thisDevice: here })).toBeUndefined();
  expect(spawnStartDevice({ worker: false, cloud: false, folderHere: true, thisDevice: here })).toBeUndefined();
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
