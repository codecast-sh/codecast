import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitOverPaths, indexOffTarget, levelCheckout, treeDiff } from "./level.js";
import { isAncestor, replayOnto } from "./replay.js";
import { ownReservationIs } from "../test-helpers/ownReservation.js";

beforeEach(() => ownReservationIs(null));

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: os.tmpdir() };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: ENV }).trim();
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf-8");

/** A bare origin, a shared checkout of it, and a second clone that pushes upstream work. */
function setup(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-level-test-"));
  dirs.push(root);
  const seed = path.join(root, "seed");
  fs.mkdirSync(seed);
  sh(seed, "init", "-q", "-b", "main");
  for (const [f, t] of Object.entries(files)) write(seed, f, t);
  sh(seed, "add", "-A");
  sh(seed, "commit", "-qm", "base");
  execFileSync("git", ["clone", "-q", "--bare", seed, path.join(root, "origin.git")], { env: ENV });
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), path.join(root, "shared")], { env: ENV });
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), path.join(root, "other")], { env: ENV });
  const shared = path.join(root, "shared");
  const other = path.join(root, "other");
  const upstream = (changes: Record<string, string | null>, msg = "upstream") => {
    for (const [f, t] of Object.entries(changes)) t === null ? fs.rmSync(path.join(other, f)) : write(other, f, t);
    sh(other, "add", "-A");
    sh(other, "commit", "-qm", msg);
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
  };
  return { shared, other, upstream };
}

const status = (dir: string) => execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf-8", env: ENV }).replace(/\n$/, "");

describe("levelCheckout", () => {
  test("two levels of the same checkout never undo the winner", async () => {
    const { shared, upstream } = setup({ "base": "old\n", "local": "original\n" });
    upstream({ base: "new\n", added: "present\n" });
    write(shared, "local", "mine\n");
    const target = sh(shared, "rev-parse", "origin/main");
    const results = await Promise.all([levelCheckout(shared, target), levelCheckout(shared, target)]);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(target);
    expect(sh(shared, "diff", "--cached", "--name-only")).toBe("");
    expect(read(shared, "base")).toBe("new\n");
    expect(read(shared, "added")).toBe("present\n");
    expect(read(shared, "local")).toBe("mine\n");
    expect(results.every(r => r.ok)).toBe(true);
    expect(results.filter(r => r.from !== r.to)).toHaveLength(1);
  });

  test("a target built on a HEAD the checkout has since left is refused, and the commit made since stays", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n", "b.ts": "b\n" });
    const built = sh(shared, "rev-parse", "HEAD");
    upstream({ "b.ts": "b2\n" });
    write(shared, "a.ts", "committed since\n");
    sh(shared, "commit", "-qam", "made since");
    const since = sh(shared, "rev-parse", "HEAD");
    const r = await levelCheckout(shared, "origin/main", { rewritten: true, from: built });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("HEAD moved");
    expect(sh(shared, "rev-parse", "HEAD")).toBe(since);
    expect(read(shared, "a.ts")).toBe("committed since\n");
    expect(read(shared, "b.ts")).toBe("b\n");
    expect((await levelCheckout(shared, "origin/main", { rewritten: true, from: since })).ok).toBe(true);
  });

  test("moves a dirty checkout onto upstream and keeps every local edit", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n" });
    upstream({ "b.ts": "b2\n", "new.ts": "new\n" });
    write(shared, "c.ts", "c-midturn\n");
    write(shared, "scratch.ts", "untracked\n");
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(r.written.sort()).toEqual(["b.ts", "new.ts"]);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(shared, "rev-parse", "origin/main"));
    expect(read(shared, "b.ts")).toBe("b2\n");
    expect(read(shared, "c.ts")).toBe("c-midturn\n");
    expect(status(shared).split("\n").sort()).toEqual([" M c.ts", "?? scratch.ts"]);
  });

  test("an edit that already landed upstream is absorbed, not reported dirty", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    upstream({ "a.ts": "a-landed\n", "added.ts": "x\n" });
    write(shared, "a.ts", "a-landed\n");
    write(shared, "added.ts", "x\n");
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(r.absorbed.sort()).toEqual(["a.ts", "added.ts"]);
    expect(status(shared)).toBe("");
  });

  test("a local edit and an upstream change to different lines merge three-way", async () => {
    const { shared, upstream } = setup({ "m.ts": "one\ntwo\nthree\nfour\nfive\n" });
    upstream({ "m.ts": "ONE\ntwo\nthree\nfour\nfive\n" });
    write(shared, "m.ts", "one\ntwo\nthree\nfour\nFIVE\n");
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(r.merged).toEqual(["m.ts"]);
    expect(read(shared, "m.ts")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(sh(shared, "diff")).toContain("+FIVE");
    expect(sh(shared, "diff")).not.toContain("-one");
  });

  test("a real conflict writes nothing and leaves HEAD where it was", async () => {
    const { shared, upstream } = setup({ "x.ts": "x\n", "y.ts": "y\n" });
    const before = sh(shared, "rev-parse", "HEAD");
    upstream({ "x.ts": "upstream\n", "y.ts": "y2\n" });
    write(shared, "x.ts", "local\n");
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(false);
    expect(r.conflicts).toEqual(["x.ts"]);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(before);
    expect(read(shared, "x.ts")).toBe("local\n");
    expect(read(shared, "y.ts")).toBe("y\n");
  });

  // A writer told to carry upstream's change into their file did, but their own edit sat on the next line, so the
  // three-way merge still conflicted and the checkout stayed stuck (Dec 13).
  const carriesBase = "one\ntwo\nthree\nfour\nfive\n";
  const levelCarried = async (upstreamText: string, local: string) => {
    const { shared, upstream } = setup({ "m.ts": carriesBase });
    const before = sh(shared, "rev-parse", "HEAD");
    upstream({ "m.ts": upstreamText });
    write(shared, "m.ts", local);
    return { r: await levelCheckout(shared, "origin/main"), shared, before };
  };
  test.each([
    ["an added line, the line after it edited", "one\ntwo\nNEW\nthree\nfour\nfive\n", "one\ntwo\nNEW\nthree(c)\nfour\nfive\n"],
    ["an added line, the line before it edited", "one\ntwo\nNEW\nthree\nfour\nfive\n", "one\ntwo(b)\nNEW\nthree\nfour\nfive\n"],
    ["two added lines, one added between them", "one\ntwo\nNEW\nNEWER\nthree\nfour\nfive\n", "one\ntwo\nNEW\nmine\nNEWER\nthree\nfour\nfive\n"],
    ["a replaced line, the line after it deleted", "one\nTWO\nthree\nfour\nfive\n", "one\nTWO\nfour\nfive\n"],
  ])("a file that already carries upstream's change beside an adjacent edit is kept as it is: %s", async (_, up, local) => {
    const { r, shared } = await levelCarried(up, local);
    expect(r.ok).toBe(true);
    expect(r.kept).toEqual(["m.ts"]);
    expect(read(shared, "m.ts")).toBe(local);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(shared, "rev-parse", "origin/main"));
  });
  // Beside a hunk where upstream removed lines, an added line could be an edited copy of one it removed: held, even
  // when the file carries upstream's change, since the shape of the lines cannot tell the two apart.
  test.each([
    ["a replaced line, the line after it edited", "one\nTWO\nthree\nfour\nfive\n", "one\nTWO\nTHREE\nfour\nfive\n"],
    ["a replaced line, the line before it edited", "one\nTWO\nthree\nfour\nfive\n", "ONE\nTWO\nthree\nfour\nfive\n"],
    ["two replaced lines, one added between them", "one\nTWO\nTHREE\nfour\nfive\n", "one\nTWO\nmine\nTHREE\nfour\nfive\n"],
    ["a deleted line, the next one edited", "one\nthree\nfour\nfive\n", "one\nTHREE\nfour\nfive\n"],
    ["a replaced line kept", "one\nTWO\nthree\nfour\nfive\n", "one\ntwo\nTHREE\nfour\nfive\n"],
    ["a deleted line kept", "one\nthree\nfour\nfive\n", "one\ntwo\nTHREE\nfour\nfive\n"],
    ["a deleted line kept inside the edit", "one\nthree\nfour\nfive\n", "ONE\ntwo\nthree\nfour\nfive\n"],
    ["a deleted line edited where it was", "one\nthree\nfour\nfive\n", "one\nTWO\nthree\nfour\nfive\n"],
    ["a deleted line edited in place", "one\nthree\nfour\nfive\n", "one\ntwo(b)\nthree\nfour\nfive\n"],
    ["a deleted line edited in place, the line after it edited", "one\nthree\nfour\nfive\n", "one\ntwo(b)\nTHREE\nfour\nfive\n"],
    ["a deleted line edited in place, the line before it edited", "one\nthree\nfour\nfive\n", "ONE\ntwo(b)\nthree\nfour\nfive\n"],
    ["a deleted line edited in place, the line after it deleted", "one\nthree\nfour\nfive\n", "one\ntwo(b)\nfour\nfive\n"],
    ["a deleted line edited in place, the line before it deleted", "one\nthree\nfour\nfive\n", "two(b)\nthree\nfour\nfive\n"],
    ["two deleted lines, one edited in place and the next deleted", "one\nfour\nfive\n", "one\ntwo(b)\nfive\n"],
    ["a replaced line, an edited copy of the old one after it", "one\nTWO\nthree\nfour\nfive\n", "one\nTWO\ntwo(b)\nthree\nfour\nfive\n"],
    ["a replaced line, an edited copy of the old one before it", "one\nTWO\nthree\nfour\nfive\n", "one\ntwo(b)\nTWO\nthree\nfour\nfive\n"],
    ["a replaced line, an edited copy of the old one in place of the next", "one\nTWO\nthree\nfour\nfive\n", "one\nTWO\ntwo(b)\nfour\nfive\n"],
    ["an added line missing", "one\ntwo\nNEW\nthree\nfour\nfive\n", "one\ntwo\nTHREE\nfour\nfive\n"],
  ])("a file beside a hunk where upstream removed lines, or lacking upstream's change, holds, writing nothing: %s", async (_, up, local) => {
    const { r, shared, before } = await levelCarried(up, local);
    expect(r.ok).toBe(false);
    expect(r.conflicts).toEqual(["m.ts"]);
    expect(read(shared, "m.ts")).toBe(local);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(before);
  });

  // acme-app sat 354 commits behind for 3 days partly on files holding an older upstream version (Nov 26).
  test("a copy of a version upstream passed through is replaced by target's, not held as a conflict", async () => {
    const { shared, upstream } = setup({ "j.json": "[1]\n" });
    upstream({ "j.json": "[1,\n2]\n" }, "first");
    upstream({ "j.json": "[0,\n1,\n2,\n3]\n" }, "second");
    write(shared, "j.json", "[1,\n2]\n");
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(r.written).toEqual(["j.json"]);
    expect(read(shared, "j.json")).toBe("[0,\n1,\n2,\n3]\n");
    expect(status(shared)).toBe("");
  });

  test("an older shipped copy of a file upstream added since HEAD is replaced, not held; so is one upstream then deleted; a copy upstream never had holds", async () => {
    const { shared, upstream } = setup({ "dropped.ts": "v0\n" });
    upstream({ "new.ts": "v1\n", "dropped.ts": "v1\n", "own.ts": "v1\n" }, "first");
    upstream({ "new.ts": "v2\n", "dropped.ts": null, "own.ts": "v2\n" }, "second");
    for (const f of ["new.ts", "dropped.ts"]) write(shared, f, "v1\n");
    write(shared, "own.ts", "mine\n");
    expect((await levelCheckout(shared, "origin/main")).conflicts).toEqual(["own.ts"]);
    fs.rmSync(path.join(shared, "own.ts"));
    expect((await levelCheckout(shared, "origin/main")).ok).toBe(true);
    expect(read(shared, "new.ts")).toBe("v2\n");
    expect(status(shared)).toBe("");
  });

  test("a conflicting file takes target's version only while it still holds what was saved", async () => {
    const { shared, upstream } = setup({ "a.ts": "one\n" });
    upstream({ "a.ts": "theirs\n" });
    write(shared, "a.ts", "mine\n");
    const saved = new Map([["a.ts", sh(shared, "hash-object", "a.ts")]]);
    write(shared, "a.ts", "mine, edited since\n");
    expect((await levelCheckout(shared, "origin/main", { saved })).conflicts).toEqual(["a.ts"]);
    expect(read(shared, "a.ts")).toBe("mine, edited since\n");
    write(shared, "a.ts", "mine\n");
    expect((await levelCheckout(shared, "origin/main", { saved })).ok).toBe(true);
    expect(read(shared, "a.ts")).toBe("theirs\n");
  });

  // Acme's main turned two repro scripts from 755 to 644 (Nov 6). The blob was unchanged, so the level absorbed it
  // and every levelled line checkout read the files as changed.
  test("a mode-only change upstream moves the file's mode, and a local mode change stands", async () => {
    const { shared, other, upstream } = setup({ "run.sh": "echo hi\n", "own.sh": "echo own\n" });
    const exec = (dir: string, f: string) => (fs.statSync(path.join(dir, f)).mode & 0o111) !== 0;
    const chmodUpstream = (f: string, mode: number) => { fs.chmodSync(path.join(other, f), mode); upstream({}, `chmod ${f}`); };
    chmodUpstream("run.sh", 0o755);
    let r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(exec(shared, "run.sh")).toBe(true);
    expect(status(shared)).toBe("");
    chmodUpstream("run.sh", 0o644);
    r = await levelCheckout(shared, "origin/main");
    expect(exec(shared, "run.sh")).toBe(false);
    expect(status(shared)).toBe("");
    // A person made own.sh executable here, and upstream did the same: nothing to do, and still clean.
    fs.chmodSync(path.join(shared, "own.sh"), 0o755);
    chmodUpstream("own.sh", 0o755);
    r = await levelCheckout(shared, "origin/main");
    expect(exec(shared, "own.sh")).toBe(true);
    expect(status(shared)).toBe("");
  });

  test("deletions upstream remove the file and its emptied directory", async () => {
    const { shared, upstream } = setup({ "keep.ts": "k\n", "gone/only.ts": "g\n" });
    upstream({ "gone/only.ts": null });
    const r = await levelCheckout(shared, "origin/main");
    expect(r.deleted).toEqual(["gone/only.ts"]);
    expect(fs.existsSync(path.join(shared, "gone"))).toBe(false);
    expect(status(shared)).toBe("");
  });

  test("refuses to drop local commits unless the caller replayed them", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    write(shared, "mine.ts", "m\n");
    sh(shared, "add", "mine.ts");
    sh(shared, "commit", "-qm", "local");
    upstream({ "u.ts": "u\n" });
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("lacks");
  });
});

describe("replayOnto + level: the commit-in-place flow", () => {
  test("local commits replay onto upstream in memory, push, and level the dirty checkout", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n" });
    upstream({ "b.ts": "b2\n" });
    write(shared, "a.ts", "a-mine\n");
    sh(shared, "commit", "-qam", "local work");
    write(shared, "c.ts", "c-midturn\n");
    const r = await replayOnto(shared, "origin/main", "HEAD", "origin/main");
    if (!r.ok) throw new Error(r.reason);
    expect(r.unchanged).toBe(false);
    sh(shared, "push", "-q", "origin", `${r.tip}:main`);
    const lv = await levelCheckout(shared, r.tip, { rewritten: true });
    expect(lv.ok).toBe(true);
    expect(sh(shared, "log", "--format=%s")).toBe("local work\nupstream\nbase");
    expect(sh(shared, "log", "-1", "--format=%an")).toBe("t");
    expect(read(shared, "a.ts")).toBe("a-mine\n");
    expect(read(shared, "b.ts")).toBe("b2\n");
    expect(status(shared)).toBe(" M c.ts");
  });

  test("commits already on the new base keep their shas", async () => {
    const { shared } = setup({ "a.ts": "a\n" });
    write(shared, "a.ts", "a2\n");
    sh(shared, "commit", "-qam", "mine");
    const head = sh(shared, "rev-parse", "HEAD");
    const r = await replayOnto(shared, "origin/main", "HEAD", "origin/main");
    expect(r.ok && r.tip).toBe(head);
    expect(r.ok && r.unchanged).toBe(true);
  });

  test("a conflicting commit stops the replay and names the file", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    upstream({ "a.ts": "theirs\n" });
    write(shared, "a.ts", "ours\n");
    sh(shared, "commit", "-qam", "mine");
    const r = await replayOnto(shared, "HEAD~1", "HEAD", "origin/main");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.conflicts).toEqual(["a.ts"]);
  });
});

describe("levelOne (the daemon's sweep)", () => {
  const enable = (dir: string, on: boolean) => write(dir, ".codecast/workspace.toml", `[ship]\nlevel = ${on}\n`);

  test("levels an opted-in checkout behind its upstream and leaves local edits alone", async () => {
    const { levelOne } = await import("./levelSweep.js");
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    enable(shared, true);
    sh(shared, "remote", "set-head", "origin", "main");
    upstream({ "b.ts": "b\n" });
    write(shared, "a.ts", "mine\n");
    const o = await levelOne(shared);
    expect("result" in o && o.result.ok).toBe(true);
    expect(read(shared, "b.ts")).toBe("b\n");
    expect(read(shared, "a.ts")).toBe("mine\n");
  });

  test("stands back when not opted in, when the checkout holds its own commits, or while a ship runs", async () => {
    const { levelOne } = await import("./levelSweep.js");
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    sh(shared, "remote", "set-head", "origin", "main");
    upstream({ "b.ts": "b\n" });
    expect(await levelOne(shared)).toEqual({ root: shared, skipped: "level not enabled" });

    enable(shared, true);
    const lock = path.join(sh(shared, "rev-parse", "--absolute-git-dir"), "codecast", "ship.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, String(process.pid));
    expect(await levelOne(shared)).toEqual({ root: shared, skipped: "a ship is running" });
    fs.rmSync(lock);

    write(shared, "mine.ts", "m\n");
    sh(shared, "add", "mine.ts");
    sh(shared, "commit", "-qm", "local");
    expect(await levelOne(shared)).toEqual({ root: shared, skipped: "holds commits upstream lacks" });
  });
});

describe("a checkout diverged only by commits upstream already holds", () => {
  test("the sweep levels it, and a replay drops the duplicate instead of pushing it again", async () => {
    const { levelOne } = await import("./levelSweep.js");
    const { shared, other } = setup({ "a.ts": "a\n" });
    write(shared, ".codecast/workspace.toml", "[ship]\nlevel = true\n");
    sh(shared, "remote", "set-head", "origin", "main");
    write(shared, "post.md", "blog\n");
    sh(shared, "add", "post.md");
    sh(shared, "commit", "-qm", "docs: blog post");
    // The same change lands upstream from elsewhere, with another sha.
    write(other, "post.md", "blog\n");
    sh(other, "add", "post.md");
    sh(other, "commit", "-qm", "docs: blog post (pushed from a worktree)");
    write(other, "later.ts", "l\n");
    sh(other, "add", "later.ts");
    sh(other, "commit", "-qm", "later work");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");

    const r = await replayOnto(shared, "origin/main", "HEAD", "origin/main");
    expect(r.ok && r.dropped.length).toBe(1);
    expect(r.ok && r.tip).toBe(sh(shared, "rev-parse", "origin/main"));

    const o = await levelOne(shared);
    expect("result" in o && o.result.ok).toBe(true);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(shared, "rev-parse", "origin/main"));
    expect(read(shared, "later.ts")).toBe("l\n");
  });
});

describe("a level moves the branch last", () => {
  test("cut off midway, it leaves HEAD where it was, and run again it finishes, keeping every edit", async () => {
    const { shared, upstream } = setup({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n", "x.txt": "x\n" });
    upstream({ "a.txt": "A\n", "b.txt": "B\n", "c.txt": "C\n", "d.txt": null });
    const from = sh(shared, "rev-parse", "HEAD");
    const to = sh(shared, "rev-parse", "origin/main");
    // The person's own work: an edit in a file the landing does not touch, and a file staged on its own.
    write(shared, "x.txt", "my edit\n");
    write(shared, "y.txt", "staged\n");
    sh(shared, "add", "y.txt");
    let writes = 0;
    await expect(levelCheckout(shared, "origin/main", { onWrite: () => { if (++writes === 2) throw new Error("killed"); } })).rejects.toThrow("killed");
    // Never a staged revert: the branch did not move, whatever was written.
    expect(sh(shared, "rev-parse", "HEAD")).toBe(from);
    expect(sh(shared, "rev-parse", "main")).toBe(from);
    const again = await levelCheckout(shared, "origin/main");
    expect(again.ok).toBe(true);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(to);
    expect([read(shared, "a.txt"), read(shared, "b.txt"), read(shared, "c.txt")]).toEqual(["A\n", "B\n", "C\n"]);
    expect(fs.existsSync(path.join(shared, "d.txt"))).toBe(false);
    expect(read(shared, "x.txt")).toBe("my edit\n");
    expect(execFileSync("git", ["-C", shared, "status", "--porcelain"], { encoding: "utf-8", env: ENV })).toBe(" M x.txt\nA  y.txt\n");
  });

  test("a commit made while it writes wins the swap, and everything it wrote is put back as it was", async () => {
    const { shared, upstream } = setup({ "a.txt": "a\n", "b.txt": "b\n" });
    upstream({ "a.txt": "A\n", "b.txt": "B\n" });
    write(shared, "w.txt", "staged\n");
    sh(shared, "add", "w.txt");
    let committed = "";
    const r = await levelCheckout(shared, "origin/main", { onWrite: () => {
      if (committed) return;
      write(shared, "z.txt", "z\n");
      sh(shared, "add", "z.txt");
      execFileSync("git", ["-C", shared, "commit", "-qm", "mine", "--", "z.txt"], { env: ENV });
      committed = sh(shared, "rev-parse", "HEAD");
    } });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(`HEAD moved to ${committed.slice(0, 9)} while levelling (a commit was made here), so nothing of`);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(committed);
    expect([read(shared, "a.txt"), read(shared, "b.txt")]).toEqual(["a\n", "b\n"]);
    expect(execFileSync("git", ["-C", shared, "status", "--porcelain"], { encoding: "utf-8", env: ENV })).toBe("A  w.txt\n");
  });

  test("a commit made while it writes keeps every file it touched, on disk and in the index; only the rest is put back", async () => {
    const { shared, upstream } = setup({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    upstream({ "a.txt": "A\n", "b.txt": "B\n", "c.txt": "C\n" });
    write(shared, "w.txt", "staged\n");
    sh(shared, "add", "w.txt");
    let committed = "";
    const r = await levelCheckout(shared, "origin/main", { onWrite: (rel) => {
      if (rel !== "c.txt") return;
      // Once every file is written: the person edits a.txt on top of what the level wrote there, and commits it with
      // c.txt exactly as the level wrote it.
      write(shared, "a.txt", "A\nmine\n");
      execFileSync("git", ["-C", shared, "commit", "-qm", "mine", "--", "a.txt", "c.txt"], { env: ENV });
      committed = sh(shared, "rev-parse", "HEAD");
    } });
    expect(r.ok).toBe(false);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(committed);
    // The commit's files stand as committed; b.txt, which it left alone, is put back.
    expect([read(shared, "a.txt"), read(shared, "b.txt"), read(shared, "c.txt")]).toEqual(["A\nmine\n", "b\n", "C\n"]);
    // Nothing staged or unstaged against the person's commit but their own staged file: no revert of it anywhere.
    expect(execFileSync("git", ["-C", shared, "status", "--porcelain"], { encoding: "utf-8", env: ENV })).toBe("A  w.txt\n");
  });
  test("an edit merged in during the write survives a lost swap: what is put back is the file as its write found it", async () => {
    const { shared, upstream } = setup({ "a.txt": "a\n", "b.txt": "one\ntwo\nthree\n" });
    upstream({ "a.txt": "A\n", "b.txt": "ONE\ntwo\nthree\n" });
    let committed = "";
    const r = await levelCheckout(shared, "origin/main", { onWrite: (rel) => {
      // After a.txt is written and before b.txt is, the person edits b.txt's last line, so the loop merges it.
      if (rel === "a.txt") { write(shared, "b.txt", "one\ntwo\nthree mine\n"); return; }
      // Then a commit of another file wins the swap.
      write(shared, "z.txt", "z\n");
      execFileSync("git", ["-C", shared, "add", "z.txt"], { env: ENV });
      execFileSync("git", ["-C", shared, "commit", "-qm", "mine", "--", "z.txt"], { env: ENV });
      committed = sh(shared, "rev-parse", "HEAD");
    } });
    expect(r.ok).toBe(false);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(committed);
    expect([read(shared, "a.txt"), read(shared, "b.txt")]).toEqual(["a\n", "one\ntwo\nthree mine\n"]);
  });
});

describe("a level cut off midway (the intern Mac's split, Dec 15)", () => {
  test("leaves the branch where it was, and the next level onto a newer upstream finishes every path it left", async () => {
    const { shared, upstream } = setup({ "a/m1.ts": "m1\n", "a/m2.ts": "m2\n", "z/m3.ts": "m3\n", "z/m4.ts": "m4\n" });
    // One upstream commit that adds files and changes others, as 3679e4b915 did.
    upstream({ "a/m1.ts": "m1 new\n", "a/new1.md": "n1\n", "a/new2.md": "n2\n", "z/m3.ts": "m3 new\n", "z/m4.ts": "m4 new\n" });
    const from = sh(shared, "rev-parse", "HEAD");
    let writes = 0;
    // The daemon restarts after the third file is written.
    await expect(levelCheckout(shared, "origin/main", { onWrite: () => { if (++writes === 3) throw new Error("daemon restarted"); } })).rejects.toThrow("daemon restarted");
    expect(sh(shared, "rev-parse", "HEAD")).toBe(from);
    // Later upstream work touches none of those paths, and the sweep levels onto it.
    upstream({ "a/m2.ts": "m2 later\n" });
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(shared, "rev-parse", "origin/main"));
    // HEAD, the index and the files agree: no staged deletes of the added files, no stale copies past the cut.
    expect(sh(shared, "diff", "--cached", "--name-status", "HEAD")).toBe("");
    expect(status(shared)).toBe("");
    expect([read(shared, "a/new2.md"), read(shared, "z/m3.ts"), read(shared, "z/m4.ts")]).toEqual(["n2\n", "m3 new\n", "m4 new\n"]);
  });
});

describe("indexOffTarget (the check before the branch moves)", () => {
  test("is empty when the index holds target's entry for every path, and names each path it does not", async () => {
    const { shared, upstream } = setup({ "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "g\n" });
    upstream({ "a.txt": "A\n", "new.txt": "n\n", "gone.txt": null });
    const from = sh(shared, "rev-parse", "HEAD");
    const to = sh(shared, "rev-parse", "origin/main");
    const entries = await treeDiff(shared, from, to);
    // Before a level the index is the old tree's: every moved path is off.
    expect((await indexOffTarget(shared, entries)).sort()).toEqual(["a.txt", "gone.txt", "new.txt"]);
    expect((await levelCheckout(shared, "origin/main")).ok).toBe(true);
    expect(await indexOffTarget(shared, entries)).toEqual([]);
    // An entry dropped from the index, or staged with other content, is named.
    sh(shared, "rm", "-q", "--cached", "new.txt");
    write(shared, "a.txt", "mine\n");
    sh(shared, "add", "a.txt");
    expect((await indexOffTarget(shared, entries)).sort()).toEqual(["a.txt", "new.txt"]);
  });
});

describe("a checkout whose commits shipped upstream under other shas (cause of the 2026-12-05 leftover deploys)", () => {
  test("a squash-merged pair of local commits levels, keeping the edits made since", async () => {
    const { shared, other } = setup({ "a.ts": "a\n", "b.ts": "b\n" });
    write(shared, "a.ts", "a2\n");
    sh(shared, "commit", "-qam", "one");
    write(shared, "b.ts", "b2\n");
    sh(shared, "commit", "-qam", "two");
    // The same two commits land upstream as one squash, then newer work moves a.ts on.
    write(other, "a.ts", "a2\n");
    write(other, "b.ts", "b2\n");
    sh(other, "commit", "-qam", "squash of one and two (#467)");
    write(other, "a.ts", "a3\n");
    sh(other, "commit", "-qam", "later");
    sh(other, "push", "-q", "origin", "main");
    sh(shared, "fetch", "-q");
    write(shared, "b.ts", "b2\nmidturn\n");

    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(true);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(shared, "rev-parse", "origin/main"));
    expect(read(shared, "a.ts")).toBe("a3\n");
    expect(status(shared)).toBe(" M b.ts");
  });

  test("a commit whose content upstream never held still refuses, naming its file", async () => {
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    write(shared, "a.ts", "only-here\n");
    sh(shared, "commit", "-qam", "local");
    upstream({ "a.ts": "a-upstream\n" });
    const r = await levelCheckout(shared, "origin/main");
    expect(r.ok).toBe(false);
    expect(r.conflicts).toEqual(["a.ts"]);
  });
});

describe("findLeftovers (cast land leftovers)", () => {
  test("names a file written before the freeze, passes one written after, and fails a checkout behind upstream", async () => {
    const { findLeftovers, leftoverFailure } = await import("./leftovers.js");
    const { shared, upstream } = setup({ "a.ts": "a\n" });
    write(shared, "old.ts", "left\n");
    const past = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.join(shared, "old.ts"), past, past);
    const freeze = Date.now() - 60e3;
    write(shared, "new.ts", "typing\n");

    let r = await findLeftovers(shared, freeze, { upstream: "origin/main" });
    expect(r.left.map((l) => l.path)).toEqual(["old.ts"]);
    expect(r.newer).toEqual(["new.ts"]);
    expect(leftoverFailure(r)).toContain("1 file(s)");

    fs.rmSync(path.join(shared, "old.ts"));
    expect(leftoverFailure(await findLeftovers(shared, freeze, { upstream: "origin/main" }))).toBeNull();

    upstream({ "u.ts": "u\n" });
    r = await findLeftovers(shared, freeze, { upstream: "origin/main" });
    expect(leftoverFailure(r)).toContain("1 behind");
  });
});

describe("findLeftovers against a recorded freeze", () => {
  test("a frozen file that never shipped is left over even after a level merges into it; shipped content plus new edits is new work", async () => {
    const { findLeftovers, recordFreeze } = await import("./leftovers.js");
    const { shared, upstream } = setup({ "kept.ts": "one\ntwo\nthree\nfour\nfive\n", "shipped.ts": "a\nb\nc\nd\ne\n" });
    write(shared, "kept.ts", "one\ntwo\nthree\nfour\nFIVE-local\n");
    write(shared, "shipped.ts", "A\nb\nc\nd\ne\n");
    await recordFreeze(shared);
    write(shared, "later.ts", "after the freeze\n");
    // The pass ships shipped.ts only; upstream also edits kept.ts elsewhere, so the level merges into it (fresh mtime).
    upstream({ "shipped.ts": "A\nb\nc\nd\ne\n", "kept.ts": "ONE\ntwo\nthree\nfour\nfive\n" });
    write(shared, "shipped.ts", "A\nb\nc\nd\nE-typed later\n");
    const lv = await levelCheckout(shared, "origin/main");
    expect(lv.ok).toBe(true);
    expect(lv.merged).toContain("kept.ts");

    const r = await findLeftovers(shared, null, { upstream: "origin/main" });
    expect(r.left.map((l) => l.path)).toEqual(["kept.ts"]);
    expect(r.newer.sort()).toEqual(["later.ts", "shipped.ts"]);
  });
});

describe("isAncestor", () => {
  test("a commit is its own ancestor, an older one is, a newer one is not, and git's own failure is never a no", async () => {
    const { shared, upstream } = setup({ "a.txt": "a\n" });
    const base = sh(shared, "rev-parse", "HEAD");
    upstream({ "a.txt": "A\n" });
    const tip = sh(shared, "rev-parse", "origin/main");
    expect(await isAncestor(shared, base, base)).toBe(true);
    expect(await isAncestor(shared, base, tip)).toBe(true);
    expect(await isAncestor(shared, tip, base)).toBe(false);
    // ct-102217: a commit the checkout lacks read as "not an ancestor", and the run called its worktree reset.
    const missing = "e04b9a619ca51c70a9f8edc6a769d3f0add70f3f";
    expect(await isAncestor(shared, missing, missing)).toBe(true);
    const err = await isAncestor(shared, missing, tip).then(() => null, (e: Error) => e.message);
    expect(err).toContain("git could not tell whether e04b9a619c");
    expect(err).toMatch(/not a valid (commit|object) name|bad object/i);
  });
});

describe("gitOverPaths", () => {
  test("a jump's worth of paths, past what one command line holds, answers in batches instead of failing E2BIG", async () => {
    const { shared } = setup({ "a.txt": "a\n", "dir/b.txt": "b\n", "c d.txt": "c\n" });
    const absent = Array.from({ length: 20_000 }, (_, i) => `:(literal)deep/${"x".repeat(180)}/missing-${i}.ts`);
    const real = ["a.txt", "dir/b.txt", "c d.txt"].map((p) => `:(literal)${p}`);
    const paths = [...absent.slice(0, 7_000), real[0], ...absent.slice(7_000, 14_000), real[1], ...absent.slice(14_000), real[2]];
    // Over 4 MB of pathspec: one git call holding them all is refused by the kernel (ARG_MAX is 1 MB on macOS, 2 MB on Linux).
    expect(() => execFileSync("git", ["-C", shared, "ls-files", "-s", "-z", "--", ...paths], { env: ENV })).toThrow(/E2BIG/);
    const out = await gitOverPaths(shared, ["ls-files", "-s", "-z"], paths);
    expect(out.split("\0").filter(Boolean).map((l) => l.slice(l.indexOf("\t") + 1))).toEqual(["a.txt", "dir/b.txt", "c d.txt"]);
  });
});
