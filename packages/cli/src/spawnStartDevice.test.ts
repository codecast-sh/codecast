import { expect, test } from "bun:test";
import { spawnStartDevice } from "./spawnArgs.js";
import { missingResumeFolderError } from "./resumePlacement.js";

const here = "dev-laptop";

const base = { worker: false, cloud: false, folderHere: true, folderCantTravel: false, thisDevice: here };

test("a worker whose folder is on this machine starts on this machine", () => {
  expect(spawnStartDevice({ ...base, worker: true })).toBe(here);
});

test("any spawn into a folder that can't travel starts on this machine, worker or not", () => {
  expect(spawnStartDevice({ ...base, folderCantTravel: true })).toBe(here);
  expect(spawnStartDevice({ ...base, worker: true, folderCantTravel: true })).toBe(here);
});

test("a picked machine always wins", () => {
  expect(spawnStartDevice({ ...base, device: "nose", worker: true, folderCantTravel: true })).toBe("nose");
});

test("routing is left to the server for a plain spawn in a home folder, a cloud start, or a folder not here", () => {
  expect(spawnStartDevice(base)).toBeUndefined();
  expect(spawnStartDevice({ ...base, worker: true, cloud: true, folderCantTravel: true })).toBeUndefined();
  expect(spawnStartDevice({ ...base, worker: true, folderHere: false })).toBeUndefined();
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
