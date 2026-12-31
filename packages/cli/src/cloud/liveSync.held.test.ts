// Files named like a credential in a live sync: each machine keeps its own,
// whatever the pair agreed on before, unless a pattern names the file.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleSyncRequest } from "./syncRequests";
import { ensureSyncWorktree, fillSyncCopy, sshHostSide, syncTick, type HostSide, type SyncState } from "./liveSync";
import { runSide, type SnapshotResult, type SyncScope } from "./syncSide";

setDefaultTimeout(120_000);

let root: string, laptopRepo: string, hostDir: string, local: string, remote: string, pushes: string, saved: string | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
const put = (dir: string, rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
const read = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), "utf-8") : null;
const commit = (dir: string, msg: string) => git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", msg);
const TRACKED = "app/.env.production";
const LOOSE = ".env.local";
const opts = { name: "c1" };

// The real transport: a stand-in ssh runs the host's command here, and every push git is asked for is written down.
const side = (scope?: SyncScope): HostSide => sshHostSide({ address: "host.invalid", user: "u", keyPath: "/dev/null" } as Parameters<typeof sshHostSide>[0], hostDir, "c1", local, scope);

beforeEach(async () => {
  saved = process.env.PATH;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "live-sync-held-")));
  [laptopRepo, hostDir, remote, pushes] = ["laptop", "host", "remote.git", "pushes"].map((n) => path.join(root, n)) as [string, string, string, string];
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", laptopRepo]);
  put(laptopRepo, "a.txt", "a\n");
  put(laptopRepo, "b.txt", "b\n");
  put(laptopRepo, TRACKED, "committed\n");
  git(laptopRepo, "add", "-A");
  commit(laptopRepo, "base");
  git(laptopRepo, "remote", "add", "origin", remote);
  git(laptopRepo, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", remote, hostDir]);
  local = await ensureSyncWorktree(laptopRepo, "sync-c1");
  const bin = path.join(root, "bin");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(pushes, "");
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nfor a; do last=$a; done\nexec /bin/sh -c "$last"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" push "*|*" send-pack "*) echo "$*" >> '${pushes}';; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${saved}`;
});
afterEach(() => {
  process.env.PATH = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A pair as a version that carried these files left it: the same bytes on both machines, and in the agreed tree. */
async function pairFromBefore(): Promise<SyncState> {
  for (const d of [local, hostDir]) { put(d, LOOSE, "both\n"); put(d, TRACKED, "both, edited\n"); }
  const old = await runSide<SnapshotResult>({ op: "snapshot", cwd: local, commit: true });
  expect(git(local, "ls-tree", "-r", "--name-only", old.tree)).toContain(LOOSE);
  return { base: old.tree };
}

describe("a pair that synced them before", () => {
  const acts: Record<string, (dir: string) => void> = {
    "nothing changed": () => {},
    "an edit": (d) => { put(d, LOOSE, "mine\n"); put(d, TRACKED, "mine\n"); },
    "a removal": (d) => { fs.rmSync(path.join(d, LOOSE)); fs.rmSync(path.join(d, TRACKED)); },
  };
  for (const [what, act] of Object.entries(acts)) for (const where of ["laptop", "cloud"] as const) for (const mode of ["two_way", "from_cloud"] as const) {
    test(`${what} on the ${where}, ${mode}: both sides keep what they have, and the rest still syncs`, async () => {
      const state = await pairFromBefore();
      act(where === "laptop" ? local : hostDir);
      const kept = () => [local, hostDir].map((d) => [read(d, LOOSE), read(d, TRACKED)]);
      const before = kept();
      expect((await syncTick(local, state, side(), { ...opts, mode })).kind).toBe("idle");
      expect(kept()).toEqual(before);
      put(hostDir, "a.txt", "from the cloud\n");
      expect(await syncTick(local, state, side(), { ...opts, mode })).toMatchObject({ kind: "synced", toLaptop: ["a.txt"], toHost: [] });
      if (mode === "two_way") {
        put(local, "b.txt", "from the laptop\n");
        expect(await syncTick(local, state, side(), { ...opts, mode })).toMatchObject({ kind: "synced", toLaptop: [], toHost: ["b.txt"] });
        // Both at once, through the merge.
        put(local, "a.txt", "laptop\n");
        put(hostDir, "b.txt", "cloud\n");
        expect(await syncTick(local, state, side(), { ...opts, mode })).toMatchObject({ kind: "synced" });
        expect([read(hostDir, "a.txt"), read(local, "b.txt")]).toEqual(["laptop\n", "cloud\n"]);
      }
      expect(kept()).toEqual(before);
    });
  }

  test("a conflict that held one is over, and a pattern taken away again deletes nothing", async () => {
    const state = await pairFromBefore();
    state.conflicts = [LOOSE, "a.txt"];
    await syncTick(local, state, side(), opts);
    expect(state.conflicts).toEqual(["a.txt"]);
    const scope = { always: [LOOSE] };
    const travels: SyncState = {};
    await syncTick(local, travels, side(scope), { ...opts, scope });
    await syncTick(local, travels, side(), opts);
    expect([read(local, LOOSE), read(hostDir, LOOSE)]).toEqual(["both\n", "both\n"]);
  });
});

describe("the committed version", () => {
  test("a commit on the host that changes only such a file reaches an untouched copy, and nothing else does", async () => {
    const state: SyncState = {};
    await syncTick(local, state, side(), opts);
    put(hostDir, TRACKED, "edited, not committed\n");
    put(hostDir, "a.txt", "one\n");
    await syncTick(local, state, side(), opts);
    expect(read(local, TRACKED)).toBe("committed\n");
    put(hostDir, TRACKED, "v2\n");
    put(hostDir, "a.txt", "one\n");
    commit(hostDir, "v2");
    expect(await syncTick(local, state, side(), opts)).toMatchObject({ kind: "synced", toLaptop: [TRACKED] });
    expect(read(local, TRACKED)).toBe("v2\n");
    expect(git(local, "status", "--porcelain")).toBe("");
    expect(await syncTick(local, state, side(), opts)).toEqual({ kind: "idle" });
  });

  test("a copy a person edited or removed stays so, and a commit that drops one deletes nothing", async () => {
    const state: SyncState = {};
    await syncTick(local, state, side(), opts);
    put(local, TRACKED, "mine\n");
    put(local, "app/new.pem", "mine too\n");
    put(hostDir, TRACKED, "v2\n");
    put(hostDir, "app/new.pem", "theirs\n");
    git(hostDir, "add", "-A");
    commit(hostDir, "v2");
    put(hostDir, "a.txt", "two\n");
    await syncTick(local, state, side(), opts);
    expect([read(local, "a.txt"), read(local, TRACKED), read(local, "app/new.pem")]).toEqual(["two\n", "mine\n", "mine too\n"]);
    git(hostDir, "rm", "-q", "--cached", TRACKED);
    commit(hostDir, "untrack it");
    fs.rmSync(path.join(local, "app/new.pem"));
    put(hostDir, "app/new.pem", "theirs again\n");
    commit(hostDir, "again");
    await syncTick(local, state, side(), opts);
    expect([read(local, TRACKED), read(local, "app/new.pem"), read(hostDir, TRACKED)]).toEqual(["mine\n", null, "v2\n"]);
  });

  // Two HEADs that no longer follow from each other: the copy nobody edited still goes along.
  for (const alone of [false, true]) for (const known of [true, false]) {
    test(`after an ordinary laptop commit, a host commit ${alone ? "of only such a file" : "with other work"} reaches the unedited copy${known ? "" : ", in a pair saved before"}`, async () => {
      const state: SyncState = {};
      await syncTick(local, state, side(), opts);
      if (!known) delete state.followed;
      put(local, "b.txt", "laptop\n");
      commit(local, "only b");
      const mine = git(local, "rev-parse", "HEAD");
      expect(await syncTick(local, state, side(), opts)).toMatchObject({ kind: "synced", toHost: ["b.txt"] });
      // The laptop's own commit stays where it is while the host has nothing new.
      expect(await syncTick(local, state, side(), opts)).toEqual({ kind: "idle" });
      expect(git(local, "rev-parse", "HEAD")).toBe(mine);
      for (const v of ["v2\n", "v3\n"]) {
        put(hostDir, TRACKED, v);
        if (!alone) put(hostDir, "a.txt", v);
        commit(hostDir, v);
        await syncTick(local, state, side(), opts);
        expect([read(local, TRACKED), read(local, "b.txt")]).toEqual([v, "laptop\n"]);
        expect(await syncTick(local, state, side(), opts)).toEqual({ kind: "idle" });
      }
      expect(git(local, "for-each-ref", "--format=%(objectname)", "refs/codecast/backup/sync")).toContain(mine);
    });
  }

  test("a switch of branch on the host brings that branch's version, and leaves one a laptop commit changed", async () => {
    put(hostDir, "app/other.env", "one\n");
    git(hostDir, "add", "-A");
    commit(hostDir, "one");
    git(hostDir, "branch", "side");
    for (const f of [TRACKED, "app/other.env"]) put(hostDir, f, "on main\n");
    commit(hostDir, "main goes on");
    git(hostDir, "checkout", "-q", "side");
    for (const f of [TRACKED, "app/other.env"]) put(hostDir, f, "on side\n");
    commit(hostDir, "side goes on");
    git(hostDir, "checkout", "-q", "main");
    const state: SyncState = {};
    await syncTick(local, state, side(), opts);
    expect([read(local, TRACKED), read(local, "app/other.env")]).toEqual(["on main\n", "on main\n"]);
    put(local, TRACKED, "laptop commit\n");
    commit(local, "mine");
    git(hostDir, "checkout", "-q", "side");
    await syncTick(local, state, side(), opts);
    expect([read(local, TRACKED), read(local, "app/other.env")]).toEqual(["laptop commit\n", "on side\n"]);
    expect(await syncTick(local, state, side(), opts)).toEqual({ kind: "idle" });
  });

  test("a laptop commit of one is neither sent nor undone", async () => {
    const state: SyncState = {};
    await syncTick(local, state, side(), opts);
    put(local, TRACKED, "laptop commit\n");
    commit(local, "mine");
    const laptopBlob = git(local, "rev-parse", `HEAD:${TRACKED}`);
    put(local, "b.txt", "laptop\n");
    await syncTick(local, state, side(), opts);
    put(hostDir, "a.txt", "host\n");
    await syncTick(local, state, side(), opts);
    expect([read(local, TRACKED), read(hostDir, TRACKED), read(hostDir, "b.txt"), read(local, "a.txt")]).toEqual(["laptop commit\n", "committed\n", "laptop\n", "host\n"]);
    expect(() => git(hostDir, "cat-file", "-e", laptopBlob)).toThrow();
  });
});

test("a folder that holds one here and is a file there stops the landing before anything changes", async () => {
  const state: SyncState = {};
  put(hostDir, "conf/x.txt", "x\n");
  await syncTick(local, state, side(), opts);
  put(local, "conf/.env", "mine\n");
  fs.rmSync(path.join(hostDir, "conf"), { recursive: true });
  put(hostDir, "conf", "a file\n");
  await expect(syncTick(local, state, side(), opts)).rejects.toThrow("conf/.env, which stays on this one; nothing was changed");
  expect([read(local, "conf/.env"), read(local, "conf/x.txt")]).toEqual(["mine\n", "x\n"]);
});

test("so does a folder with anything else no snapshot carries, and what a machine makes again does not", async () => {
  const state: SyncState = {};
  const scope = { never: ["*.raw"] };
  const tick = () => syncTick(local, state, side(scope), { ...opts, scope });
  put(hostDir, "conf/x.txt", "x\n");
  await tick();
  fs.rmSync(path.join(hostDir, "conf"), { recursive: true });
  put(hostDir, "conf", "a file\n");
  put(local, "conf/take.raw", "only here\n");
  await expect(tick()).rejects.toThrow("conf/take.raw, which stays on this one; nothing was changed");
  fs.rmSync(path.join(local, "conf/take.raw"));
  execFileSync("git", ["init", "-q", path.join(local, "conf/tool")]);
  put(local, "conf/tool/notes.txt", "only here\n");
  await expect(tick()).rejects.toThrow("conf/tool/, which stays on this one; nothing was changed");
  expect([read(local, "conf/x.txt"), read(local, "conf/tool/notes.txt")]).toEqual(["x\n", "only here\n"]);
  fs.rmSync(path.join(local, "conf/tool"), { recursive: true });
  put(local, "conf/node_modules/a/index.js", "made\n");
  put(local, "conf/server.pid", "1\n");
  put(local, "conf/node_modules/a/.env", "mine\n");
  await expect(tick()).rejects.toThrow("conf/node_modules/a/.env, which stays on this one; nothing was changed");
  fs.rmSync(path.join(local, "conf/node_modules/a/.env"));
  expect(await tick()).toMatchObject({ kind: "synced" });
  expect(read(local, "conf")).toBe("a file\n");
});

test("a file no snapshot carries is not replaced by the other machine's, nor by a folder there", async () => {
  const state: SyncState = {};
  const scope = { maxFileBytes: 100 };
  const tick = () => syncTick(local, state, side(scope), { ...opts, scope });
  await tick();
  const large = "only here ".repeat(20);
  put(local, "data/take.bin", large);
  put(hostDir, "data/take.bin", "small\n");
  put(hostDir, "aaa.txt", "new\n");
  await expect(tick()).rejects.toThrow("data/take.bin, which stays on this one; nothing was changed");
  expect([read(local, "data/take.bin"), read(local, "aaa.txt")]).toEqual([large, null]);
  fs.rmSync(path.join(hostDir, "data/take.bin"));
  put(hostDir, "data/take.bin/part.txt", "x\n");
  await expect(tick()).rejects.toThrow("data/take.bin, which stays on this one; nothing was changed");
  expect([read(local, "data/take.bin"), read(local, "aaa.txt")]).toEqual([large, null]);
  fs.rmSync(path.join(local, "data/take.bin"));
  expect(await tick()).toMatchObject({ kind: "synced" });
  expect([read(local, "data/take.bin/part.txt"), read(local, "aaa.txt")]).toEqual(["x\n", "new\n"]);
});

test("a synced file that becomes a folder on either side does so on the other", async () => {
  const state: SyncState = {};
  const tick = () => syncTick(local, state, side(), opts);
  await tick();
  for (const [from, to, file] of [[hostDir, local, "b.txt"], [local, hostDir, "a.txt"]] as const) {
    fs.rmSync(path.join(from, file));
    put(from, `${file}/index.ts`, "x\n");
    expect(await tick()).toMatchObject({ kind: "synced" });
    expect(read(to, `${file}/index.ts`)).toBe("x\n");
  }
});

test("a link that becomes a folder does, and one that is only here stays with what it leads to", async () => {
  const state: SyncState = {};
  const scope = { never: ["mine"] };
  const tick = () => syncTick(local, state, side(scope), { ...opts, scope });
  const out = path.join(root, "elsewhere");
  put(out, "x.txt", "elsewhere\n");
  fs.symlinkSync(out, path.join(hostDir, "both"));
  await tick();
  fs.rmSync(path.join(hostDir, "both"));
  put(hostDir, "both/x.txt", "new\n");
  expect(await tick()).toMatchObject({ kind: "synced" });
  expect([read(local, "both/x.txt"), read(out, "x.txt")]).toEqual(["new\n", "elsewhere\n"]);
  fs.symlinkSync(out, path.join(local, "mine"));
  put(hostDir, "aaa.txt", "new\n");
  put(hostDir, "mine/y.txt", "new\n");
  git(hostDir, "add", "-f", "mine/y.txt");
  await expect(tick()).rejects.toThrow("would replace the file mine, which stays on this one; nothing was changed");
  expect([read(local, "aaa.txt"), read(out, "y.txt")]).toEqual([null, null]);
});

test("a rename that changes only case does not take a file of that name that is only here", async () => {
  const state: SyncState = {};
  const scope = { maxFileBytes: 100 };
  const tick = () => syncTick(local, state, side(scope), { ...opts, scope });
  put(hostDir, "Foo", "tracked\n");
  await tick();
  // On a disk that ignores case both names are one file, so nothing is only here.
  if (!fs.existsSync(path.join(local, "foo"))) {
    const large = "only here ".repeat(20);
    put(local, "foo", large);
    fs.renameSync(path.join(hostDir, "Foo"), path.join(hostDir, "foo"));
    await expect(tick()).rejects.toThrow("would replace the file foo, which stays on this one; nothing was changed");
    expect([read(local, "foo"), read(local, "Foo")]).toEqual([large, "tracked\n"]);
    fs.rmSync(path.join(local, "foo"));
  } else fs.renameSync(path.join(hostDir, "Foo"), path.join(hostDir, "foo"));
  expect(await tick()).toMatchObject({ kind: "synced" });
  expect(fs.readdirSync(local).filter((f) => /^foo$/i.test(f))).toEqual(["foo"]);
});

test("one a pattern names travels both ways, and no push goes anywhere but the other machine", async () => {
  const named = [LOOSE, TRACKED, "deploy.pem", "app/prod.env"];
  const scope = { always: named };
  const stored = () => git(remote, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)") + git(remote, "for-each-ref");
  const before = stored();
  const state: SyncState = {};
  for (const f of [...named, "other.pem"]) put(hostDir, f, `host ${f}\n`);
  expect(await syncTick(local, state, side(scope), { ...opts, scope })).toMatchObject({ kind: "synced" });
  for (const f of named) expect(read(local, f)).toBe(`host ${f}\n`);
  for (const f of named) put(local, f, `laptop ${f}\n`);
  expect(await syncTick(local, state, side(scope), { ...opts, scope })).toMatchObject({ kind: "synced" });
  for (const f of named) expect(read(hostDir, f)).toBe(`laptop ${f}\n`);
  expect(read(local, "other.pem")).toBeNull();
  // Without a commit both hold it is a plain git push.
  await side().send(git(local, "rev-parse", "HEAD"));
  const asked = fs.readFileSync(pushes, "utf-8").split("\n").filter(Boolean);
  expect(asked.length).toBeGreaterThan(0);
  for (const line of asked) expect(line).toContain(`ssh://u@host.invalid${hostDir}`);
  expect(stored()).toBe(before);
});

test("a laptop copy takes them from the checkout beside it: what the project names, over no file that is there", async () => {
  for (const f of [".env", LOOSE, "app/prod.env", "notes.txt"]) put(laptopRepo, f, `checkout ${f}\n`);
  put(laptopRepo, TRACKED, "edited in the checkout\n");
  put(local, LOOSE, "already here\n");
  // Nothing named: the usual ones.
  expect(await fillSyncCopy(laptopRepo, local)).toEqual([".env"]);
  expect([read(local, ".env"), read(local, LOOSE), read(local, "app/prod.env")]).toEqual(["checkout .env\n", "already here\n", null]);
  put(laptopRepo, ".codecast/workspace.toml", `[setup]\ncopy = ["app/prod.env", "notes.txt", "${TRACKED}", "gone.pem"]\n`);
  expect(await fillSyncCopy(laptopRepo, local)).toEqual(["app/prod.env"]);
  expect([read(local, "notes.txt"), read(local, TRACKED)]).toEqual([null, "committed\n"]);
  // Through a link the file would land outside the copy.
  const outside = `${local}-beside`;
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(local, "linked"));
  put(laptopRepo, "linked/x.env", "x\n");
  put(laptopRepo, ".codecast/workspace.toml", `[setup]\ncopy = ["linked/x.env"]\n`);
  expect(await fillSyncCopy(laptopRepo, local)).toEqual([]);
  expect(fs.readdirSync(outside)).toEqual([]);
  // Nor is a link in the checkout a way to read from elsewhere.
  fs.writeFileSync(path.join(root, "elsewhere"), "elsewhere\n");
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(laptopRepo, "far.env"));
  put(laptopRepo, ".codecast/workspace.toml", `[setup]\ncopy = ["far.env"]\n`);
  try { await fillSyncCopy(laptopRepo, local); } catch { /* refused by name, and logged by the job */ }
  expect(read(local, "far.env")).toBeNull();
});

test("a laptop copy gets none of them when the project's list is empty on purpose", async () => {
  for (const f of [".env", LOOSE]) put(laptopRepo, f, `checkout ${f}\n`);
  fs.rmSync(path.join(local, LOOSE), { force: true });
  put(laptopRepo, ".codecast/workspace.toml", "[setup]\ncopy = []\n");
  expect(await fillSyncCopy(laptopRepo, local)).toEqual([]);
  expect([read(local, ".env"), read(local, LOOSE)]).toEqual([null, null]);
  // No copy key: the usual ones.
  put(laptopRepo, ".codecast/workspace.toml", `[setup]\ninstall = ["true"]\n`);
  expect((await fillSyncCopy(laptopRepo, local)).sort()).toEqual([".env", LOOSE]);
});

test("a pull of the whole checkout, with no sync running, brings neither one of them nor its absence", async () => {
  const deps = { jobs: { describe: () => undefined } as any, hostFor: () => ({ user: "u", address: "host.invalid", keyPath: "/dev/null", homeDir: root }) as any, scopeFor: () => undefined, isProjectRoot: async () => true, home: root };
  const ask = (op: "pull" | "status", seed_tree?: string) => handleSyncRequest({ op, conversation_id: "c1", host_device_id: "d", remote_cwd: hostDir, local_root: laptopRepo, seed_tree }, deps);
  for (const d of [laptopRepo, hostDir]) { put(d, LOOSE, "both\n"); put(d, TRACKED, "both, edited\n"); }
  // The start as an older version recorded it, with the files inside.
  const seed = (await runSide<SnapshotResult>({ op: "snapshot", cwd: laptopRepo, commit: true })).tree;
  put(laptopRepo, LOOSE, "laptop\n");
  fs.rmSync(path.join(laptopRepo, TRACKED));
  put(laptopRepo, "a.txt", "laptop\n");
  expect((await ask("status", seed)).lines.join("\n")).not.toMatch(/(changed|removed|deleted|only)[^\n]*\.env/);
  for (const s of [seed, undefined]) {
    const r = await ask("pull", s);
    expect(r.lines.filter((l) => l.includes("←"))).toEqual(s ? ["  ← a.txt"] : []);
    expect(r.conflicts ?? []).toEqual([]);
    expect([read(hostDir, LOOSE), read(hostDir, TRACKED), read(hostDir, "a.txt")]).toEqual(["both\n", "both, edited\n", "laptop\n"]);
  }
});
