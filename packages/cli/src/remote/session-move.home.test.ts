import { describe, expect, test } from "bun:test";
import { homeFolderKept, isHomeFolder } from "./session-move";

describe("isHomeFolder", () => {
  test("the home folder itself, with or without a trailing slash", () => {
    expect(isHomeFolder("/home/ubuntu", "/home/ubuntu")).toBe(true);
    expect(isHomeFolder("/home/ubuntu/", "/home/ubuntu")).toBe(true);
    expect(isHomeFolder("/home/ubuntu", "/home/ubuntu/")).toBe(true);
  });

  test("a folder inside home or beside it is not home", () => {
    expect(isHomeFolder("/home/ubuntu/src/repo", "/home/ubuntu")).toBe(false);
    expect(isHomeFolder("/home/ubuntu2", "/home/ubuntu")).toBe(false);
    expect(isHomeFolder("/home", "/home/ubuntu")).toBe(false);
  });
});

describe("homeFolderKept: a pull never copies a home folder's tree", () => {
  const homes = { remote: "/home/ubuntu", local: "/Users/me" };

  test("a session that ran in the host's home keeps its files there", () => {
    expect(homeFolderKept({ remoteCwd: "/home/ubuntu", localCwd: "/Users/me" }, homes)).toBeTruthy();
  });

  test("a destination that is this machine's home is never overwritten", () => {
    expect(homeFolderKept({ remoteCwd: "/home/ubuntu/notes", localCwd: "/Users/me/" }, homes)).toBeTruthy();
  });

  test("a project folder on both ends is copied as before", () => {
    expect(homeFolderKept({ remoteCwd: "/home/ubuntu/notes", localCwd: "/Users/me/notes" }, homes)).toBeNull();
  });
});
