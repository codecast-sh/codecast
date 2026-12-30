import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearHostLeftovers, cloneInto, gitPullWorktree, gitPushWorktree, remoteRepoPath, syncedRef, verifyRemoteSync, type RemoteHost } from "./session-move.js";

// A move lands in the host's checkout of the repository, which other sessions
// share the way they share the laptop folder. These run the real git on both
// sides; a stand-in ssh runs each host command on this machine.
// Each move is a handful of real git and shell runs.
setDefaultTimeout(60_000);

let dir: string, laptop: string, hostRepo: string, host: RemoteHost;
let saved: NodeJS.ProcessEnv;

// The env goes by name: under bun a child spawned without one does not see
// the HOME and GIT_CONFIG_GLOBAL each test sets, and a CI runner has no git user.
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", stdio: "pipe", env: process.env }).trim();
const write = (repo: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const read = (repo: string, rel: string) => fs.readFileSync(path.join(repo, rel), "utf-8");
const commit = (repo: string, rel: string, text: string) => { write(repo, rel, text); git(repo, "add", rel); git(repo, "commit", "-qm", `edit ${rel}`); return git(repo, "rev-parse", "HEAD"); };
const lines = (...l: string[]) => l.join("\n") + "\n";

beforeEach(() => {
  saved = { ...process.env };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "move-landing-")));
  process.env.HOME = path.join(dir, "home");
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@local\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nfor a; do last=$a; done\nexec /bin/sh -c "$last"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  laptop = path.join(dir, "laptop");
  fs.mkdirSync(laptop);
  git(laptop, "init", "-q");
  // .git/info/exclude goes over rsync, which the stand-in ssh does not reach.
  fs.rmSync(path.join(laptop, ".git", "info", "exclude"), { force: true });
  write(laptop, "a.txt", lines("a1", "a2", "a3"));
  write(laptop, "b.txt", lines("b1", "b2", "b3"));
  git(laptop, "add", ".");
  git(laptop, "commit", "-qm", "base");
  hostRepo = path.join(dir, "host", "src", "app");
  fs.mkdirSync(path.dirname(hostRepo), { recursive: true });
  execFileSync("git", ["clone", "-q", laptop, hostRepo], { env: process.env });
  host = { address: "host.invalid", user: "u", keyPath: "/dev/null", remoteBaseDir: path.join(dir, "host", "work"), homeDir: path.join(dir, "host") };
});

afterEach(() => {
  process.env = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a file only one side has survives a move", () => {
  const sides = ["host", "laptop"] as const;
  /** Both sides at one landing with .env ignored; `go` moves toward the side that holds the file and says what came of it. */
  async function setUp(way: (typeof sides)[number]) {
    commit(laptop, ".gitignore", ".env\nlocal\n*.local\nnode_modules/\n");
    git(hostRepo, "pull", "-q");
    await gitPushWorktree(host, laptop, hostRepo);
    const [from, to] = way === "host" ? [laptop, hostRepo] : [hostRepo, laptop];
    const go = async (): Promise<string> => {
      if (way === "host") return gitPushWorktree(host, laptop, hostRepo).then(() => "moved", (e) => (e as Error).message);
      const r = await gitPullWorktree(host, laptop, hostRepo);
      return r.ff ? "moved" : r.reason!;
    };
    return { from, to, go };
  }
  const state = (repo: string) => [git(repo, "rev-parse", "HEAD"), git(repo, "status", "--porcelain"), read(repo, "a.txt")];
  const track = (repo: string, rel: string, text: string) => { write(repo, rel, text); git(repo, "add", "-f", rel); git(repo, "commit", "-qm", "tracked"); };

  test.each(sides)("in a folder the other side now has as a file: the move stops first and names it, on the %s", async (way) => {
    const { from, to, go } = await setUp(way);
    write(to, "conf/.env", "KEY\n");
    write(from, "conf", "now a file\n");
    write(from, "a.txt", "edited\n");
    const before = state(to);
    expect(await go()).toContain("conf/.env is only on");
    expect([read(to, "conf/.env"), state(to)]).toEqual(["KEY\n", before]);
    fs.renameSync(path.join(to, "conf"), path.join(to, "conf-here"));
    expect(await go()).toBe("moved");
    expect([read(to, "conf-here/.env"), read(to, "conf"), read(to, "a.txt")]).toEqual(["KEY\n", "now a file\n", "edited\n"]);
  });

  // A file named like a credential (snapshotFiles.ts) can be refused by the landing's own check of those, in its words.
  test.each(sides.flatMap((way) => ["app/local", "app/.env"].map((rel) => [rel, way] as const)))("the other side tracks one of that name, %s: the move stops first and names it, on the %s", async (rel, way) => {
    const { from, to, go } = await setUp(way);
    write(to, rel, "KEY\n");
    track(from, rel, "OTHER\n");
    write(from, "a.txt", "edited\n");
    const before = state(to);
    const said = await go();
    expect(said).toContain(rel === "app/local" ? `${rel} is only on` : rel);
    expect(said).toContain("nothing was moved");
    expect([read(to, rel), state(to)]).toEqual(["KEY\n", before]);
  });

  test.each(sides)("a file where the other side now has a folder: the move stops first and names it, on the %s", async (way) => {
    const { from, to, go } = await setUp(way);
    write(to, "local", "MINE\n");
    track(from, "local/x.txt", "x\n");
    const before = state(to);
    expect(await go()).toContain("local is only on");
    expect([read(to, "local"), state(to)]).toEqual(["MINE\n", before]);
  });

  test.each(sides)("the same contents, or only what a machine rebuilds, stop nothing, on the %s", async (way) => {
    const { from, to, go } = await setUp(way);
    write(to, "app/.env", "SAME\n");
    track(from, "app/.env", "SAME\n");
    write(to, "other/.env", "KEY\n");
    write(from, "other/new.txt", "new\n");
    if (way === "host") { write(to, "pkg/node_modules/x.js", "built\n"); write(from, "pkg", "file\n"); }
    expect(await go()).toBe("moved");
    expect([read(to, "app/.env"), read(to, "other/.env"), read(to, "other/new.txt")]).toEqual(["SAME\n", "KEY\n", "new\n"]);
    if (way === "host") expect(read(to, "pkg")).toBe("file\n");
  });

  async function setUpCommit(way: (typeof sides)[number]) {
    const move = await setUp(way);
    // Return onto the real branch tip so the fast-forward is eligible.
    if (way === "laptop") git(move.to, "update-ref", "-d", syncedRef(host, hostRepo));
    return move;
  }

  test("a leading space in an ignored filename survives the return check", async () => {
    const { from, to, go } = await setUpCommit("laptop");
    write(to, " foo.local", "mine");
    track(from, " foo.local", "theirs");
    expect(await go()).toContain(" foo.local is only on");
    expect(read(to, " foo.local")).toBe("mine");
  });

  test.each(sides)("a regular file matching the link target cannot replace a link on the %s", async (way) => {
    const { from, to, go } = await setUpCommit(way);
    fs.symlinkSync("a.txt", path.join(to, "local"));
    track(from, "local", read(to, "a.txt"));
    expect(await go()).toContain("local is only on");
    expect(fs.readlinkSync(path.join(to, "local"))).toBe("a.txt");
  });

  test.each(sides)("a link cannot replace a regular file containing its link text on the %s", async (way) => {
    const { from, to, go } = await setUpCommit(way);
    write(to, "local", "a.txt");
    fs.symlinkSync("a.txt", path.join(from, "local"));
    git(from, "add", "-f", "local");
    git(from, "commit", "-qm", "track link");
    expect(await go()).toContain("local is only on");
    expect(read(to, "local")).toBe("a.txt");
  });

  test.each(sides)("matching dangling links are safe on the %s", async (way) => {
    const { from, to, go } = await setUpCommit(way);
    for (const repo of [from, to]) fs.symlinkSync("missing", path.join(repo, "local"));
    git(from, "add", "-f", "local");
    git(from, "commit", "-qm", "track link");
    expect(await go()).toBe("moved");
    expect(fs.readlinkSync(path.join(to, "local"))).toBe("missing");
  });

  test.each(sides)("an intermediate checkout cannot claim and then delete an identical ignored file on the %s", async (way) => {
    const { from, to, go } = await setUpCommit(way);
    if (way === "host") git(from, "checkout", "-qb", "other");
    write(to, "local", "same");
    track(from, "local", "same");
    fs.unlinkSync(path.join(from, "local"));
    write(from, "a.txt", "edited");
    if (way === "host") {
      expect(await go()).toContain("local is only on");
      expect(git(to, "branch", "--show-current")).toBe("main");
    } else {
      expect(await go()).toBe("moved");
      expect(read(to, "a.txt")).toBe("edited");
    }
    expect(read(to, "local")).toBe("same");
    expect(git(to, "ls-files", "local")).toBe("");
  });

  test("a host commit that starts tracking one stops the fast-forward home", async () => {
    const { from, to, go } = await setUpCommit("laptop");
    write(to, "app/.env", "KEY\n");
    track(from, "app/.env", "OTHER\n");
    expect(await go()).toContain("app/.env is only on");
    expect(read(to, "app/.env")).toBe("KEY\n");
  });

  test("a host commit that held one, since deleted there, does not overwrite it", async () => {
    const { from, to, go } = await setUpCommit("laptop");
    write(to, "app/local", "KEY\n");
    track(from, "app/local", "OTHER\n");
    fs.rmSync(path.join(from, "app/local"));
    write(from, "a.txt", "edited\n");
    expect(await go()).toBe("moved");
    expect([read(to, "app/local"), read(to, "a.txt")]).toEqual(["KEY\n", "edited\n"]);
  });

  test("one named like a credential that a host commit held stops the way home, though the host deleted it since", async () => {
    const { from, to, go } = await setUpCommit("laptop");
    write(to, "app/.env", "KEY\n");
    track(from, "app/.env", "OTHER\n");
    fs.rmSync(path.join(from, "app/.env"));
    write(from, "a.txt", "edited\n");
    const before = state(to);
    // A snapshot holds such a file as its commit has it, so the deletion does not travel.
    expect(await go()).toContain("app/.env is only on");
    expect([read(to, "app/.env"), state(to)]).toEqual(["KEY\n", before]);
  });

  test.each(["app/local", "app/.env"])("a host on another branch keeps one the moved branch tracks: %s", async (rel) => {
    const { from, to, go } = await setUp("host");
    git(from, "checkout", "-q", "-b", "other");
    track(from, rel, "OTHER\n");
    write(to, rel, "KEY\n");
    const said = await go();
    expect(said).toContain(rel === "app/local" ? `${rel} is only on` : rel);
    expect(said).toContain("nothing was moved");
    expect([read(to, rel), git(to, "rev-parse", "--abbrev-ref", "HEAD")]).toEqual(["KEY\n", "main"]);
  });

  test("clearing the host's checkout keeps one in a folder that took a tracked file's place", async () => {
    const { from, to } = await setUp("laptop");
    for (const at of [from, to]) fs.rmSync(path.join(at, "b.txt"));
    write(from, "b.txt/.env", "KEY\n");
    await gitPullWorktree(host, laptop, hostRepo);
    expect(clearHostLeftovers(host, laptop, hostRepo)).toContain("b.txt/.env is only on the host");
    expect(read(hostRepo, "b.txt/.env")).toBe("KEY\n");
  });
});

describe("a move merges into the host checkout", () => {
  test("another session's uncommitted work there survives, and the moved work arrives uncommitted", async () => {
    // A session already on the host edited a.txt and made a file; neither is committed.
    write(hostRepo, "a.txt", lines("a1", "host", "a3"));
    write(hostRepo, "notes.txt", "host notes\n");
    // Here: a new commit, and an uncommitted edit.
    const head = commit(laptop, "c.txt", "c\n");
    write(laptop, "b.txt", lines("b1", "laptop", "b3"));

    const { head: landed } = await gitPushWorktree(host, laptop, hostRepo);

    expect(git(hostRepo, "rev-parse", "HEAD")).toBe(head);
    expect(read(hostRepo, "a.txt")).toBe(lines("a1", "host", "a3"));
    expect(read(hostRepo, "notes.txt")).toBe("host notes\n");
    expect(read(hostRepo, "b.txt")).toBe(lines("b1", "laptop", "b3"));
    expect(read(hostRepo, "c.txt")).toBe("c\n");
    expect(git(hostRepo, "status", "--porcelain").split("\n").map((l) => l.trim()).sort()).toEqual(["?? notes.txt", "M a.txt", "M b.txt"]);
    const v = verifyRemoteSync(host, laptop, hostRepo, landed);
    expect(v).toMatchObject({ headsMatch: true, remoteDirty: 0 });
  });

  test("a second move carries only what changed here since the first", async () => {
    write(laptop, "b.txt", lines("b1", "first", "b3"));
    await gitPushWorktree(host, laptop, hostRepo);
    // The moved session works on b.txt on the host; another edits a.txt here.
    write(hostRepo, "b.txt", lines("b1", "first", "b3", "host"));
    write(laptop, "a.txt", lines("a1", "a2", "laptop"));

    await gitPushWorktree(host, laptop, hostRepo);

    expect(read(hostRepo, "b.txt")).toBe(lines("b1", "first", "b3", "host"));
    expect(read(hostRepo, "a.txt")).toBe(lines("a1", "a2", "laptop"));
  });

  test("the same lines changed on both sides refuse the move and leave the host as it was", async () => {
    write(hostRepo, "a.txt", lines("a1", "host", "a3"));
    write(laptop, "a.txt", lines("a1", "laptop", "a3"));
    const before = git(hostRepo, "rev-parse", "HEAD");

    await expect(gitPushWorktree(host, laptop, hostRepo)).rejects.toThrow(/both changed a\.txt; nothing was moved/);

    expect(git(hostRepo, "rev-parse", "HEAD")).toBe(before);
    expect(read(hostRepo, "a.txt")).toBe(lines("a1", "host", "a3"));
  });

  test("host commits ahead of this folder stay, with the moved work on top", async () => {
    const hostHead = commit(hostRepo, "h.txt", "host commit\n");
    write(laptop, "b.txt", lines("b1", "laptop", "b3"));

    await gitPushWorktree(host, laptop, hostRepo);

    expect(git(hostRepo, "rev-parse", "HEAD")).toBe(hostHead);
    expect(read(hostRepo, "b.txt")).toBe(lines("b1", "laptop", "b3"));
  });
});

describe("host paths mirror this machine's", () => {
  test("a folder under the home keeps its place; the home itself and outside folders go under remoteBaseDir", () => {
    const home = process.env.HOME!;
    expect(remoteRepoPath(host, path.join(home, "src", "app"))).toBe(path.join(dir, "host", "src", "app"));
    expect(remoteRepoPath(host, path.join(home, "src", "app", ".codecast", "worktrees", "x"))).toBe(path.join(dir, "host", "src", "app", ".codecast", "worktrees", "x"));
    expect(remoteRepoPath(host, home)).toBe(path.join(dir, "host", "work", path.basename(home)));
    expect(remoteRepoPath(host, "/opt/app")).toBe(path.join(dir, "host", "work", "app"));
  });

  test("a clone into a folder already there keeps its other files and lays git's over the rest", () => {
    const dest = path.join(dir, "host", "src", "adopted");
    write(dest, "a.txt", "mirror copy\n");
    write(dest, "only-here.txt", "keep\n");
    execFileSync("/bin/sh", ["-c", cloneInto(laptop, dest)]);
    expect(read(dest, "a.txt")).toBe(lines("a1", "a2", "a3"));
    expect(read(dest, "only-here.txt")).toBe("keep\n");
    expect(git(dest, "status", "--porcelain")).toBe("?? only-here.txt");
  });
});

describe("leaving the host checkout clean", () => {
  // A session moves out, works on the host, and comes home; the host keeps a copy of that work.
  const roundTrip = async () => {
    write(laptop, "a.txt", lines("a1", "laptop", "a3"));
    const { head } = await gitPushWorktree(host, laptop, hostRepo);
    write(hostRepo, "b.txt", lines("b1", "host", "b3"));
    write(hostRepo, "new.txt", "made on the host\n");
    const back = await gitPullWorktree(host, laptop, hostRepo, head);
    expect(back).toMatchObject({ ff: true, conflicts: [] });
  };

  test("a leftover that is only a copy of what came home is cleared", async () => {
    await roundTrip();
    expect(clearHostLeftovers(host, laptop, hostRepo)).toBeNull();
    expect(git(hostRepo, "status", "--porcelain")).toBe("");
    expect(read(laptop, "b.txt")).toBe(lines("b1", "host", "b3"));
    expect(read(laptop, "new.txt")).toBe("made on the host\n");
  });

  test("a host file that no longer matches this folder keeps the checkout as it is", async () => {
    await roundTrip();
    write(laptop, "b.txt", lines("b1", "edited here since", "b3"));
    expect(clearHostLeftovers(host, laptop, hostRepo)).toMatch(/b\.txt on the host differs/);
    expect(read(hostRepo, "b.txt")).toBe(lines("b1", "host", "b3"));
  });

  test("a host file changed after the work came home refuses the reset", async () => {
    await roundTrip();
    write(hostRepo, "b.txt", lines("b1", "still working", "b3"));
    expect(clearHostLeftovers(host, laptop, hostRepo)).toMatch(/changed after/);
    expect(read(hostRepo, "b.txt")).toBe(lines("b1", "still working", "b3"));
    expect(read(hostRepo, "new.txt")).toBe("made on the host\n");
  });
});

describe("sessions sharing a host checkout come home one by one", () => {
  test("the host's work comes home once, so a later sibling leaves what was settled here alone", async () => {
    // Two sessions leave in one move; the second shares the first's landing.
    const { head } = await gitPushWorktree(host, laptop, hostRepo);
    write(hostRepo, "decisions.ts", lines("v1"));
    expect(await gitPullWorktree(host, laptop, hostRepo, head)).toMatchObject({ ff: true, conflicts: [] });
    expect(read(laptop, "decisions.ts")).toBe(lines("v1"));
    // Here the file lands on main and moves on; the host still holds its old copy.
    commit(laptop, "decisions.ts", lines("v1", "v2"));

    expect(await gitPullWorktree(host, laptop, hostRepo, head)).toMatchObject({ ff: true, conflicts: [] });
    expect(read(laptop, "decisions.ts")).toBe(lines("v1", "v2"));
    expect(git(laptop, "status", "--porcelain")).toBe("");
  });

  test("a later sibling still brings what the host changed after the first came home", async () => {
    const { head } = await gitPushWorktree(host, laptop, hostRepo);
    write(hostRepo, "b.txt", lines("b1", "first", "b3"));
    await gitPullWorktree(host, laptop, hostRepo, head);
    write(hostRepo, "a.txt", lines("a1", "second", "a3"));

    expect(await gitPullWorktree(host, laptop, hostRepo, head)).toMatchObject({ ff: true, conflicts: [] });
    expect(read(laptop, "a.txt")).toBe(lines("a1", "second", "a3"));
    expect(read(laptop, "b.txt")).toBe(lines("b1", "first", "b3"));
  });
});
