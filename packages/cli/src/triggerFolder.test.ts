import { expect, test } from "bun:test";
import { folderOnDevice } from "./triggerFolder.js";

const MAC = ["/Users/ashot/src/codecast", "/Users/ashot/src/union-mobile", "/Users/ashot/.claude"];
const HOST = ["/home/ubuntu/src/codecast", "/home/ubuntu/work/union-mobile", "/home/ubuntu/src/twin", "/home/ubuntu/work/twin", "/home/ubuntu/.claude"];

test("the same place under the other machine's home", () => {
  expect(folderOnDevice("/home/ubuntu/src/codecast", MAC)).toBe("/Users/ashot/src/codecast");
  expect(folderOnDevice("/Users/ashot/src/codecast/packages/cli", HOST)).toBe("/home/ubuntu/src/codecast/packages/cli");
  expect(folderOnDevice("/home/ubuntu", MAC)).toBe("/Users/ashot");
});

test("a worktree becomes its repository, since the other machine has no such worktree", () => {
  expect(folderOnDevice("/home/ubuntu/src/codecast/.codecast/worktrees/fix-a/packages", MAC)).toBe("/Users/ashot/src/codecast/packages");
});

test("a project kept under another parent is found by its name", () => {
  expect(folderOnDevice("/Users/ashot/src/union-mobile/outreach", HOST)).toBe("/home/ubuntu/work/union-mobile/outreach");
});

test("no guess when the name fits two projects, none, or two homes", () => {
  expect(folderOnDevice("/Users/ashot/code/twin", HOST)).toBeNull();
  expect(folderOnDevice("/Users/ashot/src/family", HOST)).toBeNull();
  expect(folderOnDevice("/srv/app", HOST)).toBeNull();
  expect(folderOnDevice("/Users/x/src/app", ["/Users/a/src/app", "/Users/b/src/app"])).toBeNull();
});

test("a folder the machine already has is kept", () => {
  expect(folderOnDevice("/home/ubuntu/src/codecast/docs", HOST)).toBe("/home/ubuntu/src/codecast/docs");
});
