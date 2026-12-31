// An isolated session runs only in a worktree of its own (isolatedStart.ts, Union ct-104207). Real git: what matters is
// what git itself takes for the top of a checkout, in a worktree, in the main checkout, and in a folder a killed
// `git worktree add` left behind with no .git link, where git reaches the main checkout.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { blankStartRefusal, forgetRemakeFailure, isolatedResumeCwd, isolatedStartOf, isolatedWorktree, recordIsolatedStart, remakeFailure, resumableIn } from "./isolatedStart.js";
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

  // `cast spawn --cloud --as implementer` makes the worktree over ssh, then starts the session in it (ct-117011).
  test("whose folder already is its worktree uses it, for any agent, and makes nothing inside it", async () => {
    git(root, "worktree", "add", "-q", "-b", `codecast/${NAME}`, tree());
    for (const cwd of [tree(), path.join(tree(), "outreach")]) {
      const conv = conversation();
      const roots: string[] = [];
      const made = await isolatedWorktree(cwd, NAME, conv, (repoRoot, name) => { roots.push(repoRoot); return legacy(repoRoot, name); });
      expect(made).toMatchObject({ worktreePath: tree(), worktreeName: NAME, worktreeBranch: `codecast/${NAME}` });
      expect(roots).toEqual([root]);
      expect(resumableIn(conv, tree())).toBe(true);
    }
    expect(fs.existsSync(path.join(tree(), ".codecast"))).toBe(false);
  });

  test("whose folder is another worktree still gets one of its own", async () => {
    const other = path.join(root, ".codecast", "worktrees", "other");
    git(root, "worktree", "add", "-q", "-b", "codecast/other", other);
    const made = (await isolatedWorktree(other, NAME, conversation(), legacy)) as WorktreeResult;
    expect(made.worktreePath).not.toBe(other);
    expect(made.worktreeName).toBe(NAME);
    expect(ownCheckout(made.worktreePath)).toBe(true);
  });

  test("in a folder outside git starts where it is: there is no checkout to keep it out of", async () => {
    const plain = path.join(base, "notes");
    fs.mkdirSync(plain);
    expect(await isolatedWorktree(plain, NAME, conversation(), legacy)).toBeNull();
  });
});

describe("a resume of an isolated conversation whose worktree is gone (jx7f43r, 2026-12-21)", () => {
  const quiet = () => {};
  const never = async (): Promise<{ error: string }> => { throw new Error("made a worktree"); };

  test("makes it again at the same path, on its own branch with what it committed", async () => {
    const conv = conversation();
    await isolatedWorktree(root, NAME, conv, legacy);
    fs.writeFileSync(path.join(tree(), "outreach", "app.ts"), "export const v = 2;\n");
    git(tree(), "commit", "-qam", "session's work");
    git(root, "worktree", "remove", "--force", tree());
    // The resolver places a torn-down worktree at the checkout it was made from.
    expect(await isolatedResumeCwd(conv, tree(), root, legacy, quiet)).toBe(tree());
    expect(ownCheckout(tree())).toBe(true);
    expect(git(tree(), "rev-parse", "--abbrev-ref", "HEAD")).toBe(`codecast/${NAME}`);
    expect(fs.readFileSync(path.join(tree(), "outreach", "app.ts"), "utf-8")).toBe("export const v = 2;\n");
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  test("makes it from the checkout when its branch went too, in the folder the session ran in", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    const ran = path.join(tree(), "outreach");
    expect(await isolatedResumeCwd(conv, ran, root, legacy, quiet)).toBe(ran);
  });

  test("is refused, never run in the checkout, when it cannot be made or a half-made folder stands there", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    const said: string[] = [];
    expect(await isolatedResumeCwd(conv, tree(), root, async () => ({ error: "fatal: no" }), (l) => said.push(l))).toBeNull();
    expect(said.at(-1)).toBe(`[WORKTREE] could not make ${NAME} again: fatal: no`);
    const other = conversation();
    recordIsolatedStart(other, NAME);
    fs.mkdirSync(tree(), { recursive: true });
    expect(await isolatedResumeCwd(other, tree(), root, never, quiet)).toBeNull();
    expect(remakeFailure(other)).toContain("half-made worktree");
  });

  test("a failed attempt is not made again by the retries behind it, says why, and an explicit restart tries at once", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    let attempts = 0;
    const full = async () => { attempts++; return { error: "fatal: no" }; };
    expect(await isolatedResumeCwd(conv, tree(), root, full, quiet)).toBeNull();
    expect(await isolatedResumeCwd(conv, tree(), root, full, quiet)).toBeNull();
    expect(attempts).toBe(1);
    expect(remakeFailure(conv)).toBe(`This session runs only in its own worktree ${NAME}, which is gone and could not be made again: fatal: no`);
    forgetRemakeFailure(conv);
    expect(await isolatedResumeCwd(conv, tree(), root, legacy, quiet)).toBe(tree());
    expect(remakeFailure(conv)).toBeUndefined();
  });

  test("resumes that come while it is being made wait for the one attempt, though its folder already stands", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    let attempts = 0;
    let finish = () => {};
    const setUp = new Promise<void>((resolve) => { finish = resolve; });
    let standing = () => {};
    const stands = new Promise<void>((resolve) => { standing = resolve; });
    const slow = async (repoRoot: string, name: string) => { attempts++; const made = await legacy(repoRoot, name); standing(); await setUp; return made; };
    const first = isolatedResumeCwd(conv, tree(), root, slow, quiet);
    await stands;
    let settled = false;
    const second = isolatedResumeCwd(conv, tree(), tree(), slow, quiet).then((cwd) => { settled = true; return cwd; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    finish();
    expect(await Promise.all([first, second])).toEqual([tree(), tree()]);
    expect(attempts).toBe(1);
  });

  test("brings back the commits of a branch cast land prune freed", async () => {
    const conv = conversation();
    await isolatedWorktree(root, NAME, conv, legacy);
    fs.writeFileSync(path.join(tree(), "work.ts"), "kept\n");
    git(tree(), "add", ".");
    git(tree(), "commit", "-qm", "session's work");
    git(root, "update-ref", `refs/codecast/land-archive/codecast/${NAME}`, `codecast/${NAME}`);
    git(root, "worktree", "remove", "--force", tree());
    git(root, "branch", "-D", `codecast/${NAME}`);
    expect(await isolatedResumeCwd(conv, tree(), root, legacy, quiet)).toBe(tree());
    expect(fs.readFileSync(path.join(tree(), "work.ts"), "utf-8")).toBe("kept\n");
  });

  test("with its branch checked out elsewhere, is refused without trying git against it", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    git(root, "worktree", "add", "-q", "-b", `codecast/${NAME}`, path.join(root, ".codecast", "worktrees", "holder"));
    expect(await isolatedResumeCwd(conv, tree(), root, never, quiet)).toBeNull();
    expect(remakeFailure(conv)).toContain(`its branch codecast/${NAME} is checked out in another worktree`);
  });

  test("makes nothing for a folder that is not its worktree, one still whole, or a conversation no isolated start recorded", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    expect(await isolatedResumeCwd(conv, root, root, never, quiet)).toBeNull();
    expect(await isolatedResumeCwd(conv, `${tree()}-2`, root, never, quiet)).toBeNull();
    expect(await isolatedResumeCwd(conv, undefined, root, never, quiet)).toBeNull();
    await legacy(root, NAME);
    expect(await isolatedResumeCwd(conv, tree(), tree(), never, quiet)).toBe(tree());
    // Pointed at the checkout while its worktree stands whole: refused, and nothing is said to have failed.
    expect(await isolatedResumeCwd(conv, tree(), root, never, quiet)).toBeNull();
    expect(remakeFailure(conv)).toBeUndefined();
    expect(await isolatedResumeCwd(conversation(), tree(), root, never, quiet)).toBe(root);
  });
});

describe("a resume of an isolated conversation recorded outside its worktree (jx787t2, 2026-12-24)", () => {
  const quiet = () => {};
  const never = async (): Promise<{ error: string }> => { throw new Error("made a worktree"); };

  test("runs in its own worktree when that stands whole, found from any folder of the repository", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    await legacy(root, NAME);
    await legacy(root, "other");
    const outreach = path.join(root, "outreach");
    expect(await isolatedResumeCwd(conv, outreach, outreach, never, quiet)).toBe(tree());
    expect(await isolatedResumeCwd(conv, root, root, never, quiet)).toBe(tree());
    const other = path.join(root, ".codecast", "worktrees", "other");
    expect(await isolatedResumeCwd(conv, other, other, never, quiet)).toBe(tree());
  });

  test("is refused when its worktree is gone or half made, never run in the checkout", async () => {
    const conv = conversation();
    recordIsolatedStart(conv, NAME);
    const outreach = path.join(root, "outreach");
    expect(await isolatedResumeCwd(conv, outreach, outreach, never, quiet)).toBeNull();
    fs.mkdirSync(tree(), { recursive: true });
    expect(await isolatedResumeCwd(conv, outreach, outreach, never, quiet)).toBeNull();
    expect(await isolatedResumeCwd(conv, base, base, never, quiet)).toBeNull();
  });
});

describe("a conversation an isolated start recorded", () => {
  test("is never started blank by a delivery; any other one may be", () => {
    const conv = conversation();
    expect(blankStartRefusal(conv)).toBeNull();
    recordIsolatedStart(conv, NAME);
    expect(blankStartRefusal(conv)).toBe(`it runs only in its worktree ${NAME}, which a delivery cannot make`);
  });

  test("whose start was refused says why to the delivery held behind it, until a start works", async () => {
    const conv = conversation();
    await isolatedWorktree(root, NAME, conv, async () => ({ error: "fatal: no room" }));
    expect(blankStartRefusal(conv)).toBe(`could not make worktree ${NAME}: fatal: no room`);
    await isolatedWorktree(root, NAME, conv, legacy);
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
