import { expect, test } from "bun:test";
import { folderOnDevice, runsInFolder } from "./triggerFolder.js";

const MAC = ["/Users/dev/src/codecast", "/Users/dev/src/acme-app", "/Users/dev/.claude"];
const HOST = ["/home/ubuntu/src/codecast", "/home/ubuntu/work/acme-app", "/home/ubuntu/src/twin", "/home/ubuntu/work/twin", "/home/ubuntu/.claude"];

test("the same place under the other machine's home", () => {
  expect(folderOnDevice("/home/ubuntu/src/codecast", MAC)).toBe("/Users/dev/src/codecast");
  expect(folderOnDevice("/Users/dev/src/codecast/packages/cli", HOST)).toBe("/home/ubuntu/src/codecast/packages/cli");
  expect(folderOnDevice("/home/ubuntu", MAC)).toBe("/Users/dev");
});

test("a worktree becomes its repository, since the other machine has no such worktree", () => {
  expect(folderOnDevice("/home/ubuntu/src/codecast/.codecast/worktrees/fix-a/packages", MAC)).toBe("/Users/dev/src/codecast/packages");
});

test("a project kept under another parent is found by its name", () => {
  expect(folderOnDevice("/Users/dev/src/acme-app/server", HOST)).toBe("/home/ubuntu/work/acme-app/server");
});

test("no guess when the name fits two projects, none, or two homes", () => {
  expect(folderOnDevice("/Users/dev/code/twin", HOST)).toBeNull();
  expect(folderOnDevice("/Users/dev/src/family", HOST)).toBeNull();
  expect(folderOnDevice("/srv/app", HOST)).toBeNull();
  expect(folderOnDevice("/Users/x/src/app", ["/Users/a/src/app", "/Users/b/src/app"])).toBeNull();
});

test("a home among the machine's projects is no project, and holds none", () => {
  const host = ["/Users", "/Users/dev", "/Users/dev/src/acme-app", "/home/ubuntu/src/codecast"];
  expect(folderOnDevice("/Users/dev/src/codecast", host)).toBe("/home/ubuntu/src/codecast");
  expect(folderOnDevice("/Users/dev/src/nowhere", host)).toBeNull();
  const mini = ["/Users/dev", "/Users/mini/src/codecast"];
  expect(folderOnDevice("/home/ubuntu/src/codecast", mini)).toBe("/Users/mini/src/codecast");
  expect(folderOnDevice("/home/ubuntu/src/nowhere", mini)).toBeNull();
});

test("a folder the machine already has is kept", () => {
  expect(folderOnDevice("/home/ubuntu/src/codecast/docs", HOST)).toBe("/home/ubuntu/src/codecast/docs");
});

test("a run uses the folder for a precheck and for a fresh session, asked for or not", () => {
  expect(runsInFolder({ precheck: "true", session: "s" })).toBe(true);
  expect(runsInFolder({ spawn: true, project: "p" })).toBe(true);
  expect(runsInFolder({})).toBe(true);
  expect(runsInFolder({ session: "s" })).toBe(false);
  expect(runsInFolder({ project: "p" })).toBe(false);
});
