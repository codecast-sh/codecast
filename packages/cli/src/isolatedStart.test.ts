// An isolated session runs only in a worktree of its own (isolatedStart.ts, Union ct-104207). Real git: what matters is
// what git itself takes for the top of a checkout, in a worktree, in the main checkout, and in a folder a killed
// `git worktree add` left behind with no .git link, where git reaches the main checkout.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { blankStartRefusal, isolatedStartOf, isolatedWorktree, recordIsolatedStart, resumableIn } from "./isolatedStart.js";
import { createWorktreeLegacy, ownCheckout, type WorktreeResult } from "./worktreeLegacy.js";

let base: string;
let root: string;
let savedDir: string | undefined;
const NAME = "onefix-ct-1";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tree = () => path.join(root, ".codecast", "worktrees", NAME);
const legacy = async (repoRoot: string, name: string) => createWorktreeLegacy(repoRoot, name, () => {});
// Each test's conversations are its own: a start this daemon recorded is held in memory for its life.
let n = 0;
const conversation = () => `conv-${process.pid}-${++n}`;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "isolated-start-")));
  root = path.join(base, "checkout");
  savedDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(base, "host-state");
  fs.mkdirSync(path.join(root, "outreach"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "t");
  fs.writeFileSync(path.join(root, "outreach", "app.ts"), "export const v = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
});

afterEach(() => {
  try { git(root, "worktree", "prune"); } catch {}
  fs.rmSync(base, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
});

describe("what git takes for a checkout of its own", () => {
  test("a checkout's top and a worktree are; a folder inside a checkout, a half-made worktree or nothing are not", () => {
    git(root, "worktree", "add", "-q", "-b", "codecast/other", path.join(root, ".codecast", "worktrees", "other"));
    expect(ownCheckout(root)).toBe(true);
    expect(ownCheckout(path.join(root, ".codecast", "worktrees", "other"))).toBe(true);
    expect(ownCheckout(path.join(root, "outreach"))).toBe(false);
    fs.mkdirSync(path.join(tree(), "outreach"), { recursive: true });
    expect(git(tree(), "rev-parse", "--show-toplevel")).toBe(root);
    expect(ownCheckout(tree())).toBe(false);
    expect(ownCheckout(path.join(base, "gone"))).toBe(false);
  });
});

describe("an isolated start", () => {
  test("makes its worktree and records it, from anywhere in the checkout", async () => {
    const conv = conversation();
    const made = (await isolatedWorktree(path.join(root, "outreach"), NAME, conv, legacy)) as WorktreeResult;
    expect(made.worktreePath).toBe(tree());
    expect(ownCheckout(made.worktreePath)).toBe(true);
    expect(isolatedStartOf(conv)).toBe(NAME);
    expect(JSON.parse(fs.readFileSync(path.join(base, "host-state", "isolated-starts.json"), "utf-8"))[conv].worktree).toBe(NAME);
  });

  test("is refused when a folder at its worktree's path is half made, never started in it", async () => {
    fs.mkdirSync(path.join(tree(), "outreach"), { recursive: true });
    const made = await isolatedWorktree(root, NAME, conversation(), legacy);
    expect(made && "error" in made && made.error).toContain("half-made worktree");
  });

  test("is refused when its checkout cannot be read, or its worktree cannot be made", async () => {
    const unread = await isolatedWorktree(path.join(base, "gone"), NAME, conversation(), legacy);
    expect(unread && "error" in unread && unread.error).toStartWith(`could not read the checkout at ${path.join(base, "gone")} to make worktree ${NAME}`);
    const unmade = await isolatedWorktree(root, NAME, conversation(), async () => ({ error: "fatal: No space left on device" }));
    expect(unmade && "error" in unmade && unmade.error).toContain(`could not make worktree ${NAME}: fatal: No space left on device`);
  });

  test("in a folder outside git starts where it is: there is no checkout to keep it out of", async () => {
    const plain = path.join(base, "notes");
    fs.mkdirSync(plain);
    expect(await isolatedWorktree(plain, NAME, conversation(), legacy)).toBeNull();
  });
});

describe("a conversation an isolated start recorded", () => {
  test("is never started blank by a delivery; any other one may be", () => {
    const conv = conversation();
    expect(blankStartRefusal(conv)).toBeNull();
    recordIsolatedStart(conv, NAME);
    expect(blankStartRefusal(conv)).toBe(`it runs only in its worktree ${NAME}, which a delivery cannot make`);
  });

  test("resumes only inside its own worktree, never in the checkout it was made from", () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    git(root, "worktree", "add", "-q", "-b", `codecast/${NAME}`, tree());
    git(root, "worktree", "add", "-q", "-b", "codecast/other", path.join(root, ".codecast", "worktrees", "other"));
    expect(resumableIn(conv, tree())).toBe(true);
    expect(resumableIn(conv, path.join(tree(), "outreach"))).toBe(true);
    expect(resumableIn(conv, root)).toBe(false);
    expect(resumableIn(conv, path.join(root, "outreach"))).toBe(false);
    expect(resumableIn(conv, path.join(root, ".codecast", "worktrees", "other"))).toBe(false);
    git(root, "worktree", "remove", "--force", tree());
    fs.mkdirSync(path.join(tree(), "outreach"), { recursive: true });
    expect(resumableIn(conv, tree())).toBe(false);
    // One no isolated start recorded resumes wherever its resolver places it.
    expect(resumableIn(conversation(), root)).toBe(true);
    expect(resumableIn(undefined, root)).toBe(true);
  });
});
