import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitPullWorktree, gitPushWorktree, clearHostLeftovers, rehearseLanding, verifyRemoteSync, LANDED_REF, syncedRef, type RemoteHost } from "./remote/session-move.js";
import { addHeld, heldBack, heldBackShell, heldInCommits, isHeldPath, treeWithHeldOf } from "./snapshotFiles.js";
import { createTurnSnapshot, snapshotToPush } from "./treeSnapshot.js";
import { createWipSnapshot, createWipSnapshotStrict, remoteSnapshotScript, wipRef } from "./wipSnapshot.js";

// One checkout holding every kind of held file, taken over every route a
// snapshot has. Real git on both ends; a stand-in ssh runs the host's commands here.
setDefaultTimeout(180_000);

let dir: string, cwd: string, origin: string, saved: NodeJS.ProcessEnv;
const MARK = "MADE-UP-VALUE";
const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, ...args], { encoding: "utf-8", stdio: "pipe", env: process.env }).trim();
const write = (at: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(at, rel)), { recursive: true }); fs.writeFileSync(path.join(at, rel), text); };
const read = (at: string, rel: string) => fs.readFileSync(path.join(at, rel), "utf-8");
const files = (tree: string, at = cwd) => git(at, "ls-tree", "-r", "--name-only", "--full-tree", tree).split("\n").filter(Boolean);
/** Every blob `rev` reaches that holds the mark, by path. */
const marked = (at: string, rev: string) => git(at, "rev-list", "--objects", rev).split("\n").map((l) => l.split(" ")).filter(([id, p]) => p && git(at, "cat-file", "-t", id!) === "blob" && git(at, "cat-file", "-p", id!).includes(MARK)).map(([, p]) => p!).sort();

/** Held files HEAD tracks, as committed. */
const TRACKED = ["app/.env.production", "certs/old.key", "conf/.npmrc", ".env.before"];
/** Held files on disk that git neither tracks nor ignores. */
const LOOSE = [".dev.vars", ".dev.vars.production", ".env.after", ".env.local", "app/deep/.ENV.Stage", "app/id_ed25519", "credentials-prod.json", "deploy.pem", "home/.aws/config", "plain.key", "app/.flaskenv", "app/env.production", "app/local.settings.json", "app/prod.env", "app/web.env.local", "app/.secrets/one", "app/secrets.json", "app/secrets.yaml", "service-account-prod.json"];

beforeEach(() => {
  saved = { ...process.env };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-files-")));
  process.env.HOME = path.join(dir, "home");
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@local\n[init]\n\tdefaultBranch = main\n");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nfor a; do last=$a; done\nexec /bin/sh -c "$last"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  cwd = path.join(dir, "here");
  origin = path.join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin], { env: process.env });
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q");
  fs.rmSync(path.join(cwd, ".git", "info", "exclude"), { force: true });
  write(cwd, ".gitignore", ".env\n");
  for (const f of TRACKED) write(cwd, f, `committed ${f}\n`);
  for (const f of ["work.txt", "plain.txt", "app/env.ts"]) write(cwd, f, `committed ${f}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "remote", "add", "origin", origin);
  git(cwd, "push", "-q", "origin", "HEAD:refs/heads/main");
  git(cwd, "fetch", "-q", "origin");
});
afterEach(() => {
  process.env = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

function everyKind(): void {
  write(cwd, ".env", `${MARK} ignored\n`);
  for (const f of LOOSE.filter((x) => x !== ".env.after" && x !== "plain.key")) write(cwd, f, `${MARK} loose ${f}\n`);
  write(cwd, "app/.env.production", `${MARK} edited\n`);
  write(cwd, "conf/.npmrc", `${MARK} edited and staged\n`);
  git(cwd, "add", "conf/.npmrc");
  fs.rmSync(path.join(cwd, "certs/old.key"));
  // Renamed from one held name to another, and from an ordinary name to a held one, both with new contents.
  git(cwd, "mv", ".env.before", ".env.after");
  write(cwd, ".env.after", `${MARK} renamed\n`);
  git(cwd, "mv", "plain.txt", "plain.key");
  write(cwd, "plain.key", `${MARK} renamed\n`);
  write(cwd, "work.txt", "edited here\n");
  write(cwd, "new.txt", "new here\n");
}

/** The tree holds the ordinary work, and every held file as HEAD has it. */
function expectClean(tree: string, at = cwd): void {
  expect(marked(at, tree)).toEqual([]);
  expect(files(tree, at)).toEqual([".gitignore", "app/env.ts", "new.txt", "work.txt", ...TRACKED].sort());
  for (const f of TRACKED) expect(git(at, "rev-parse", `${tree}:${f}`)).toBe(git(at, "rev-parse", `HEAD:${f}`));
  expect(git(at, "show", `${tree}:work.txt`)).toBe("edited here");
}

describe("which files a snapshot carries", () => {
  const routes: Record<string, () => Promise<string>> = {
    "a turn's end": async () => (await createTurnSnapshot(cwd))!.tree,
    "a turn that names its files": async () => (await createTurnSnapshot(cwd, { paths: ["work.txt", "new.txt", "plain.txt", ...LOOSE, ...TRACKED] }))!.tree,
    "a turn after one kept for reading here": async () => { await createTurnSnapshot(cwd, { envFiles: true }); return (await createTurnSnapshot(cwd))!.tree; },
    "a turn seen from a sub-folder": async () => { await createTurnSnapshot(cwd); return (await createTurnSnapshot(path.join(cwd, "app")))!.tree; },
    "a run elsewhere": async () => (await createWipSnapshotStrict(cwd))!.tree,
    "a move": async () => (await createWipSnapshot(cwd, { exclude: [".codecast/logs"] }))!.tree,
    "the host's own recipe": async () => `${execFileSync("sh", ["-c", remoteSnapshotScript({ cwd, ref: "refs/codecast/back/main" })], { encoding: "utf-8", env: process.env }).trim()}^{tree}`,
  };
  for (const [name, take] of Object.entries(routes)) {
    test(`${name}: held files as committed, the rest as on disk`, async () => {
      everyKind();
      const before = git(cwd, "status", "--porcelain");
      expectClean(await take());
      expect(git(cwd, "status", "--porcelain")).toBe(before);
    });
  }

  test("all routes agree on the tree, and name what stayed", async () => {
    everyKind();
    const trees = await Promise.all(["a turn's end", "a run elsewhere", "the host's own recipe"].map(async (r) => git(cwd, "rev-parse", await routes[r]!())));
    expect(new Set(trees).size).toBe(1);
    expect(await heldBack(cwd)).toEqual([...LOOSE, ...TRACKED].sort());
    expect(await heldBack(path.join(cwd, "app"))).toEqual([...LOOSE, ...TRACKED].sort());
  });

  test("a conflicted held file, and a folder of one that became a file, leave a tree git can write", async () => {
    git(cwd, "checkout", "-qb", "other");
    write(cwd, "app/.env.production", `${MARK} theirs\n`);
    git(cwd, "commit", "-qam", "theirs");
    git(cwd, "checkout", "-q", "main");
    write(cwd, "app/.env.production", "ours\n");
    git(cwd, "commit", "-qam", "ours");
    expect(() => git(cwd, "merge", "other")).toThrow();
    fs.rmSync(path.join(cwd, "conf"), { recursive: true });
    write(cwd, "conf", "a file now\n");
    for (const tree of [(await createTurnSnapshot(cwd))!.tree, (await createTurnSnapshot(cwd))!.tree, (await createWipSnapshotStrict(cwd))!.tree]) {
      expect(git(cwd, "show", `${tree}:app/.env.production`)).toBe("ours");
      expect(git(cwd, "show", `${tree}:conf`)).toBe("a file now");
    }
  });

  test("a backup kept here holds every file as it is on disk", async () => {
    everyKind();
    const snap = (await createWipSnapshot(cwd, { everything: true }))!;
    expect(git(cwd, "show", `${snap.sha}:app/.env.production`)).toContain(MARK);
    expect(files(snap.tree)).toEqual(expect.arrayContaining(LOOSE));
  });

  test("names", () => {
    for (const p of [".env", "a/.envrc", "a/.env.d/x", "k.PEM", "a/.ssh/config", "x/credentials.json", "auth.json", "c.der", "PROD.ENV", "secrets.yml", "env.local", "a/service-account.json"]) expect(isHeldPath(p)).toBe(true);
    for (const p of ["env.ts", "src/keys.ts", "a.env.ts", "authjson", "monkey", "key.txt", "docs/pem.md", "vite.env.d.ts", "env.production.ts", "src/secrets.ts", "settings.json", "environment"]) expect(isHeldPath(p)).toBe(false);
  });
});

describe("what a push sends", () => {
  const send = async (opts: { remote?: string } = { remote: "origin" }) => {
    let why = "";
    const snap = await snapshotToPush(cwd, (await createTurnSnapshot(cwd))!, { ...opts, refused: (w) => { why = w; } });
    if (snap) {
      // A bare folder has no server to ask who may read it, so the push itself is plain git.
      git(cwd, "push", "-q", "--force", origin, `${snap.sha}:${wipRef("c1")}`);
    }
    return { snap, why };
  };
  const sent = () => marked(origin, wipRef("c1"));

  test("an earlier snapshot holding one starts a new chain", async () => {
    everyKind();
    const held = (await createTurnSnapshot(cwd, { envFiles: true }))!;
    expect(marked(cwd, held.sha)).toEqual(expect.arrayContaining(["app/.env.production", "deploy.pem"]));
    write(cwd, "later.txt", "later\n");
    const { snap } = await send();
    expect(snap!.depth).toBe(1);
    expect(sent()).toEqual([]);
    expect(files(snap!.tree)).toContain("later.txt");
  });

  for (const [name, commit] of Object.entries({
    "a new file": () => { write(cwd, "app/deploy.pem", `${MARK}\n`); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "one"); },
    "an edit": () => { write(cwd, "app/.env.production", `${MARK}\n`); git(cwd, "commit", "-qam", "one"); },
    "a rename": () => { git(cwd, "mv", "plain.txt", "plain.key"); git(cwd, "commit", "-qm", "one"); },
    "one taken out again": () => { write(cwd, ".env.local", `${MARK}\n`); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "one"); git(cwd, "rm", "-q", ".env.local"); git(cwd, "commit", "-qm", "two"); },
    "a merge that adds its own": () => {
      git(cwd, "checkout", "-qb", "side"); write(cwd, "side.txt", "x\n"); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "side"); git(cwd, "checkout", "-q", "main");
      git(cwd, "merge", "-q", "--no-ff", "--no-commit", "side"); write(cwd, ".env.local", `${MARK}\n`); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "merge");
    },
  })) {
    test(`a commit the remote lacks with ${name} refuses the push until the remote has it`, async () => {
      commit();
      write(cwd, "work.txt", "more\n");
      const first = await send();
      expect(first.snap).toBeNull();
      expect(first.why).toMatch(/commits the remote lacks hold /);
      expect(first.why).not.toContain(MARK);
      // Another remote having it does not mean this one does.
      git(cwd, "update-ref", "refs/remotes/fork/main", "HEAD");
      expect((await send()).snap).toBeNull();
      git(cwd, "push", "-q", "origin", "HEAD:refs/heads/main");
      expect((await send()).snap).not.toBeNull();
    });
  }

  test("a commit that was only on a branch the remote deleted is refused, though a bookmark here still names the branch", async () => {
    git(cwd, "checkout", "-qb", "leak");
    write(cwd, "app/deploy.pem", `${MARK}\n`);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "one");
    git(cwd, "push", "-q", "origin", "leak");
    write(cwd, "work.txt", "more\n");
    expect((await send()).snap).not.toBeNull();
    git(origin, "update-ref", "-d", "refs/heads/leak");
    git(origin, "update-ref", "-d", wipRef("c1"));
    expect(git(cwd, "rev-parse", "refs/remotes/origin/leak")).toBe(git(cwd, "rev-parse", "HEAD"));
    write(cwd, "work.txt", "and more\n");
    const { snap, why } = await send();
    expect(snap).toBeNull();
    expect(why).toBe("commits the remote lacks hold app/deploy.pem");
    expect(git(origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  });

  test("a remote that does not answer refuses and says so; it is asked with what the push will run with", async () => {
    write(cwd, "work.txt", "more\n");
    const snap = (await createTurnSnapshot(cwd))!;
    const asked: Array<[string, boolean | undefined]> = [];
    const refused = (why: string, unanswered?: boolean) => { asked.push([why, unanswered]); };
    // Only the push's own ssh command gets through, as on a machine that signs in with its device key.
    const door = path.join(dir, "bin", "device-ssh");
    fs.writeFileSync(door, `#!/bin/sh\nfor a; do last=$a; done\nexec /bin/sh -c "$last"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "bin", "ssh"), "#!/bin/sh\nexit 255\n", { mode: 0o755 });
    git(cwd, "remote", "set-url", "origin", `ssh://git@host.invalid${origin}`);
    expect(await snapshotToPush(cwd, snap, { remote: "origin", refused })).toBeNull();
    expect(asked).toEqual([[expect.stringContaining("could not ask origin"), true]]);
    expect((await snapshotToPush(cwd, snap, { remote: "origin", env: { ...process.env, GIT_SSH_COMMAND: door }, refused }))!.sha).toBe(snap.sha);
    expect(asked).toHaveLength(1);
  });

  test("ordinary commits go; a merge of pushed work that changed one goes; a git that cannot tell refuses", async () => {
    git(cwd, "checkout", "-qb", "side");
    write(cwd, "app/.env.production", "public v2\n");
    git(cwd, "commit", "-qam", "side");
    git(cwd, "push", "-q", "origin", "side");
    git(cwd, "checkout", "-q", "main");
    write(cwd, "work.txt", "mine\n");
    git(cwd, "commit", "-qam", "mine");
    git(cwd, "merge", "-q", "--no-ff", "-m", "merge", "side");
    write(cwd, "new.txt", "new\n");
    const { snap } = await send();
    expect(snap).not.toBeNull();
    let why = "";
    expect(await snapshotToPush(cwd, { ...snap!, base: "0".repeat(39) + "1" }, { remote: "origin", refused: (w) => { why = w; } })).toBeNull();
    expect(why).toContain("could not say");
  });
});

describe("a move there and back", () => {
  let host: RemoteHost, there: string;
  beforeEach(() => {
    there = path.join(dir, "host", "src", "app");
    fs.mkdirSync(path.dirname(there), { recursive: true });
    execFileSync("git", ["clone", "-q", cwd, there], { env: process.env });
    host = { address: "host.invalid", user: "u", keyPath: "/dev/null", remoteBaseDir: path.join(dir, "host", "work"), homeDir: path.join(dir, "host") };
  });
  const backRef = "refs/codecast/back/main";

  test("nothing held crosses, the check agrees, and the files that stayed are named", async () => {
    everyKind();
    const { head } = await gitPushWorktree(host, cwd, there);
    expect(verifyRemoteSync(host, cwd, there, head)).toMatchObject({ headsMatch: true, remoteDirty: 0 });
    expect(read(there, "work.txt")).toBe("edited here\n");
    for (const f of TRACKED) expect(read(there, f)).toBe(`committed ${f}\n`);
    for (const f of [".env", ...LOOSE]) expect(fs.existsSync(path.join(there, f))).toBe(false);
    expect(marked(there, "refs/codecast/incoming")).toEqual([]);
    const left: string[] = [];
    await addHeld(cwd, [], ["deploy.pem"], left);
    expect(left.sort()).toEqual([...LOOSE, ...TRACKED].filter((f) => f !== "deploy.pem").map((f) => path.join(cwd, f)).sort());
  });

  test("a held file differing on the two sides is untouched on both, and the host keeps its checkout", async () => {
    everyKind();
    const { head } = await gitPushWorktree(host, cwd, there);
    write(there, "app/.env.production", "host's own\n");
    write(there, ".env.local", "host's own\n");
    write(there, "work.txt", "edited there\n");
    const said: string[] = [];
    const error = console.error;
    console.error = (m: string) => { said.push(m); };
    try {
      expect(await gitPullWorktree(host, cwd, there, head)).toMatchObject({ ff: true, conflicts: [] });
    } finally { console.error = error; }
    expect(said.join("\n")).toContain("app/.env.production");
    expect(marked(cwd, backRef)).toEqual([]);
    expect(git(cwd, "show", `${backRef}:app/.env.production`)).toBe("committed app/.env.production");
    expect(read(cwd, "work.txt")).toBe("edited there\n");
    expect(read(cwd, "app/.env.production")).toBe(`${MARK} edited\n`);
    expect(read(cwd, ".env.local")).toBe(`${MARK} loose .env.local\n`);
    expect(clearHostLeftovers(host, cwd, there)).toContain("did not come home");
    expect(read(there, ".env.local")).toBe("host's own\n");
  });

  test("files an older move carried stay on both sides, through the next move and the way home", async () => {
    // What a move before this rule left behind: the host has the files, and both records of the last landing hold them.
    write(cwd, ".env.local", `${MARK} both\n`);
    write(cwd, "app/.env.production", `${MARK} both\n`);
    const old = (await createWipSnapshotStrict(cwd, { everything: true }))!.sha;
    git(there, "fetch", "-q", cwd, `+${old}:${LANDED_REF}`);
    git(cwd, "update-ref", syncedRef(host, there), old);
    for (const f of [".env.local", "app/.env.production"]) write(there, f, `${MARK} both\n`);

    // The way home from that landing.
    write(there, "work.txt", "edited there\n");
    expect(await gitPullWorktree(host, cwd, there)).toMatchObject({ ff: true, conflicts: [] });
    expect(read(cwd, "work.txt")).toBe("edited there\n");
    for (const at of [cwd, there]) for (const f of [".env.local", "app/.env.production"]) expect(read(at, f)).toBe(`${MARK} both\n`);
    // Then a move there again.
    write(cwd, "new.txt", "new here\n");
    await gitPushWorktree(host, cwd, there);
    expect(read(there, "new.txt")).toBe("new here\n");
    for (const at of [cwd, there]) for (const f of [".env.local", "app/.env.production"]) expect(read(at, f)).toBe(`${MARK} both\n`);
  });

  test("a held file changed in a commit moves with the commit", async () => {
    write(cwd, "app/.env.production", "public v2\n");
    git(cwd, "commit", "-qam", "public settings");
    const { head } = await gitPushWorktree(host, cwd, there);
    expect(read(there, "app/.env.production")).toBe("public v2\n");
    write(there, "app/.env.production", "public v3\n");
    git(there, "commit", "-qam", "from there");
    expect(await gitPullWorktree(host, cwd, there, head)).toMatchObject({ ff: true, conflicts: [] });
    expect(read(cwd, "app/.env.production")).toBe("public v3\n");
  });

  // The host already holds, outside git, a file that a commit here then brings.
  const ENV = "app/.env.production";
  for (const [name, f] of [["one git tracks", ENV], ["one it did not know", "deploy.pem"]] as const) {
    test(`the same bytes on the host, ${name}: a commit of them lands`, async () => {
      write(cwd, f, "agreed\n");
      await gitPushWorktree(host, cwd, there);
      write(there, f, "agreed\n");
      write(there, "other.txt", "a host session's\n");
      git(cwd, "add", f);
      git(cwd, "commit", "-qm", "settings");
      write(cwd, "work.txt", "more\n");
      expect(await rehearseLanding(host, cwd, there)).toEqual({ hostHas: true, error: null });
      const { head } = await gitPushWorktree(host, cwd, there);
      expect(verifyRemoteSync(host, cwd, there, head)).toMatchObject({ headsMatch: true, remoteDirty: 0 });
      expect([read(there, f), read(there, "work.txt"), read(there, "other.txt")]).toEqual(["agreed\n", "more\n", "a host session's\n"]);
      expect(git(there, "status", "--porcelain", "--", f)).toBe("");
    });

    test(`other bytes on the host, ${name}: refused by name at once, and nothing there changes`, async () => {
      await gitPushWorktree(host, cwd, there);
      write(there, f, "host's own\n");
      const at = git(there, "rev-parse", "HEAD");
      write(cwd, f, "public v2\n");
      write(cwd, "work.txt", "more\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "settings");
      const why = `both changed ${f}; nothing was moved`;
      expect((await rehearseLanding(host, cwd, there)).error).toContain(why);
      await expect(gitPushWorktree(host, cwd, there)).rejects.toThrow(why);
      expect([read(there, f), read(there, "work.txt"), git(there, "rev-parse", "HEAD")]).toEqual(["host's own\n", "committed work.txt\n", at]);
    });
  }

  test("one the host deleted while a commit here changed it is refused by name", async () => {
    await gitPushWorktree(host, cwd, there);
    fs.rmSync(path.join(there, ENV));
    write(cwd, ENV, "public v2\n");
    git(cwd, "commit", "-qam", "settings");
    await expect(gitPushWorktree(host, cwd, there)).rejects.toThrow(`both changed ${ENV}; nothing was moved`);
    // Deleted in both is done already.
    git(cwd, "rm", "-q", ENV);
    git(cwd, "commit", "-qm", "gone");
    await gitPushWorktree(host, cwd, there);
    expect(fs.existsSync(path.join(there, ENV))).toBe(false);
  });

  test("a host on another branch: its own version is named before the switch, one the switch leaves alone stays", async () => {
    git(cwd, "checkout", "-qb", "topic");
    write(cwd, ENV, "topic\n");
    git(cwd, "commit", "-qam", "topic");
    git(there, "fetch", "-q", cwd, "topic:topic");
    write(there, ENV, "host's own\n");
    write(there, "conf/.npmrc", "host's own\n");
    await expect(gitPushWorktree(host, cwd, there)).rejects.toThrow(`is on main with its own ${ENV}`);
    expect([read(there, ENV), git(there, "branch", "--show-current")]).toEqual(["host's own\n", "main"]);
    write(there, ENV, `committed ${ENV}\n`);
    await gitPushWorktree(host, cwd, there);
    expect([read(there, ENV), read(there, "conf/.npmrc"), git(there, "branch", "--show-current")]).toEqual(["topic\n", "host's own\n", "topic"]);
  });

  test("held files that are the same on both sides leave the host checkout clean once the work is home", async () => {
    const same = [ENV, "conf/.npmrc", "x.pem", "app/run.env"];
    for (const at of [cwd, there]) {
      for (const f of same) write(at, f, "both\n");
      fs.chmodSync(path.join(at, "app/run.env"), 0o755);
      fs.rmSync(path.join(at, "certs/old.key"));
      fs.symlinkSync("run.env", path.join(at, "app/link.env"));
    }
    write(there, "work.txt", "edited there\n");
    expect(await gitPullWorktree(host, cwd, there)).toMatchObject({ ff: true, conflicts: [] });
    expect(clearHostLeftovers(host, cwd, there)).toBeNull();
    expect(git(there, "status", "--porcelain")).toBe("");
    expect(read(there, ENV)).toBe(`committed ${ENV}\n`);
    for (const f of same) expect(read(cwd, f)).toBe("both\n");
    // One edited on the host after that keeps the checkout, whole.
    write(there, "x.pem", "host's own\n");
    write(there, "work.txt", "again\n");
    expect(await gitPullWorktree(host, cwd, there)).toMatchObject({ ff: true });
    expect(clearHostLeftovers(host, cwd, there)).toContain("x.pem on the host did not come home");
    expect([read(there, "x.pem"), read(there, "work.txt")]).toEqual(["host's own\n", "again\n"]);
  });

  test("a commit of more held files than one command line can name moves, and comes home clean", async () => {
    await gitPushWorktree(host, cwd, there);
    const many = Array.from({ length: 900 }, (_, i) => `fixtures/a-folder-with-a-rather-long-name/another-one/case-${i}.pem`);
    for (const f of many) write(cwd, f, "fixture\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "fixtures");
    // Half of them are there already, so both the question and the answer are long.
    for (const f of many.slice(0, 700)) write(there, f, "fixture\n");
    const { head } = await gitPushWorktree(host, cwd, there);
    expect(verifyRemoteSync(host, cwd, there, head)).toMatchObject({ headsMatch: true, remoteDirty: 0 });
    expect(git(there, "status", "--porcelain")).toBe("");
    expect(read(there, many[899]!)).toBe("fixture\n");
    for (const at of [cwd, there]) for (const f of many) write(at, f.replace("fixtures/", "loose/"), "loose\n");
    expect(await gitPullWorktree(host, cwd, there, head)).toMatchObject({ ff: true });
    expect(clearHostLeftovers(host, cwd, there)).toBeNull();
    expect(git(there, "status", "--porcelain")).toBe("");
  });

  test("a commit of the executable bit alone reaches the other side, both ways", async () => {
    const runs = (at: string) => (fs.statSync(path.join(at, ENV)).mode & 0o100) !== 0;
    fs.chmodSync(path.join(cwd, ENV), 0o755);
    git(cwd, "commit", "-qam", "runs");
    const { head } = await gitPushWorktree(host, cwd, there);
    expect([runs(there), git(there, "status", "--porcelain")]).toEqual([true, ""]);
    fs.chmodSync(path.join(there, ENV), 0o644);
    git(there, "commit", "-qam", "does not");
    expect(await gitPullWorktree(host, cwd, there, head)).toMatchObject({ ff: true, conflicts: [] });
    // As uncommitted work, like every commit the host makes after a move.
    expect(runs(cwd)).toBe(false);
  });

  test("an executable bit the host set itself: the same commit lands, new text here is refused by name", async () => {
    await gitPushWorktree(host, cwd, there);
    fs.chmodSync(path.join(there, ENV), 0o755);
    write(cwd, ENV, "public v2\n");
    git(cwd, "commit", "-qam", "text");
    await expect(gitPushWorktree(host, cwd, there)).rejects.toThrow(`both changed ${ENV}; nothing was moved`);
    expect(read(there, ENV)).toBe(`committed ${ENV}\n`);
    fs.chmodSync(path.join(cwd, ENV), 0o755);
    git(cwd, "commit", "-qam", "and the bit");
    await gitPushWorktree(host, cwd, there);
    expect([read(there, ENV), git(there, "status", "--porcelain")]).toEqual(["public v2\n", ""]);
  });

  const home = async (start: string) => {
    write(there, "work.txt", "edited there\n");
    git(there, "commit", "-qam", "host work", "--allow-empty");
    const said: string[] = [];
    const error = console.error;
    console.error = (m: string) => { said.push(m); };
    try { return { ...(await gitPullWorktree(host, cwd, there, start)), said: said.join("\n") }; } finally { console.error = error; }
  };
  for (const [name, there_, here_, after, named] of [
    ["taken out of git there, edited here", "untrack", "edit", "mine\n", true],
    ["deleted there, edited here", "delete", "edit", "mine\n", true],
    ["deleted on both sides", "delete", "delete", null, false],
    ["taken out of git there, untouched here", "untrack", "nothing", null, false],
    ["edited there, deleted here", "edit", "delete", null, true],
    ["the same edit on both sides", "edit", "same", "theirs\n", false],
  ] as const) {
    for (const when of ["before", "after"] as const) {
      test(`a host commit comes home whole with a held file ${name}, ${when} the move`, async () => {
        const act = () => {
          if (here_ === "delete") fs.rmSync(path.join(cwd, ENV));
          else if (here_ !== "nothing") write(cwd, ENV, here_ === "edit" ? "mine\n" : "theirs\n");
        };
        if (when === "before") act();
        const { head } = await gitPushWorktree(host, cwd, there);
        if (when === "after") act();
        if (there_ === "edit") write(there, ENV, "theirs\n");
        else git(there, "rm", "-q", ...(there_ === "untrack" ? ["--cached"] : []), ENV);
        if (there_ === "untrack") write(there, ".gitignore", ".env\n.env.production\n");
        const r = await home(head);
        expect(r).toMatchObject({ ff: true, conflicts: [] });
        expect(read(cwd, "work.txt")).toBe("edited there\n");
        expect(fs.existsSync(path.join(cwd, ENV)) ? read(cwd, ENV) : null).toBe(after);
        expect(r.said.includes(`kept as they are here: ${ENV}`)).toBe(named);
        // The next one has nothing left to say about it.
        write(there, "plain.txt", "again\n");
        expect((await home(head)).said).not.toContain("kept as they are here");
        expect(read(cwd, "plain.txt")).toBe("again\n");
      });
    }
  }

  test("a name with a line break keeps the host checkout", async () => {
    for (const at of [cwd, there]) write(at, "a\nb.pem", "both\n");
    write(there, "work.txt", "edited there\n");
    expect(await gitPullWorktree(host, cwd, there)).toMatchObject({ ff: true });
    expect(clearHostLeftovers(host, cwd, there)).toContain("did not come home");
    expect(read(there, "a\nb.pem")).toBe("both\n");
  });

  test("a tree read from a sub-folder is the whole checkout's", async () => {
    write(cwd, ".env.local", "x\n");
    const old = (await createWipSnapshotStrict(cwd, { everything: true }))!.sha;
    expect(await treeWithHeldOf(path.join(cwd, "app"), old, "HEAD")).toBe(git(cwd, "rev-parse", "HEAD^{tree}"));
  });

  test("a host that cannot answer does not read as one that holds nothing", () => {
    const ask = (at: string) => execFileSync("sh", ["-c", `cd '${at}' && ${heldBackShell("@")}`], { encoding: "utf-8", stdio: "pipe", env: process.env });
    expect(ask(there)).toBe("");
    write(there, "a b.pem", "x\n");
    expect(ask(there)).toMatch(/^@[0-9a-f]{40} 100644 a b\.pem\n$/);
    expect(() => ask(path.dirname(there))).toThrow();
  });
});

test("many commits the remote lacks are read without a pattern per name", async () => {
  for (let i = 0; i < 200; i++) write(cwd, `src/d${i % 20}/f${i}.ts`, "x\n");
  git(cwd, "add", "-A");
  let at = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", "HEAD", "-m", "0");
  for (let i = 1; i < 120; i++) at = git(cwd, "commit-tree", `${at}^{tree}`, "-p", at, "-m", String(i));
  const trace = path.join(dir, "trace");
  process.env.GIT_TRACE = trace;
  expect(await heldInCommits(cwd, at, ["HEAD"])).toEqual([]);
  // A pathspec per name keeps git from pruning trees: 13 s for 200 commits of a large repository.
  expect(fs.readFileSync(trace, "utf-8")).not.toContain("icase");
});
