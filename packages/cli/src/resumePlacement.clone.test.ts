import { expect, test } from "bun:test";
import { cloneDestination } from "./resumePlacement.js";

const repo = { git_root: "/Users/dana/git/meadowlark", git_remote_url: "git@github.com:meadowlarkai/meadowlark.git" };

test("a start for a checkout this machine lacks clones it to the same place under this home", () => {
  expect(cloneDestination("/Users/dana/git/meadowlark", repo, "/Users/rentamac"))
    .toEqual({ root: "/Users/rentamac/git/meadowlark", cwd: "/Users/rentamac/git/meadowlark" });
  expect(cloneDestination("/Users/dana/git/meadowlark/backend", repo, "/home/ubuntu"))
    .toEqual({ root: "/home/ubuntu/git/meadowlark", cwd: "/home/ubuntu/git/meadowlark/backend" });
});

test("a repo outside any home lands at ~/<name>", () => {
  expect(cloneDestination("/opt/src/app", { git_root: "/opt/src/app", git_remote_url: "x" }, "/Users/a"))
    .toEqual({ root: "/Users/a/app", cwd: "/Users/a/app" });
});

test("nothing to clone without a remote, and never into the home folder itself", () => {
  expect(cloneDestination("/Users/dana/git/meadowlark", { git_root: repo.git_root, git_remote_url: null }, "/Users/r")).toBeNull();
  expect(cloneDestination("/Users/dana", { git_root: "/Users/dana", git_remote_url: "x" }, "/Users/r")).toBeNull();
  expect(cloneDestination("/Users/dana/git/x", repo, undefined)).toBeNull();
});
