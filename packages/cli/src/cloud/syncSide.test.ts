import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LEFT_BEHIND_BY_DEFAULT } from "../remote/leaveBehind.js";
import { describeSkipped, remoteSideCommand, runSide, type LandResult, type SnapshotResult } from "./syncSide.js";

// Every case spawns a dozen git processes; a loaded machine needs the room.
setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const write = (root: string, rel: string, body: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };

function repo(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sync-side-"));
  dirs.push(d);
  git(d, "init", "-q", "-b", "main");
  git(d, "config", "user.email", "t@t");
  git(d, "config", "user.name", "t");
  write(d, ".gitignore", "node_modules/\n.env\nlocal.cfg\ndist/\n*.log\n");
  write(d, "a.txt", "one\n");
  write(d, "dist/keep.js", "v1\n");
  git(d, "add", "-A");
  git(d, "add", "-f", "dist/keep.js");
  git(d, "commit", "-qm", "base");
  return d;
}

/** A second checkout of the same history, the way a host worktree is one. */
function clone(src: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sync-side-b-"));
  dirs.push(d);
  fs.rmSync(d, { recursive: true });
  execFileSync("git", ["clone", "-q", src, d]);
  git(d, "config", "user.email", "t@t");
  git(d, "config", "user.name", "t");
  return d;
}

const files = (cwd: string, tree: string) => git(cwd, "ls-tree", "-r", "--name-only", tree).split("\n").filter(Boolean).sort();
const snap = (cwd: string, extra: object = {}) => runSide<SnapshotResult>({ op: "snapshot", cwd, ...extra });

describe("what travels", () => {
  test("an instruction file under .codecast/ travels here, since the home mirror never carries that folder", async () => {
    const d = repo();
    write(d, ".codecast/judges/review/CLAUDE.md", "judge\n");
    write(d, "docs/CLAUDE.md", "left to the mirror\n");
    const s = await snap(d, { agentPaths: true });
    expect(files(d, s.tree)).toContain(".codecast/judges/review/CLAUDE.md");
    expect(files(d, s.tree)).not.toContain("docs/CLAUDE.md");
    expect(s.agentPaths).toContain("docs/CLAUDE.md");
  });

  test("a Python virtualenv under any name is rebuilt, not carried", async () => {
    const d = repo();
    write(d, "server/env/pyvenv.cfg", "home = /usr/bin\n");
    write(d, "server/env/lib/site.py", "x\n");
    write(d, "server/app.py", "y\n");
    const s = await snap(d);
    expect(s.skipped).toContainEqual({ path: "server/env/", reason: "rebuilt" });
    expect(files(d, s.tree)).toContain("server/app.py");
    expect(files(d, s.tree)).not.toContain("server/env/lib/site.py");
  });

  test("listOnly reports what stays and what would travel without writing a tree; skippedLimit lifts the 200 cap", async () => {
    const d = repo();
    for (let i = 0; i < 230; i++) write(d, `media/clip${i}.mp4`, "v");
    write(d, "local.cfg", "V=1\n");
    write(d, ".claude/settings.local.json", "{}");
    const capped = await snap(d, { listOnly: true });
    expect(capped.tree).toBe("");
    expect(capped.skipped).toHaveLength(200);
    expect(capped.skippedCount).toBe(231); // the clips and the fixture's dist/
    const all = await snap(d, { listOnly: true, skippedLimit: 1_000_000, agentPaths: true });
    expect(all.skipped).toHaveLength(231);
    expect(all.untrackedCount).toBe(1);
    expect(all.agentPaths).toEqual([".claude"]);
  });

  test("a bare repository stays whatever an always pattern says; a file git tracks inside one travels", async () => {
    const d = repo();
    write(d, "vendor/lib.js", "1\n");
    for (const n of ["app.git", "fixture.git"]) git(d, "init", "-q", "--bare", `vendor/${n}`);
    git(d, "add", "-f", "vendor/fixture.git/HEAD");
    for (const always of [["vendor"], ["vendor/app.git"], ["vendor/app.git/HEAD", "vendor/lib.js"], ["*"]]) {
      const r = await snap(d, { scope: { always } });
      expect(files(d, r.tree).filter((f) => f.startsWith("vendor/"))).toEqual(["vendor/fixture.git/HEAD", "vendor/lib.js"]);
      expect(r.skipped).toContainEqual({ path: "vendor/app.git/", reason: "repo" });
    }
  });

  test("gitignored files travel; dependency folders, oversized files, process files and nested repos stay", async () => {
    const d = repo();
    write(d, "local.cfg", "V=1\n");
    write(d, "node_modules/x/i.js", "m\n");
    write(d, "dist/junk.js", "j\n");
    write(d, "run.log", "log\n");
    write(d, "big.bin", Buffer.alloc(500 * 1024));
    write(d, "app.sock", "");
    write(d, "renders/film.mp4", "not really a film");
    write(d, "bin/tool", Buffer.concat([Buffer.from("cffaedfe", "hex"), Buffer.alloc(300 * 1024)]));
    write(d, "web/dist-ssr/x.js", "built\n");
    fs.mkdirSync(path.join(d, "inner"));
    git(path.join(d, "inner"), "init", "-q");
    git(d, "init", "-q", "--bare", "store.git");
    const r = await snap(d, { scope: { maxFileBytes: 400 * 1024 } });
    expect(files(d, r.tree)).toEqual([".gitignore", "a.txt", "dist/keep.js", "local.cfg", "run.log"]);
    expect(Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]))).toEqual({ "node_modules/": "rebuilt", "dist/": "rebuilt", "web/dist-ssr/": "rebuilt", "big.bin": "large", "app.sock": "live", "renders/film.mp4": "media", "bin/tool": "binary", "inner/": "repo", "store.git/": "repo" });
  });

  test("untracked agent config is the home mirror's and stays put, unnamed; tracked agent files still travel", async () => {
    const d = repo();
    write(d, ".gitignore", "node_modules/\n.env\ndist/\n*.log\n.claude/\nCLAUDE.local.md\n");
    write(d, ".claude/settings.json", "{\"laptop\": \"/Users/me\"}");
    write(d, "CLAUDE.local.md", "my notes\n");
    write(d, ".codex/commands/x.md", "tracked command\n");
    git(d, "add", "-f", ".codex/commands/x.md");
    git(d, "commit", "-qm", "codex command");
    write(d, ".codex/commands/x.md", "edited command\n");
    const r = await snap(d);
    const list = files(d, r.tree);
    expect(list).not.toContain(".claude/settings.json");
    expect(list).not.toContain("CLAUDE.local.md");
    expect(git(d, "show", `${r.tree}:.codex/commands/x.md`)).toBe("edited command");
    expect(r.skipped.map((x) => x.path)).not.toContain(".claude/");
  });

  test("a tracked file inside a skipped folder travels as it is now", async () => {
    const d = repo();
    write(d, "dist/keep.js", "v2\n");
    const r = await snap(d);
    expect(git(d, "show", `${r.tree}:dist/keep.js`)).toBe("v2");
  });

  test("a tracked file over the limit still travels", async () => {
    const d = repo();
    write(d, "a.txt", "x".repeat(5000));
    const r = await snap(d, { scope: { maxFileBytes: 1000 } });
    expect(files(d, r.tree)).toContain("a.txt");
    expect(r.skipped.filter((x) => x.reason === "large")).toEqual([]);
  });

  test("always lifts a default rule and never adds one", async () => {
    const d = repo();
    write(d, "node_modules/patched/index.js", "p\n");
    write(d, "node_modules/other/index.js", "o\n");
    write(d, "data/local.db", "db\n");
    write(d, "notes.md", "n\n");
    const r = await snap(d, { scope: { always: ["node_modules/patched"], never: ["data", "*.md"] } });
    const list = files(d, r.tree);
    expect(list).toContain("node_modules/patched/index.js");
    expect(list).not.toContain("node_modules/other/index.js");
    expect(list).not.toContain("data/local.db");
    expect(list).not.toContain("notes.md");
  });

  test("over the total limit the largest untracked files stay, and are named", async () => {
    const d = repo();
    write(d, "s1", Buffer.alloc(300));
    write(d, "s2", Buffer.alloc(400));
    write(d, "huge", Buffer.alloc(900));
    const r = await snap(d, { scope: { maxTotalBytes: 1000 } });
    expect(files(d, r.tree)).toEqual(expect.arrayContaining(["s1", "s2"]));
    expect(r.skipped.filter((x) => x.reason === "total")).toEqual([{ path: "huge", reason: "total", bytes: 900 }]);
  });

  test("codecast's own per-machine folders never travel", async () => {
    const d = repo();
    write(d, ".codecast/worktrees/x/f", "1");
    write(d, ".codecast/workspace.toml", "[x]\n");
    const r = await snap(d);
    expect(files(d, r.tree)).toContain(".codecast/workspace.toml");
    expect(files(d, r.tree)).not.toContain(".codecast/worktrees/x/f");
  });

  test("the real index is untouched and the snapshot is a commit on HEAD carrying the branch", async () => {
    const d = repo();
    write(d, "a.txt", "two\n");
    git(d, "add", "a.txt");
    write(d, "a.txt", "three\n");
    const before = git(d, "status", "--porcelain");
    const r = await snap(d, { commit: true, ref: "refs/codecast/sync/test" });
    expect(git(d, "status", "--porcelain")).toBe(before);
    expect(git(d, "rev-parse", `${r.sha}^`)).toBe(r.head);
    expect(git(d, "rev-parse", "refs/codecast/sync/test")).toBe(r.sha!);
    expect(git(d, "show", "-s", "--format=%B", r.sha!)).toContain("codecast-branch: main");
    expect(git(d, "show", `${r.tree}:a.txt`)).toBe("three");
  });

  test("the same tree gives the same commit, taken twice", async () => {
    const d = repo();
    write(d, "b.txt", "b\n");
    const a = await snap(d, { commit: true });
    const b = await snap(d, { commit: true });
    expect(a.sha).toBe(b.sha!);
  });
});

describe("landing", () => {
  async function pair() {
    const a = repo();
    const b = clone(a);
    return { a, b, base: (await snap(b)).tree };
  }

  test("adds, edits and deletes land, gitignored files included, and nothing is staged", async () => {
    const { a, b, base } = await pair();
    write(a, "a.txt", "edited\n");
    write(a, "new.txt", "n\n");
    write(a, "local.cfg", "K=1\n");
    fs.rmSync(path.join(a, "dist/keep.js"));
    const s = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s.sha!);
    const r = await runSide<LandResult>({ op: "land", cwd: b, sha: s.sha!, expectTree: base });
    expect(r.landed).toBe(true);
    expect(fs.readFileSync(path.join(b, "a.txt"), "utf8")).toBe("edited\n");
    expect(fs.readFileSync(path.join(b, "local.cfg"), "utf8")).toBe("K=1\n");
    expect(fs.existsSync(path.join(b, "dist/keep.js"))).toBe(false);
    expect(git(b, "diff", "--cached", "--name-only")).toBe("");
    expect((await snap(b)).tree).toBe(s.tree);

    // And a gitignored file deleted on the source is deleted here.
    fs.rmSync(path.join(a, "local.cfg"));
    const s2 = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s2.sha!);
    await runSide<LandResult>({ op: "land", cwd: b, sha: s2.sha!, expectTree: s.tree });
    expect(fs.existsSync(path.join(b, "local.cfg"))).toBe(false);
  });

  test("only changed files are written: the rest keep their bytes and times", async () => {
    const { a, b, base } = await pair();
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(b, "a.txt"), old, old);
    write(a, "b.txt", "new\n");
    const s = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s.sha!);
    const r = await runSide<LandResult>({ op: "land", cwd: b, sha: s.sha!, expectTree: base });
    expect(r).toMatchObject({ landed: true, changed: ["b.txt"] });
    expect(fs.statSync(path.join(b, "a.txt")).mtimeMs).toBe(old.getTime());
  });

  test("an executable bit, a symlink, and a file taking a folder's place all land", async () => {
    const { a, b, base } = await pair();
    write(a, "run.sh", "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(a, "run.sh"), 0o755);
    fs.symlinkSync("a.txt", path.join(a, "link"));
    fs.rmSync(path.join(a, "dist"), { recursive: true });
    write(a, "dist", "now a file\n");
    git(a, "add", "-f", "dist");
    const s = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s.sha!);
    expect((await runSide<LandResult>({ op: "land", cwd: b, sha: s.sha!, expectTree: base })).landed).toBe(true);
    expect(fs.statSync(path.join(b, "run.sh")).mode & 0o111).toBeGreaterThan(0);
    expect(fs.readlinkSync(path.join(b, "link"))).toBe("a.txt");
    expect(fs.readFileSync(path.join(b, "dist"), "utf8")).toBe("now a file\n");
    expect((await snap(b)).tree).toBe(s.tree);
  });

  test("refuses, changing nothing, when this side moved since it was read", async () => {
    const { a, b, base } = await pair();
    write(a, "a.txt", "from a\n");
    const s = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s.sha!);
    write(b, "a.txt", "typed here a moment ago\n");
    const r = await runSide<LandResult>({ op: "land", cwd: b, sha: s.sha!, expectTree: base });
    expect(r).toMatchObject({ landed: false, reason: "moved" });
    expect(fs.readFileSync(path.join(b, "a.txt"), "utf8")).toBe("typed here a moment ago\n");
  });

  test("files that stay behind are left alone by a landing", async () => {
    const { a, b, base } = await pair();
    write(b, "node_modules/x/i.js", "host build\n");
    write(a, "a.txt", "e\n");
    const s = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s.sha!);
    const r = await runSide<LandResult>({ op: "land", cwd: b, sha: s.sha!, expectTree: base });
    expect(r.landed).toBe(true);
    expect(fs.readFileSync(path.join(b, "node_modules/x/i.js"), "utf8")).toBe("host build\n");
  });

  test("moving HEAD keeps a commit made only here under a backup ref", async () => {
    const { a, b, base } = await pair();
    write(b, "mine.txt", "m\n");
    git(b, "add", "mine.txt");
    git(b, "commit", "-qm", "local only");
    const mine = git(b, "rev-parse", "HEAD");
    const now = (await snap(b)).tree;
    const s = await snap(a, { commit: true });
    git(b, "fetch", "-q", a, s.sha!);
    const r = await runSide<LandResult>({ op: "land", cwd: b, sha: s.sha!, expectTree: now, moveHead: s.head, backupPrefix: "refs/codecast/backup/sync" });
    expect(r.landed).toBe(true);
    expect(git(b, "rev-parse", "HEAD")).toBe(s.head);
    if (!r.landed) throw new Error("unreachable");
    expect(git(b, "rev-parse", r.backupRef!)).toBe(mine);
    void base;
  });
});

describe("the host command", () => {
  test("runs the same program through bun and answers in JSON", () => {
    const d = repo();
    write(d, "local.cfg", "X=1\n");
    const cmd = remoteSideCommand({ op: "snapshot", cwd: d });
    const r = JSON.parse(execFileSync("bash", ["-c", cmd], { encoding: "utf8" })) as SnapshotResult;
    expect(git(d, "ls-tree", "-r", "--name-only", r.tree)).toContain("local.cfg");
  });

  test("names what it skipped in words", () => {
    expect(describeSkipped({ path: "big.mov", reason: "large", bytes: 300 * 1048576 })).toBe("big.mov (300 MB): over the per-file limit");
    expect(describeSkipped({ path: "node_modules/", reason: "rebuilt" })).toBe("node_modules/: rebuilt on each machine");
  });
});

describe("credential files stay on their own machine", () => {
  const [CONVEX, SECOND] = LEFT_BEHIND_BY_DEFAULT as [string, string];

  test("they are named and left, in a nested copy too, whatever an always pattern says; the ordinary .env travels", async () => {
    const d = repo();
    for (const f of [CONVEX, SECOND, `copy/${CONVEX}`]) write(d, f, "ADMINKEY\n");
    write(d, ".env", "ORDINARY\n");
    const s = await snap(d, { commit: true, scope: { always: ["**/.env*", CONVEX] } });
    expect(files(d, s.tree)).toContain(".env");
    expect(files(d, s.tree).filter((f) => f.includes("/.env"))).toEqual([]);
    expect(s.skipped.filter((x) => x.reason === "credential").map((x) => x.path).sort()).toEqual([CONVEX, SECOND, `copy/${CONVEX}`].sort());
  });

  test("a list cut short still names them", async () => {
    const d = repo();
    for (let i = 0; i < 5; i++) write(d, `media/clip${i}.mp4`, "v");
    write(d, CONVEX, "ADMINKEY\n");
    expect((await snap(d, { skippedLimit: 1 })).skipped).toEqual([{ path: CONVEX, reason: "credential" }]);
  });

  test("one written while the folder is read does not slip in", async () => {
    const d = repo();
    write(d, "a.txt", "changed\n");
    const mkdtemp = fs.mkdtempSync;
    // The snapshot makes its temp index after the walk and before the add.
    const spy = spyOn(require("node:fs"), "mkdtempSync").mockImplementation(((p: string) => { write(d, CONVEX, "ADMINKEY\n"); return mkdtemp(p); }) as never);
    let s: SnapshotResult;
    try { s = await snap(d); } finally { spy.mockRestore(); }
    expect(fs.existsSync(path.join(d, CONVEX))).toBe(true);
    expect(files(d, s.tree)).not.toContain(CONVEX);
  });

  test("one git tracks, or one reached through a link, stops the read", async () => {
    const d = repo();
    write(d, CONVEX, "ADMINKEY\n");
    git(d, "add", "-f", CONVEX);
    await expect(snap(d)).rejects.toThrow(`git tracks ${CONVEX}`);
    const linked = repo();
    write(linked, "keys/real", "ADMINKEY\n");
    fs.mkdirSync(path.dirname(path.join(linked, CONVEX)), { recursive: true });
    fs.symlinkSync(path.join(linked, "keys/real"), path.join(linked, CONVEX));
    await expect(snap(linked)).rejects.toThrow("is a link");
  });

  test("one reached through a linked parent folder stops the read, at the root or in a copy; a link that leads to none does not", async () => {
    for (const at of ["", "copy/"]) {
      const d = repo();
      write(d, "real/.env.local", "ADMINKEY\n");
      fs.mkdirSync(path.dirname(path.dirname(path.join(d, at, CONVEX))), { recursive: true });
      fs.symlinkSync(path.join(d, "real"), path.dirname(path.join(d, at, CONVEX)));
      await expect(snap(d)).rejects.toThrow(`${at}${CONVEX} is reached through the link`);
      fs.renameSync(path.join(d, "real/.env.local"), path.join(d, "real/other"));
      expect(files(d, (await snap(d)).tree)).toContain("real/other");
    }
  });

  test("the folder itself reached through a link is known by where it really is", async () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), "sync-side-top-"));
    dirs.push(top);
    const real = path.join(top, path.dirname(CONVEX));
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.renameSync(repo(), real);
    write(real, ".env.local", "ADMINKEY\n");
    const alias = path.join(top, "alias");
    fs.symlinkSync(real, alias);
    for (const cwd of [real, alias]) expect(files(real, (await snap(cwd)).tree)).not.toContain(".env.local");
  });

  test("the host is told this machine's own names", () => {
    const d = repo();
    write(d, SECOND, "ADMINKEY\n");
    const r = JSON.parse(execFileSync("bash", ["-c", remoteSideCommand({ op: "snapshot", cwd: d })], { encoding: "utf8" })) as SnapshotResult;
    expect(git(d, "ls-tree", "-r", "--name-only", r.tree)).not.toContain(SECOND);
  });
});

describe("files named like a credential stay", () => {
  const start = (cwd: string, scope?: object, sentApart: string[] = []) => snap(cwd, { commit: true, ...(scope ? { scope } : {}), sentApart });
  const left = (s: SnapshotResult) => s.skipped.filter((x) => x.reason === "credential").map((x) => x.path).sort();

  test("in every folder, ignored or not, and names them; the rest of the folder travels", async () => {
    const d = repo();
    for (const f of [".env", ".envrc", "app/.env.local", "app/.env-prod", "app/.env_staging", "certs/Server.PEM", "ops/id_ed25519", "app/.npmrc", ".aws/config"]) write(d, f, "V\n");
    for (const f of ["app/config.json", "debug.log", "app/keyboard.ts"]) write(d, f, "V\n");
    const s = await start(d);
    expect(files(d, s.tree)).toEqual([".gitignore", "a.txt", "app/config.json", "app/keyboard.ts", "debug.log", "dist/keep.js"]);
    expect(left(s)).toEqual([".aws/", ".env", ".envrc", "app/.env-prod", "app/.env.local", "app/.env_staging", "app/.npmrc", "certs/Server.PEM", "ops/id_ed25519"]);
  });

  test("the project's copy list sends what it names, a folder of it whole", async () => {
    const d = repo();
    for (const f of ["app/.env.local", "app/.env", "certs/a.pem", ".aws/config", ".aws/credentials"]) write(d, f, "V\n");
    const s = await start(d, { copyList: ["app/.env.local", "certs", ".aws/config"] });
    expect(files(d, s.tree)).toEqual([".aws/config", ".gitignore", "a.txt", "app/.env.local", "certs/a.pem", "dist/keep.js"]);
    expect(left(s)).toEqual([".aws/credentials", "app/.env"]);
  });

  test("each one is in the list however short it is cut", async () => {
    const d = repo();
    for (let i = 0; i < 5; i++) write(d, `keys/k${i}.pem`, "V\n");
    expect(left(await snap(d, { skippedLimit: 2 }))).toHaveLength(5);
  });

  test("the ones under a path are listed: not one git tracks, nor one named by its own path", async () => {
    const d = repo();
    for (const f of ["app/.env", "app/deep/x.key", "app/.env.example", "app/a.ts"]) write(d, f, "V\n");
    git(d, "add", "-f", "app/.env.example");
    const under = (paths: string[], cwd = d) => runSide<string[]>({ op: "credentials", cwd, paths });
    expect((await under(["app", "a.txt"])).sort()).toEqual(["app/.env", "app/deep/x.key"]);
    expect(await under(["app/.env"])).toEqual([]);
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "sync-side-plain-"));
    dirs.push(plain);
    write(plain, "b/.env", "V\n");
    expect(await under(["."], plain)).toEqual(["b/.env"]);
  });

  test("one git tracks travels as it is now, inside a folder named like a store too", async () => {
    const d = repo();
    write(d, "app/.env.production", "v1\n");
    write(d, ".aws/readme.md", "v1\n");
    git(d, "add", "-f", "app/.env.production", ".aws/readme.md");
    git(d, "commit", "-qm", "tracked");
    write(d, "app/.env.production", "v2\n");
    write(d, ".aws/readme.md", "v2\n");
    write(d, ".aws/config", "V\n");
    const s = await start(d);
    expect(git(d, "show", `${s.tree}:app/.env.production`)).toBe("v2");
    expect(git(d, "show", `${s.tree}:.aws/readme.md`)).toBe("v2");
    expect(files(d, s.tree)).not.toContain(".aws/config");
  });

  test("an always pattern sends one it names, not one in a folder it names", async () => {
    const d = repo();
    for (const f of ["app/.env.test", "data/.env", "data/rows.csv"]) write(d, f, "V\n");
    const s = await start(d, { always: ["app/.env.test", "data", "data/**"] });
    expect(files(d, s.tree)).toEqual([".gitignore", "a.txt", "app/.env.test", "data/rows.csv", "dist/keep.js"]);
    expect(left(s)).toEqual(["data/.env"]);
  });

  test("in a folder named like one, the file a pattern or the caller names goes and the rest is named and stays", async () => {
    const d = repo();
    for (const f of [".aws/config", ".aws/credentials", ".aws/sso/a.json", "app/.env.d/dev", "app/.env.d/prod", ".ssh/config"]) write(d, f, "V\n");
    const s = await start(d, { always: [".aws/config", "**/.env.d/dev"] });
    expect(files(d, s.tree)).toEqual([".aws/config", ".gitignore", "a.txt", "app/.env.d/dev", "dist/keep.js"]);
    expect(left(s)).toEqual([".aws/credentials", ".aws/sso/", ".ssh/", "app/.env.d/prod"]);
    const apart = await start(d, undefined, [".aws/config"]);
    expect(files(d, apart.tree)).toEqual([".gitignore", "a.txt", "dist/keep.js"]);
    expect(left(apart)).toEqual([".aws/credentials", ".aws/sso/", ".ssh/", "app/.env.d/"]);
    expect(left(await start(d, { always: ["**/config", "*/config"] }))).toEqual([".aws/", ".ssh/", "app/.env.d/"]);
  });

  test("one the caller sends itself is out of the snapshot and not reported as left", async () => {
    const d = repo();
    for (const f of [".env", "secrets/app.pem", "other/app.pem"]) write(d, f, "V\n");
    const s = await start(d, undefined, ["./.env", "secrets/"]);
    expect(files(d, s.tree)).toEqual([".gitignore", "a.txt", "dist/keep.js"]);
    expect(left(s)).toEqual(["other/app.pem"]);
  });

  test("one written while the folder is read does not slip in", async () => {
    const d = repo();
    const mkdtemp = fs.mkdtempSync;
    const spy = spyOn(require("node:fs"), "mkdtempSync").mockImplementation(((p: string) => { write(d, "app/.env.local", "V\n"); return mkdtemp(p); }) as never);
    let s: SnapshotResult;
    try { s = await start(d); } finally { spy.mockRestore(); }
    expect(fs.existsSync(path.join(d, "app/.env.local"))).toBe(true);
    expect(files(d, s.tree)).not.toContain("app/.env.local");
  });
});
