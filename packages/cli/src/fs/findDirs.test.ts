import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { findDirs, resetFindDirs } from "./findDirs";

let home: string;

beforeEach(() => {
  resetFindDirs();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "finddirs-"));
  for (const d of [
    "code/legislative-red-team/.git",
    "code/legislative-red-team-demo",
    "notes/old/legislative-red-team",
    "Library/legislative-cache",
    ".hidden/legislative",
    "a/b/c/d/legislative-too-deep",
  ]) fs.mkdirSync(path.join(home, d), { recursive: true });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test("finds a folder by name anywhere a few levels under home, exact repos first", async () => {
  const found = await findDirs("legislative-red-team", home);
  expect(found.map((d) => path.relative(home, d.path))).toEqual([
    "code/legislative-red-team",
    "notes/old/legislative-red-team",
    "code/legislative-red-team-demo",
  ]);
  expect(found[0].repo).toBe(true);
});

test("a name that starts with the text outranks a repository where it starts a later word", async () => {
  fs.mkdirSync(path.join(home, "code/esi-jb-placeholder"), { recursive: true });
  fs.mkdirSync(path.join(home, "code/tools-esi-kit/.git"), { recursive: true });
  expect((await findDirs("esi", home)).map((d) => d.name)).toEqual(["esi-jb-placeholder", "tools-esi-kit"]);
});

test("matches the start of the name or a word in it, never mid-word", async () => {
  fs.mkdirSync(path.join(home, "code/sit-design/.git"), { recursive: true });
  fs.mkdirSync(path.join(home, "code/chatbot"), { recursive: true });
  expect(await findDirs("esi", home)).toEqual([]);
  expect(await findDirs("bot", home)).toEqual([]);
});

test("skips Library, dot folders and folders deeper than four levels", async () => {
  const names = (await findDirs("legislative", home)).map((d) => d.name);
  expect(names).not.toContain("legislative-cache");
  expect(names).not.toContain("legislative");
  expect(names).not.toContain("legislative-too-deep");
});

test.skipIf(process.platform !== "darwin")("on macOS, never reads the prompt-guarded Desktop, Documents and Downloads", async () => {
  for (const d of ["Desktop/legislative-a", "Documents/legislative-b", "Downloads/legislative-c", "code/Documents/legislative-d"]) {
    fs.mkdirSync(path.join(home, d), { recursive: true });
  }
  const names = (await findDirs("legislative-", home)).map((d) => d.name);
  expect(names).not.toContain("legislative-a");
  expect(names).not.toContain("legislative-b");
  expect(names).not.toContain("legislative-c");
  expect(names).toContain("legislative-d");
});

test("a path or empty text is not a name search", async () => {
  expect(await findDirs("code/legislative", home)).toEqual([]);
  expect(await findDirs("  ", home)).toEqual([]);
});

test("a linked worktree is a repository and names the checkout it was made from", async () => {
  fs.mkdirSync(path.join(home, "code/app/.git/worktrees/app-fix"), { recursive: true });
  fs.mkdirSync(path.join(home, "code/app-fix"), { recursive: true });
  fs.writeFileSync(path.join(home, "code/app-fix/.git"), `gitdir: ${path.join(home, "code/app/.git/worktrees/app-fix")}\n`);
  const found = await findDirs("app", home);
  expect(found.find((d) => d.name === "app-fix")).toMatchObject({ repo: true, checkout: path.join(home, "code/app") });
  expect(found.find((d) => d.name === "app")?.checkout).toBeUndefined();
});

test("a plain folder inside a repository stays a folder: only its own .git counts", async () => {
  fs.mkdirSync(path.join(home, ".git"), { recursive: true });
  fs.mkdirSync(path.join(home, "Sites/plainfolder"), { recursive: true });
  const [hit] = await findDirs("plainfolder", home);
  expect(hit).toMatchObject({ repo: false });
  expect(hit.checkout).toBeUndefined();
});
