import { expect, test } from "bun:test";
import { sidebarFolders } from "../sidebarFolders";

const row = (git_root: string, updated_at: number, git_remote_url?: string) => ({ git_root, updated_at, git_remote_url });
const scratch = "/home/me/.t3/scratch/2026-12-28-act-as-the-reviewer-d341ae53";

test("scratch folders are left out of the sidebar, however many sessions they held", () => {
  const rows = [row(scratch, 9), row(scratch, 8), row(scratch, 7), row("/home/me/.t3/scratch/check-the-new-menu-today", 6), row("/home/me/src/billing", 5)];
  expect(sidebarFolders(rows)).toEqual(["/home/me/src/billing"]);
});

test("the scratch folder the feed is filtered by keeps its row", () => {
  const rows = [row(scratch, 9), row("/home/me/src/billing", 5), row("/home/me/src/billing", 4)];
  expect(sidebarFolders(rows, scratch)).toEqual(["/home/me/src/billing", scratch]);
});

test("a repository is one folder across its worktrees and machines, busiest first", () => {
  const remote = "https://github.com/acme/billing.git";
  const rows = [
    row("/home/me/src/site", 9),
    row("/home/me/src/billing", 5, remote),
    row("/home/me/.t3/worktrees/billing/t3-0f8c4237-5b9f3d7b1b50031b", 8, remote),
    row("/Users/me/code/billing", 4, remote),
  ];
  expect(sidebarFolders(rows)).toEqual(["/home/me/src/billing", "/home/me/src/site"]);
});

test("a repository open only in generated worktrees keeps its folder", () => {
  const worktree = "/home/me/.t3/worktrees/billing/t3-0f8c4237-5b9f3d7b1b50031b";
  expect(sidebarFolders([row(worktree, 8, "https://github.com/acme/billing.git")])).toEqual([worktree]);
  expect(sidebarFolders([row(worktree, 8)])).toEqual([]);
});
