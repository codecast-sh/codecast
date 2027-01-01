// A landing works in one of a few fixed checkouts of its repository on this machine, used again from one landing to the
// next (landPlace.ts, ct-120121). @infra's conditions, each on invented repositories:
//   a. only a copy with the fixed name that the tool itself made and recorded is used again
//   b. one with uncommitted or untracked files, or a commit origin lacks, stays exactly where it is, and the next number
//      is taken
//   c. a landing killed at any point leaves what the next one recognises, and handles by a or b
//   d. the copies there already (merge-scratch-*, deploy-*, a person's) are never touched
// and: two repositories never share one; a copy in use is never waited on; dependencies are installed again only when
// what an install reads changed.
// The repositories are left where they are when a test ends.
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { landPlace, placeRecords, takePlaceLock, UNNAMED_LOCK_STALE_MS } from "./landPlace";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const T = { timeout: 120_000 };
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
const write = (root: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

/** An invented repository: a bare origin, and a checkout of it whose main is on origin. */
function repository(label = "repo") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `land-place-${label}-`)));
  const origin = path.join(dir, "origin.git");
  const root = path.join(dir, "checkout");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, root);
  git(root, "checkout", "-q", "-b", "main");
  write(root, ".gitignore", ".codecast/*\n!.codecast/workspace.toml\n!.codecast/generated.toml\nnode_modules/\n.env*\n");
  write(root, "a.txt", "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "start");
  git(root, "push", "-q", "origin", "main");
  /** main moves on by one commit on origin, and the checkout fetches it. */
  const land = (files: Record<string, string>) => {
    const other = path.join(dir, "other");
    if (!fs.existsSync(other)) git(dir, "clone", "-q", origin, other);
    git(other, "pull", "-q", "origin", "main");
    for (const [rel, text] of Object.entries(files)) write(other, rel, text);
    git(other, "add", "-A");
    git(other, "commit", "-qm", `touch ${Object.keys(files).join(", ")}`);
    git(other, "push", "-q", "origin", "HEAD:main");
    git(root, "fetch", "-q", "origin");
    return git(other, "rev-parse", "HEAD");
  };
  const records = () => placeRecords(root);
  const head = (name: string) => fs.readFileSync(path.join(records(), `${name}.head`), "utf-8").trim();
  const place = (name: string) => path.join(root, ".codecast", "worktrees", name);
  return { dir, root, land, records, head, place, main: () => git(root, "rev-parse", "origin/main") };
}

/** A landing's place opened and released, with what it logged. */
async function landing(root: string, at: string, opts: Parameters<typeof landPlace>[0] = {}) {
  const lines: string[] = [];
  const tree = await landPlace({ park: "origin/main", worksIn: () => false, ...opts, log: (l) => lines.push(l) })(root, at);
  return { tree, lines, done: async () => { await tree.release(); return lines; } };
}

const names = async (root: string) => (await import("../workspace/contract.js")).listStates(root).map((s) => s.name).sort();

describe("a landing uses one place again", () => {
  test("the first landing makes land-place-1; the next uses the same copy, moved to its commit", async () => {
    const r = repository();
    const first = await landing(r.root, r.main());
    expect(first.tree.path).toBe(r.place("land-place-1"));
    await first.done();
    expect(r.head("land-place-1")).toBe(r.main());
    const next = r.land({ "b.txt": "b\n" });
    const second = await landing(r.root, next);
    expect(second.tree.path).toBe(r.place("land-place-1"));
    expect(git(second.tree.path, "rev-parse", "HEAD")).toBe(next);
    await second.done();
    expect(await names(r.root)).toEqual(["land-place-1"]);
    // Off any branch: its branch stays where it was made.
    expect(git(r.place("land-place-1"), "rev-parse", "codecast/land-place-1")).not.toBe(next);
  }, T);

  test("what the landing's own generators and install wrote is put back at the end, and the place is used again", async () => {
    const r = repository();
    const at = r.land({ ".codecast/generated.toml": `[[generated]]\npaths = ["gen/*.txt"]\nrun = "true"\n`, "gen/out.txt": "one\n", "bun.lock": "{}\n", ".codecast/workspace.toml": `[setup]\ninstall = ["true"]\n` });
    const one = await landing(r.root, at);
    await one.tree.setup();
    write(one.tree.path, "gen/out.txt", "written by the generator\n");
    write(one.tree.path, "bun.lock", "{ }\n");
    expect((await one.done()).some((l) => l.startsWith("put back what the landing's steps wrote in land-place-1 (bun.lock, gen/out.txt)"))).toBe(true);
    const two = await landing(r.root, at);
    expect(two.tree.path).toBe(r.place("land-place-1"));
    expect(fs.readFileSync(path.join(two.tree.path, "gen/out.txt"), "utf-8")).toBe("one\n");
    await two.done();
  }, T);

  for (const [what, edit] of [
    ["an edit", (tree: string) => write(tree, "a.txt", "somebody's edit\n")],
    ["a staged edit", (tree: string) => { write(tree, "a.txt", "somebody's edit\n"); git(tree, "add", "a.txt"); }],
    ["an edit beside a generated file", (tree: string) => { write(tree, "a.txt", "somebody's edit\n"); write(tree, "gen/out.txt", "two\n"); }],
  ] as const) {
    test(`${what} made while the landing ran, in a file no step of it writes, is kept whole and the next landing takes another place`, async () => {
      const r = repository();
      const at = r.land({ ".codecast/generated.toml": `[[generated]]\npaths = ["gen/*.txt"]\nrun = "true"\n`, "gen/out.txt": "one\n" });
      const one = await landing(r.root, at);
      edit(one.tree.path);
      const before = git(one.tree.path, "status", "--porcelain");
      expect(await one.done()).toContain("left the land place land-place-1 as it is: it holds files that are not committed");
      expect(git(one.tree.path, "status", "--porcelain")).toBe(before);
      expect(fs.readFileSync(path.join(one.tree.path, "a.txt"), "utf-8")).toBe("somebody's edit\n");
      const two = await landing(r.root, at);
      expect(two.tree.path).toBe(r.place("land-place-2"));
      await two.done();
    }, T);
  }

  test("a landing that ends on a commit origin lacks (its rebase) leaves the place on origin's main, and it is used again", async () => {
    const r = repository();
    const one = await landing(r.root, r.main());
    write(one.tree.path, "c.txt", "the change, rebased\n");
    git(one.tree.path, "add", "-A");
    git(one.tree.path, "commit", "-qm", "rebased change");
    await one.done();
    expect(git(r.place("land-place-1"), "rev-parse", "HEAD")).toBe(r.main());
    expect(r.head("land-place-1")).toBe(r.main());
    const two = await landing(r.root, r.main());
    expect(two.tree.path).toBe(r.place("land-place-1"));
    await two.done();
  }, T);

  test("dependencies are installed again only when a file an install reads changed", async () => {
    const r = repository();
    write(r.root, ".codecast/workspace.toml", `[setup]\ncopy = [".env.deploy"]\ninstall = ["echo installed >> .codecast/installs"]\n`);
    write(r.root, "package.json", `{"name":"x","version":"1.0.0"}\n`);
    git(r.root, "add", "-A");
    git(r.root, "commit", "-qm", "manifest");
    git(r.root, "push", "-q", "origin", "main");
    write(r.root, ".env.deploy", "KEY=old\n");
    const installs = () => fs.readFileSync(path.join(r.place("land-place-1"), ".codecast", "installs"), "utf-8").trim().split("\n").length;
    const env = () => fs.readFileSync(path.join(r.place("land-place-1"), ".env.deploy"), "utf-8");

    const one = await landing(r.root, r.main());
    await one.tree.setup();
    await one.done();
    expect([installs(), env()]).toEqual([1, "KEY=old\n"]);

    // A file no install reads: no install, but the env files are copied again (a rotated key reaches the landing).
    write(r.root, ".env.deploy", "KEY=rotated\n");
    const notes = r.land({ "notes.md": "notes\n" });
    const two = await landing(r.root, notes);
    await two.tree.setup();
    await two.done();
    expect([installs(), env()]).toEqual([1, "KEY=rotated\n"]);

    // package.json changed: installed again.
    const bumped = r.land({ "package.json": `{"name":"x","version":"1.0.1"}\n` });
    const three = await landing(r.root, bumped);
    await three.tree.setup();
    const said = await three.done();
    expect(installs()).toBe(2);
    expect(said.some((l) => l.startsWith("installed dependencies in land-place-1: what an install reads changed"))).toBe(true);
  }, T);
});

describe("the place's setup", () => {
  /** A repository whose install writes a line to .codecast/installs, and fails while .codecast/broken is there. */
  function withSetup(copy: string[]) {
    const r = repository();
    const manifest = (c: string[]) => `[setup]\ncopy = ${JSON.stringify(c)}\ninstall = ["test ! -e .codecast/broken && echo installed >> .codecast/installs"]\n`;
    write(r.root, ".codecast/workspace.toml", manifest(copy));
    write(r.root, "package.json", `{"name":"x","version":"1.0.0"}\n`);
    git(r.root, "add", "-A");
    git(r.root, "commit", "-qm", "manifest");
    git(r.root, "push", "-q", "origin", "main");
    const inPlace = (rel: string) => { try { return fs.readFileSync(path.join(r.place("land-place-1"), rel), "utf-8"); } catch { return null; } };
    const installs = () => (inPlace(".codecast/installs") ?? "").split("\n").filter(Boolean).length;
    /** One landing that sets the place up, and what setup threw. */
    const setUp = async (at: string) => {
      const one = await landing(r.root, at);
      const failed = await one.tree.setup().then(() => null, (e: Error) => e.message);
      await one.done();
      expect(one.tree.path).toBe(r.place("land-place-1"));
      return failed;
    };
    return { ...r, manifest, inPlace, installs, setUp };
  }

  test("a key whose source or manifest entry is gone is removed from the place; a folder holds only what its source holds", async () => {
    const r = withSetup([".env.a", ".env.b", ".envs"]);
    write(r.root, ".env.a", "A=1\n");
    write(r.root, ".env.b", "B=1\n");
    write(r.root, ".envs/old", "old\n");
    write(r.root, ".envs/new", "new\n");
    expect(await r.setUp(r.main())).toBeNull();
    expect([".env.a", ".env.b", ".envs/old", ".envs/new"].map(r.inPlace)).toEqual(["A=1\n", "B=1\n", "old\n", "new\n"]);
    // Not the tool's copy: it stays through every landing.
    write(r.place("land-place-1"), ".env.mine", "MINE=1\n");
    fs.renameSync(path.join(r.root, ".env.a"), path.join(r.dir, "withdrawn.a"));
    fs.renameSync(path.join(r.root, ".envs/old"), path.join(r.dir, "withdrawn.old"));
    expect(await r.setUp(r.main())).toBeNull();
    expect([".env.a", ".env.b", ".envs/old", ".envs/new"].map(r.inPlace)).toEqual([null, "B=1\n", null, "new\n"]);
    expect(await r.setUp(r.land({ ".codecast/workspace.toml": r.manifest([".envs"]) }))).toBeNull();
    expect([".env.b", ".envs/new", ".env.mine"].map(r.inPlace)).toEqual([null, "new\n", "MINE=1\n"]);
  }, T);

  test("a rotated key that cannot be put in stops the landing instead of leaving it on the old one", async () => {
    const r = withSetup([".env.a"]);
    write(r.root, ".env.a", "A=old\n");
    const one = await landing(r.root, r.main());
    await one.tree.setup();
    write(r.root, ".env.a", "A=rotated\n");
    const at = path.join(one.tree.path, ".env.a");
    fs.renameSync(at, path.join(r.dir, "before"));
    fs.mkdirSync(at);
    await expect(one.tree.setup(true)).rejects.toThrow("the env files of land-place-1 could not be brought up to date: .env.a is not as the landing put it there");
    fs.rmdirSync(at);
    await one.tree.setup(true);
    expect(r.inPlace(".env.a")).toBe("A=rotated\n");
    await one.done();
  }, T);

  test("a key withdrawn, or an entry taken off the list, after a first landing that never set the place up does not reach the next", async () => {
    const r = withSetup([".env.a", ".env.b"]);
    write(r.root, ".env.a", "A=1\n");
    write(r.root, ".env.b", "B=1\n");
    await (await landing(r.root, r.main())).done();
    expect([".env.a", ".env.b"].map(r.inPlace)).toEqual([null, null]);
    fs.renameSync(path.join(r.root, ".env.a"), path.join(r.dir, "withdrawn.a"));
    expect(await r.setUp(r.main())).toBeNull();
    expect([".env.a", ".env.b"].map(r.inPlace)).toEqual([null, "B=1\n"]);
  }, T);

  test("the landing's commit alone says which env files a new place gets, not the main checkout's older list", async () => {
    const r = withSetup([".env.a", ".env.b"]);
    write(r.root, ".env.a", "A=1\n");
    write(r.root, ".env.b", "B=1\n");
    // The main checkout stays on the list that names both.
    expect(await r.setUp(r.land({ ".codecast/workspace.toml": r.manifest([".env.b"]) }))).toBeNull();
    expect(fs.readFileSync(path.join(r.root, ".codecast/workspace.toml"), "utf-8")).toContain(".env.a");
    expect([".env.a", ".env.b"].map(r.inPlace)).toEqual([null, "B=1\n"]);
  }, T);

  for (const [what, spoil, why] of [
    ["a link in place of the tool's copy", (tree: string, outside: string) => { fs.renameSync(path.join(tree, ".env.a"), `${outside}.was`); fs.symlinkSync(outside, path.join(tree, ".env.a")); }, ".env.a is not as the landing put it there"],
    ["a folder of copies moved away and linked", (tree: string, outside: string) => { fs.renameSync(path.join(tree, ".envs"), `${outside}.dir`); fs.symlinkSync(`${outside}.dir`, path.join(tree, ".envs")); }, ".envs is no longer a folder of its own"],
    ["a copy replaced by a folder", (tree: string, outside: string) => { fs.renameSync(path.join(tree, ".env.a"), `${outside}.was`); write(tree, ".env.a/mine", "mine\n"); }, ".env.a is not as the landing put it there"],
    ["a copy somebody edited", (tree: string) => write(tree, ".envs/config", "mine, longer\n"), ".envs/config is not as the landing put it there"],
  ] as const) {
    test(`${what} keeps the place as it is, writes nothing outside it, and the next landing takes land-place-2`, async () => {
      const r = withSetup([".env.a", ".envs"]);
      write(r.root, ".env.a", "A=1\n");
      write(r.root, ".envs/config", "config\n");
      expect(await r.setUp(r.main())).toBeNull();
      const tree = r.place("land-place-1"), outside = path.join(r.dir, "outside");
      fs.writeFileSync(outside, "marker\n");
      spoil(tree, outside);
      const was = { a: fs.lstatSync(path.join(tree, ".env.a")).ino, config: r.inPlace(".envs/config") };
      write(r.root, ".env.a", "A=2\n");
      write(r.root, ".envs/config", "config 2\n");
      const two = await landing(r.root, r.main());
      await two.tree.setup();
      expect(two.tree.path).toBe(r.place("land-place-2"));
      expect(two.lines).toContain(`left the land place land-place-1 where it is: ${why}`);
      expect(fs.readFileSync(path.join(two.tree.path, ".env.a"), "utf-8")).toBe("A=2\n");
      await two.done();
      expect(fs.readFileSync(outside, "utf-8")).toBe("marker\n");
      expect({ a: fs.lstatSync(path.join(tree, ".env.a")).ino, config: r.inPlace(".envs/config") }).toEqual(was);
    }, T);
  }

  test("a file somebody put beside the copies stays, whatever happens to the folder's sources; one where a new copy goes keeps the place", async () => {
    const r = withSetup([".envs"]);
    write(r.root, ".envs/config", "config\n");
    write(r.root, ".envs/deep/key", "key\n");
    expect(await r.setUp(r.main())).toBeNull();
    const tree = r.place("land-place-1");
    write(tree, ".envs/mine", "mine\n");
    write(tree, ".envs/deep/mine", "mine too\n");
    write(r.root, ".envs/config", "rotated\n");
    expect(await r.setUp(r.main())).toBeNull();
    fs.renameSync(path.join(r.root, ".envs"), path.join(r.dir, "withdrawn"));
    expect(await r.setUp(r.main())).toBeNull();
    expect([".envs/config", ".envs/deep/key", ".envs/mine", ".envs/deep/mine"].map(r.inPlace)).toEqual([null, null, "mine\n", "mine too\n"]);
    write(r.root, ".envs/mine", "the checkout's\n");
    const two = await landing(r.root, r.main());
    expect(two.tree.path).toBe(r.place("land-place-2"));
    expect(two.lines).toContain("left the land place land-place-1 where it is: .envs/mine is there and is not the landing's copy");
    await two.done();
    expect(r.inPlace(".envs/mine")).toBe("mine\n");
  }, T);

  test("a landing killed while it put the env files in leaves them known as the tool's", async () => {
    const r = withSetup([".env.a", ".env.b"]);
    write(r.root, ".env.a", "A=1\n");
    write(r.root, ".env.b", "B=1\n");
    await (await landing(r.root, r.main())).done();
    // As it stands between the record and the second write: .env.a half written, .env.b not there yet.
    fs.writeFileSync(path.join(r.records(), "land-place-1.copied"), JSON.stringify({ ".env.a": "writing a file", ".env.b": "writing a file" }));
    write(r.place("land-place-1"), ".env.a", "A=");
    fs.renameSync(path.join(r.root, ".env.b"), path.join(r.dir, "withdrawn.b"));
    expect(await r.setUp(r.main())).toBeNull();
    expect([".env.a", ".env.b"].map(r.inPlace)).toEqual(["A=1\n", null]);
  }, T);

  test("a place whose first landing never set it up is installed by the first one that does, once", async () => {
    const r = withSetup([]);
    await (await landing(r.root, r.main())).done();
    expect(r.installs()).toBe(0);
    expect(await r.setUp(r.land({ "notes.md": "x\n" }))).toBeNull();
    expect(r.installs()).toBe(1);
    expect(await r.setUp(r.land({ "notes.md": "y\n" }))).toBeNull();
    expect(r.installs()).toBe(1);
  }, T);

  test("after an install that failed the next landing installs, on the same commit and on the one before it", async () => {
    const r = withSetup([]);
    const first = r.main();
    const broken = path.join(r.place("land-place-1"), ".codecast", "broken");
    await (await landing(r.root, first)).done();
    write(r.place("land-place-1"), ".codecast/broken", "");
    expect(await r.setUp(first)).toMatch(/^installing dependencies in land-place-1 failed/);
    fs.renameSync(broken, path.join(r.dir, "broken"));
    expect(await r.setUp(first)).toBeNull();
    expect(r.installs()).toBe(1);
    // A second install breaks part way: the first one's record no longer speaks for the place.
    write(r.place("land-place-1"), ".codecast/broken", "");
    expect(await r.setUp(r.land({ "package.json": `{"name":"x","version":"1.0.1"}\n` }))).toMatch(/failed/);
    fs.renameSync(broken, path.join(r.dir, "broken2"));
    expect(await r.setUp(first)).toBeNull();
    expect(r.installs()).toBe(2);
  }, T);

  test("a place that could not be made gives its branch name back, unless the branch moved meanwhile", async () => {
    const r = repository();
    const fails = (meanwhile: () => void = () => {}) => ({ acquire: (async () => { meanwhile(); throw new Error("no room on the disk"); }) as any });
    await expect(landing(r.root, r.main(), fails())).rejects.toThrow("no room on the disk");
    expect(git(r.root, "for-each-ref", "refs/heads/codecast/")).toBe("");
    const one = await landing(r.root, r.main());
    expect(one.tree.path).toBe(r.place("land-place-1"));
    await one.done();
    const other = r.land({ "b.txt": "b\n" });
    const hold = await landing(r.root, r.main());
    await expect(landing(r.root, r.main(), fails(() => git(r.root, "update-ref", "refs/heads/codecast/land-place-2", `${other}^`)))).rejects.toThrow("no room on the disk");
    expect(git(r.root, "rev-parse", "codecast/land-place-2")).toBe(git(r.root, "rev-parse", `${other}^`));
    await hold.done();
  }, T);
});

describe("a. only the tool's own place, recorded by it, is used again", () => {
  test("a workspace named land-place-1 that a person made is left alone, and land-place-2 is made", async () => {
    const r = repository();
    const { acquireWorkspace } = await import("../workspace/lifecycle.js");
    await acquireWorkspace(r.root, "land-place-1", { branch: "jb/land-place-1", startPoint: "HEAD", noPorts: true, skipHooks: true, skipSetup: true });
    const before = git(r.place("land-place-1"), "rev-parse", "HEAD");
    const one = await landing(r.root, r.land({ "b.txt": "b\n" }));
    expect(one.tree.path).toBe(r.place("land-place-2"));
    expect(one.lines).toContain("left the land place land-place-1 where it is: the tool did not make it");
    await one.done();
    expect(git(r.place("land-place-1"), "rev-parse", "HEAD")).toBe(before);
    expect(git(r.place("land-place-1"), "symbolic-ref", "HEAD")).toBe("refs/heads/jb/land-place-1");
  }, T);

  test("a place the tool made but has no record of is left alone", async () => {
    const r = repository();
    await (await landing(r.root, r.main())).done();
    fs.renameSync(path.join(r.records(), "land-place-1.head"), path.join(r.records(), "land-place-1.head.elsewhere"));
    const two = await landing(r.root, r.main());
    expect(two.tree.path).toBe(r.place("land-place-2"));
    expect(two.lines).toContain("left the land place land-place-1 where it is: the landing has no record of it");
    await two.done();
  }, T);

  test("a branch or a folder named like a free place keeps the name taken", async () => {
    const r = repository();
    git(r.root, "branch", "codecast/land-place-1");
    fs.mkdirSync(r.place("land-place-2"), { recursive: true });
    write(r.place("land-place-2"), "mine.txt", "a person's\n");
    const one = await landing(r.root, r.main());
    expect(one.tree.path).toBe(r.place("land-place-3"));
    await one.done();
    expect(fs.readFileSync(path.join(r.place("land-place-2"), "mine.txt"), "utf-8")).toBe("a person's\n");
  }, T);
});

describe("b. a place with anything of somebody's in it stays exactly where it is", () => {
  for (const [what, spoil, why] of [
    ["an uncommitted edit", (tree: string) => write(tree, "a.txt", "somebody's edit\n"), "it holds files that are not committed"],
    ["an untracked file", (tree: string) => write(tree, "new.txt", "somebody's file\n"), "it holds files that are not committed"],
    ["a commit of its own", (tree: string) => { write(tree, "d.txt", "d\n"); git(tree, "add", "-A"); git(tree, "commit", "-qm", "somebody's commit"); }, "not at"],
  ] as const) {
    test(`${what}: the next landing makes land-place-2 and names the one it left`, async () => {
      const r = repository();
      await (await landing(r.root, r.main())).done();
      const tree = r.place("land-place-1");
      spoil(tree);
      const before = { head: git(tree, "rev-parse", "HEAD"), status: git(tree, "status", "--porcelain", "--untracked-files=all"), files: fs.readdirSync(tree).sort() };
      const two = await landing(r.root, r.land({ "b.txt": "b\n" }));
      expect(two.tree.path).toBe(r.place("land-place-2"));
      expect(two.lines.some((l) => l.startsWith("left the land place land-place-1 where it is: ") && l.includes(why))).toBe(true);
      await two.done();
      expect({ head: git(tree, "rev-parse", "HEAD"), status: git(tree, "status", "--porcelain", "--untracked-files=all"), files: fs.readdirSync(tree).sort() }).toEqual(before);
    }, T);
  }

  test("a recorded commit origin lacks keeps the place where it is", async () => {
    const r = repository();
    await (await landing(r.root, r.main())).done();
    const tree = r.place("land-place-1");
    write(tree, "d.txt", "d\n");
    git(tree, "add", "-A");
    git(tree, "commit", "-qm", "only here");
    fs.writeFileSync(path.join(r.records(), "land-place-1.head"), `${git(tree, "rev-parse", "HEAD")}\n`);
    const two = await landing(r.root, r.main());
    expect(two.tree.path).toBe(r.place("land-place-2"));
    expect(two.lines.some((l) => /land-place-1 where it is: its commit \w+ is not on origin/.test(l))).toBe(true);
    await two.done();
  }, T);

  test("a place left alone is asked about last: the next landing uses a free place without looking at it, and only then it", async () => {
    const r = repository();
    const at = r.land({ "a.txt": "1" });
    const first = await landing(r.root, at);
    await first.done();
    fs.writeFileSync(path.join(r.place("land-place-1"), "left.txt"), "somebody's work");
    const two = await landing(r.root, at);
    expect(two.tree.path).toBe(r.place("land-place-2"));
    expect(two.lines.some((l) => l.includes("land-place-1 where it is"))).toBe(true);
    await two.done();
    const three = await landing(r.root, at);
    expect(three.tree.path).toBe(r.place("land-place-2"));
    expect(three.lines.some((l) => l.includes("land-place-1"))).toBe(false);
    // With land-place-2 taken and land-place-1 usable again, land-place-1 is used before a new one is made.
    fs.rmSync(path.join(r.place("land-place-1"), "left.txt"));
    const four = await landing(r.root, at);
    expect(four.tree.path).toBe(r.place("land-place-1"));
    await four.done();
    await three.done();
  }, T);

  test("a recorded commit only on a branch origin deleted keeps the place, though a bookmark here still names the branch", async () => {
    const r = repository();
    await (await landing(r.root, r.main())).done();
    const tree = r.place("land-place-1");
    write(tree, "d.txt", "d\n");
    git(tree, "add", "-A");
    git(tree, "commit", "-qm", "was on a branch");
    git(tree, "push", "-q", "origin", "HEAD:refs/heads/gone");
    git(r.root, "fetch", "-q", "origin");
    git(path.join(r.dir, "origin.git"), "update-ref", "-d", "refs/heads/gone");
    fs.writeFileSync(path.join(r.records(), "land-place-1.head"), `${git(tree, "rev-parse", "HEAD")}\n`);
    const two = await landing(r.root, r.main());
    expect(two.tree.path).toBe(r.place("land-place-2"));
    expect(two.lines.some((l) => /land-place-1 where it is: its commit \w+ is not on origin/.test(l))).toBe(true);
    await two.done();
  }, T);

  test("a landing that leaves an untracked file keeps that place as it is and unrecorded, so the next takes another", async () => {
    const r = repository();
    const one = await landing(r.root, r.main());
    write(one.tree.path, "left.txt", "a step's output\n");
    expect(await one.done()).toContain("left the land place land-place-1 as it is: it holds files that are not committed");
    const two = await landing(r.root, r.main());
    expect(two.tree.path).toBe(r.place("land-place-2"));
    await two.done();
    expect(fs.existsSync(path.join(r.place("land-place-1"), "left.txt"))).toBe(true);
  }, T);
});

/** A landing in a child process, killed with SIGKILL once it has done `then` in its place. */
function killedLanding(r: ReturnType<typeof repository>, at: string, then: string): void {
  const script = path.join(r.dir, `killed-${Date.now()}.ts`);
  fs.writeFileSync(script, `
import { spawnSync } from "node:child_process";
import { landPlace } from ${JSON.stringify(path.join(import.meta.dir, "landPlace.ts"))};
const tree = await landPlace({ park: "origin/main" })(${JSON.stringify(r.root)}, ${JSON.stringify(at)});
const git = (...a: string[]) => spawnSync("git", ["-c", "commit.gpgsign=false", ...a], { cwd: tree.path, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
${then}
process.kill(process.pid, "SIGKILL");
`);
  const child = spawnSync("bun", [script], { encoding: "utf-8", timeout: 60_000 });
  expect(child.signal).toBe("SIGKILL");
}

describe("c. a landing killed at any point leaves what the next one handles", () => {
  test("killed right after taking the place: its lock names a dead pid, and the next landing takes the place over", async () => {
    const r = repository();
    await (await landing(r.root, r.main())).done();
    killedLanding(r, r.main(), "");
    expect(fs.existsSync(path.join(r.records(), "land-place-1.lock", "pid"))).toBe(true);
    const next = await landing(r.root, r.land({ "b.txt": "b\n" }));
    expect(next.tree.path).toBe(r.place("land-place-1"));
    await next.done();
  }, T);

  test("killed after a commit of its rebase: the place is not at its record, so it stays and land-place-2 is made", async () => {
    const r = repository();
    killedLanding(r, r.main(), `require("node:fs").writeFileSync(tree.path + "/c.txt", "c\\n"); git("add", "-A"); git("commit", "-qm", "rebased");`);
    const next = await landing(r.root, r.main());
    expect(next.tree.path).toBe(r.place("land-place-2"));
    expect(next.lines.some((l) => /land-place-1 where it is: it is at \w+, not at \w+ where the landing left it/.test(l))).toBe(true);
    await next.done();
  }, T);

  test("killed half way through writing files: the place stays and land-place-2 is made", async () => {
    const r = repository();
    killedLanding(r, r.main(), `require("node:fs").writeFileSync(tree.path + "/a.txt", "half\\n");`);
    const next = await landing(r.root, r.main());
    expect(next.tree.path).toBe(r.place("land-place-2"));
    await next.done();
    expect(fs.readFileSync(path.join(r.place("land-place-1"), "a.txt"), "utf-8")).toBe("half\n");
  }, T);

  test("killed while git had a rebase open: the place stays", async () => {
    const r = repository();
    killedLanding(r, r.main(), `const admin = String(git("rev-parse", "--path-format=absolute", "--git-dir").stdout).trim(); require("node:fs").mkdirSync(admin + "/rebase-merge");`);
    const next = await landing(r.root, r.main());
    expect(next.tree.path).toBe(r.place("land-place-2"));
    expect(next.lines).toContain("left the land place land-place-1 where it is: git has work open there (rebase-merge)");
    await next.done();
  }, T);

  test("a lock with no pid (killed between making it and writing it) holds its place for a few minutes, then is taken over", async () => {
    const r = repository();
    await (await landing(r.root, r.main())).done();
    const lock = path.join(r.records(), "land-place-1.lock");
    fs.mkdirSync(lock);
    const young = await landing(r.root, r.main());
    expect(young.tree.path).toBe(r.place("land-place-2"));
    await young.done();
    const old = (Date.now() - UNNAMED_LOCK_STALE_MS - 60_000) / 1000;
    fs.utimesSync(lock, old, old);
    const later = await landing(r.root, r.main());
    expect(later.tree.path).toBe(r.place("land-place-1"));
    await later.done();
  }, T);

  test("a process of the killed landing still working in the place keeps it where it is", async () => {
    const r = repository();
    await (await landing(r.root, r.main())).done();
    const sleeper = spawn("sleep", ["30"], { cwd: r.place("land-place-1"), stdio: "ignore" });
    try {
      await new Promise((res) => setTimeout(res, 200));
      const next = await landing(r.root, r.main(), { worksIn: undefined });
      expect(next.tree.path).toBe(r.place("land-place-2"));
      expect(next.lines).toContain("left the land place land-place-1 where it is: a process works in it");
      await next.done();
    } finally { sleeper.kill("SIGKILL"); }
  }, T);

  test("a stopped landing (SIGTERM) releases its place, and the next uses it again", async () => {
    const r = repository();
    const script = path.join(r.dir, "stopped.ts");
    fs.writeFileSync(script, `
import { landPlace } from ${JSON.stringify(path.join(import.meta.dir, "landPlace.ts"))};
await landPlace({ park: "origin/main" })(${JSON.stringify(r.root)}, ${JSON.stringify(r.main())});
process.kill(process.pid, "SIGTERM");
await new Promise((res) => setTimeout(res, 20_000));
`);
    const child = spawnSync("bun", [script], { encoding: "utf-8", timeout: 60_000 });
    expect(child.status).toBe(143);
    expect(fs.existsSync(path.join(r.records(), "land-place-1.lock"))).toBe(false);
    const next = await landing(r.root, r.main());
    expect(next.tree.path).toBe(r.place("land-place-1"));
    await next.done();
  }, T);
});

describe("d. copies that are there already are never touched", () => {
  test("merge-scratch-*, deploy-* and a person's workspaces keep their commit, files and records through landings", async () => {
    const r = repository();
    const { acquireWorkspace } = await import("../workspace/lifecycle.js");
    const { readState } = await import("../workspace/contract.js");
    const dead = spawnSync("true").pid!;
    const base = { startPoint: "HEAD", noPorts: true, skipHooks: true, skipSetup: true };
    // What the old sweep removed: the station's own, old, with a dead maker.
    await acquireWorkspace(r.root, "merge-scratch-old", { ...base, branch: "codecast/merge-scratch-old", purpose: { kind: "merge-scratch", pid: dead, started_at: Date.now() - 24 * 3_600_000 } });
    await acquireWorkspace(r.root, "deploy-cli", { ...base, branch: "codecast/deploy-cli", purpose: { kind: "deploy-tree", pid: dead, started_at: Date.now() - 24 * 3_600_000 } });
    await acquireWorkspace(r.root, "someones-work", { ...base, branch: "jb/someones-work" });
    write(r.place("someones-work"), "draft.txt", "a draft\n");
    const seen = () => ["merge-scratch-old", "deploy-cli", "someones-work"].map((n) => ({ n, head: git(r.place(n), "rev-parse", "HEAD"), files: fs.readdirSync(r.place(n)).sort(), state: readState(r.root, n) }));
    const before = seen();
    const branches = git(r.root, "branch", "--list", "--format=%(refname:short)");
    for (const files of [{ "b.txt": "b\n" }, { "c.txt": "c\n" }] as Record<string, string>[]) await (await landing(r.root, r.land(files))).done();
    expect(seen()).toEqual(before);
    expect(git(r.root, "branch", "--list", "--format=%(refname:short)")).toBe(`${branches}\ncodecast/land-place-1`.split("\n").sort().join("\n"));
  }, T);
});

describe("one place per machine and repository, never waited on", () => {
  test("two repositories each get their own", async () => {
    const one = repository("one");
    const two = repository("two");
    const a = await landing(one.root, one.main());
    const b = await landing(two.root, two.main());
    expect(a.tree.path).toBe(one.place("land-place-1"));
    expect(b.tree.path).toBe(two.place("land-place-1"));
    expect(one.records()).not.toBe(two.records());
    await a.done();
    await b.done();
  }, T);

  test("a place in use by a live landing is passed at once for the next number", async () => {
    const r = repository();
    const held = await landing(r.root, r.main());
    const started = Date.now();
    const other = await landing(r.root, r.main());
    expect(other.tree.path).toBe(r.place("land-place-2"));
    expect(Date.now() - started).toBeLessThan(15_000);
    await other.done();
    await held.done();
  }, T);

  test("of two waiters on a lock left by a dead holder, exactly one takes it over", () => {
    const r = repository();
    const lock = path.join(r.dir, "x.lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "pid"), String(spawnSync("true").pid));
    const first = takePlaceLock(lock);
    const second = takePlaceLock(lock);
    expect("release" in first).toBe(true);
    expect(second).toEqual({ heldBy: `pid ${process.pid}` });
  });
});
