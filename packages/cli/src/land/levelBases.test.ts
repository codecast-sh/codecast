import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { levelCheckout } from "./level.js";
import { levelWithRecord, readLevelBases } from "./levelBases.js";
import { levelAfterLand, levelOne } from "./levelSweep.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: os.tmpdir() };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: ENV }).trim();
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf-8");
const status = (dir: string) => execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf-8", env: ENV }).trim();

/**
 * The Nov 26 shape: a session edits line 3 of a file in the shared checkout; the change flow freezes that edit and
 * lands it from its own worktree onto a main that had meanwhile changed line 2. The checkout still holds the edit
 * on its old HEAD, which a level from HEAD's content cannot merge with main's rebased copy of it.
 */
function landedFromCheckout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-level-bases-"));
  dirs.push(root);
  const seed = path.join(root, "seed");
  fs.mkdirSync(seed);
  sh(seed, "init", "-q", "-b", "main");
  write(seed, "a.ts", "1\n2\n3\n4\n5\n");
  write(seed, "b.ts", "b\n");
  write(seed, ".codecast/workspace.toml", "[ship]\nlevel = true\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-qm", "base");
  execFileSync("git", ["clone", "-q", "--bare", seed, path.join(root, "origin.git")], { env: ENV });
  const shared = path.join(root, "shared");
  const other = path.join(root, "other");
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), shared], { env: ENV });
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), other], { env: ENV });
  sh(shared, "remote", "set-head", "origin", "main");

  // The session's edit, in the shared checkout, and the run's freeze of it: a commit on the checkout's HEAD.
  write(shared, "a.ts", "1\n2\n3 session\n4\n5\n");
  sh(shared, "add", "a.ts");
  const frozen = sh(shared, "commit-tree", sh(shared, "write-tree"), "-p", "HEAD", "-m", "frozen");
  sh(shared, "reset", "-q");

  // Main moved next to it, then the change landed rebased onto that.
  write(other, "a.ts", "1\n2 upstream\n3\n4\n5\n");
  sh(other, "commit", "-qam", "upstream");
  write(other, "a.ts", "1\n2 upstream\n3 session\n4\n5\n");
  sh(other, "commit", "-qam", "the session's change, landed");
  const landed = sh(other, "rev-parse", "HEAD");
  sh(other, "push", "-q", "origin", "main");
  sh(shared, "fetch", "-q");
  return { shared, other, frozen, landed };
}

const change = (frozen: string, paths: string[]) => ({ source: "session" as const, tip: frozen, paths });

describe("levelling after Land (ct-110113)", () => {
  test("from HEAD's content the landed copy conflicts and holds the whole checkout", async () => {
    const { shared } = landedFromCheckout();
    const r = await levelCheckout(shared, "origin/main", { dryRun: true });
    expect(r.ok).toBe(false);
    expect(r.conflicts).toEqual(["a.ts"]);
  });

  test("from the frozen blob the copy gives way to what landed, and the checkout is level and clean", async () => {
    const { shared, frozen, landed } = landedFromCheckout();
    const line = await levelAfterLand(shared, change(frozen, ["a.ts"]), landed);
    expect(line).toContain("levelled");
    expect(sh(shared, "rev-parse", "HEAD")).toBe(landed);
    expect(read(shared, "a.ts")).toBe("1\n2 upstream\n3 session\n4\n5\n");
    expect(status(shared)).toBe("");
    // The record is spent once the checkout holds what landed.
    expect(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir"))).toEqual({});
  });

  test("a file the session kept editing after the freeze keeps HEAD's base: its new edit is never overwritten", async () => {
    const { shared, frozen, landed } = landedFromCheckout();
    write(shared, "a.ts", "1\n2\n3 session\n4\n5 still typing\n");
    const line = await levelAfterLand(shared, change(frozen, ["a.ts"]), landed);
    expect(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir"))).toEqual({});
    expect(line).toContain("not levelled");
    expect(read(shared, "a.ts")).toBe("1\n2\n3 session\n4\n5 still typing\n");
  });

  test("a record made while another file holds the level is used by the sweep once that file is sorted", async () => {
    const { shared, other, frozen, landed } = landedFromCheckout();
    // Someone else's edit that conflicts with main holds the level at Land.
    write(other, "b.ts", "b upstream\n");
    sh(other, "commit", "-qam", "b upstream");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
    write(shared, "b.ts", "b mine\n");
    const line = await levelAfterLand(shared, change(frozen, ["a.ts"]), landed);
    expect(line).toContain("b.ts");
    expect(line).not.toContain("a.ts");
    expect(Object.keys(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir")))).toEqual(["a.ts"]);

    write(shared, "b.ts", "b\n");
    const o = await levelOne(shared);
    expect("result" in o && o.result.ok).toBe(true);
    expect(read(shared, "a.ts")).toBe("1\n2 upstream\n3 session\n4\n5\n");
    expect(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir"))).toEqual({});
  });

  test("a recorded base never reverts a file its session put back to HEAD while another file held the level", async () => {
    const { shared, other, frozen, landed } = landedFromCheckout();
    write(other, "b.ts", "b upstream\n");
    sh(other, "commit", "-qam", "b upstream");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
    write(shared, "b.ts", "b mine\n");
    await levelAfterLand(shared, change(frozen, ["a.ts"]), landed);
    // The session discards its shipped copy; later the other file clears.
    sh(shared, "checkout", "--", "a.ts");
    write(shared, "b.ts", "b\n");
    const o = await levelOne(shared);
    expect("result" in o && o.result.ok).toBe(true);
    expect(read(shared, "a.ts")).toBe("1\n2 upstream\n3 session\n4\n5\n");
    expect(status(shared)).toBe("");
  });

  test("a record is spent once HEAD holds what landed, even when the checkout moved by another route", async () => {
    const { shared, other, frozen, landed } = landedFromCheckout();
    write(other, "b.ts", "b upstream\n");
    sh(other, "commit", "-qam", "b upstream");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
    write(shared, "b.ts", "b mine\n");
    await levelAfterLand(shared, change(frozen, ["a.ts"]), landed);
    // b.ts is sorted and the checkout is levelled by hand, as the card's agent does; the record is left behind.
    write(shared, "b.ts", "b upstream\n");
    expect((await levelCheckout(shared, "origin/main", { worktreeBase: new Map([["a.ts", sh(shared, "rev-parse", `${frozen}:a.ts`)]]) })).ok).toBe(true);
    expect(Object.keys(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir")))).toEqual(["a.ts"]);
    // A session edits line 5 and main changes line 2: from HEAD's content that merges cleanly.
    write(shared, "a.ts", "1\n2 upstream\n3 session\n4\n5 later\n");
    write(other, "a.ts", "1\n2 upstream again\n3 session\n4\n5\n");
    sh(other, "commit", "-qam", "a again");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
    const o = await levelOne(shared);
    expect("result" in o && o.result.ok).toBe(true);
    expect(read(shared, "a.ts")).toBe("1\n2 upstream again\n3 session\n4\n5 later\n");
    expect(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir"))).toEqual({});
  });

  test("`cast land level` levels through the record as the sweep does, so the card's agent sees the level go through", async () => {
    const { shared, other, frozen, landed } = landedFromCheckout();
    write(other, "b.ts", "b upstream\n");
    sh(other, "commit", "-qam", "b upstream");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
    write(shared, "b.ts", "b mine\n");
    await levelAfterLand(shared, change(frozen, ["a.ts"]), landed);
    // The agent settles the file on its list, b.ts; a.ts is not on it.
    write(shared, "b.ts", "b upstream\n");
    expect((await levelCheckout(shared, "origin/main", { dryRun: true })).conflicts).toEqual(["a.ts"]);
    const r = await levelWithRecord(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(read(shared, "a.ts")).toBe("1\n2 upstream\n3 session\n4\n5\n");
    expect(status(shared)).toBe("");
    expect(readLevelBases(sh(shared, "rev-parse", "--absolute-git-dir"))).toEqual({});
  });

  test("a base waits until the level's target holds what landed", async () => {
    const { shared, frozen } = landedFromCheckout();
    // Recorded against a landing origin does not have yet: the sweep must not let main's older copy replace the edit.
    sh(shared, "reset", "-q", "--soft", "HEAD");
    const unknown = sh(shared, "commit-tree", sh(shared, "write-tree"), "-p", "HEAD", "-m", "not on origin");
    await levelAfterLand(shared, change(frozen, ["a.ts"]), unknown);
    expect(read(shared, "a.ts")).toBe("1\n2\n3 session\n4\n5\n");
  });
});
