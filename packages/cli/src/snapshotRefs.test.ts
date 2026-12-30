import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SENT_REFS } from "./remote/leaveBehind.js";
import { refsFingerprint } from "./repoMirror.js";
import { HEAD_REF_PREFIX, REPLACED_REF_PREFIX, fetchWipRef, holdExistingHeads } from "./snapshotRefs.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { ownReservationIs } from "./test-helpers/ownReservation.js";
import { CHAIN_DEPTH_CAP, createTurnSnapshot, listChain, snapshotStateDir, snapshotToPush } from "./treeSnapshot.js";
import { pushWipSnapshot, wipRef } from "./wipSnapshot.js";

// Real git per test, several commands each: past the 5s default on a loaded machine.
setDefaultTimeout(180_000);

let state: IsolatedCodecastDir;
beforeEach(() => {
  state = isolateCodecastDir();
  ownReservationIs(null); // not held: wipKeep.test.ts has the held side
});
const tmps: string[] = [];
function tmpdir(name: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `snaprefs-${name}-`)));
  tmps.push(d);
  return d;
}
afterEach(() => {
  state.restore();
  while (tmps.length) {
    try { fs.rmSync(tmps.pop()!, { recursive: true, force: true }); } catch {}
  }
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const lines = (text: string) => text.split("\n").filter(Boolean);
const write = (cwd: string, name: string, text: string) => fs.writeFileSync(path.join(cwd, name), text);

function repo(at = tmpdir("src")): { cwd: string; bare: string } {
  const bare = path.join(tmpdir("remote"), "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  fs.mkdirSync(at, { recursive: true });
  git(at, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@t.t"], ["user.name", "t"], ["gc.auto", "0"]]) git(at, "config", k!, v!);
  write(at, ".gitignore", ".env\n");
  write(at, "a.txt", "0\n");
  git(at, "add", "-A");
  git(at, "commit", "-qm", "base");
  git(at, "remote", "add", "origin", bare);
  git(at, "push", "-q", "origin", "HEAD:refs/heads/main");
  return { cwd: at, bare };
}

/** Ref to commit, of every ref codecast keeps over a chain here. */
const kept = (cwd: string) => Object.fromEntries(lines(git(cwd, "for-each-ref", "--format=%(refname) %(objectname)", HEAD_REF_PREFIX, REPLACED_REF_PREFIX)).map((l) => l.split(" ") as [string, string]));
const CHECKOUT = `${HEAD_REF_PREFIX}checkout`;
const replaced = (...shas: string[]) => Object.fromEntries(shas.map((s) => [`${REPLACED_REF_PREFIX}${s}`, s]));
const snap = async (cwd: string, text: string, opts: Parameters<typeof createTurnSnapshot>[1] = {}) => {
  write(cwd, "a.txt", text);
  return (await createTurnSnapshot(cwd, opts))!;
};
const headFile = async (cwd: string) => path.join((await snapshotStateDir(cwd))!, "wip.head");
/** As an older version left it: the head file alone, no ref. */
const dropRefs = (cwd: string) => { for (const ref of Object.keys(kept(cwd))) git(cwd, "update-ref", "-d", ref); };
const loseObject = (cwd: string, sha: string) => fs.rmSync(path.join(cwd, ".git", "objects", sha.slice(0, 2), sha.slice(2)));

describe("a snapshot chain is held by refs", () => {
  test("the present chain and two replaced in a row are whole after git gc --prune=now, and nothing sends them", async () => {
    const { cwd, bare } = repo();
    const tips: string[] = [];
    const send = async (sha: string) => expect((await pushWipSnapshot(cwd, { remote: "origin", conversationIds: ["conv"], sha })).ok).toBe(true);
    for (const name of ["one.local", "two.local"]) {
      write(cwd, name, `${name}\n`);
      await createTurnSnapshot(cwd);
      fs.appendFileSync(path.join(cwd, ".gitignore"), `${name}\n`);
      const tip = (await createTurnSnapshot(cwd))!;
      expect(kept(cwd)).toEqual({ [CHECKOUT]: tip.sha, ...replaced(...tips) });
      const out = (await snapshotToPush(cwd, tip))!;
      expect(out.sha).not.toBe(tip.sha);
      tips.push(tip.sha);
      await send(out.sha);
    }
    const before = await refsFingerprint(cwd);
    const present = await snap(cwd, "1\n");
    await send(present.sha);
    expect(kept(cwd)).toEqual({ [CHECKOUT]: present.sha, ...replaced(...tips) });
    // The repository's listing for the web does not go out again for a snapshot.
    expect(await refsFingerprint(cwd)).toBe(before);

    git(cwd, "gc", "-q", "--prune=now");
    expect((await listChain(cwd, present.sha)).length).toBe(2);
    for (const [i, tip] of tips.entries()) {
      expect((await listChain(cwd, tip)).length).toBeGreaterThan(1);
      expect(git(cwd, "show", `${tip}^2:${["one.local", "two.local"][i]}`)).toBe(["one.local", "two.local"][i]!);
    }
    git(cwd, "fsck", "--connectivity-only");

    git(cwd, "push", "-q", "--all", "origin");
    git(cwd, "push", "-q", "--tags", "origin");
    expect(lines(git(bare, "for-each-ref", "--format=%(refname)"))).toEqual(["refs/codecast/wip/conv", "refs/heads/main"]);
    const sent = lines(git(bare, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"));
    for (const tip of tips) expect(sent).not.toContain(tip);
    // The bundle a session's move to another machine sends.
    const bundle = path.join(tmpdir("bundle"), "b");
    git(cwd, "bundle", "create", "-q", bundle, ...SENT_REFS);
    expect(git(cwd, "bundle", "list-heads", bundle)).not.toContain("refs/codecast");
  });

  test("each worktree holds its own; one made again under an old name leaves the old chain kept", async () => {
    const { cwd } = repo();
    const main = await snap(cwd, "main\n");
    const tree = path.join(tmpdir("trees"), "w1");
    git(cwd, "worktree", "add", "-q", "-b", "w1", tree);
    const first = await snap(tree, "first\n");
    const ref = `${HEAD_REF_PREFIX}worktrees/w1`;
    expect(kept(cwd)).toEqual({ [CHECKOUT]: main.sha, [ref]: first.sha });
    git(cwd, "worktree", "remove", "--force", tree);
    expect(kept(cwd)).toEqual({ [CHECKOUT]: main.sha, [ref]: first.sha });
    git(cwd, "worktree", "add", "-q", "-b", "again", tree);
    const second = await snap(tree, "second\n");
    expect(kept(cwd)).toEqual({ [CHECKOUT]: main.sha, [ref]: second.sha, ...replaced(first.sha) });
  });

  test("a chain at the depth cap keeps its tip, and grows on while git cannot write the ref", async () => {
    const { cwd } = repo();
    const full = async (text: string) => {
      const s = await snap(cwd, text);
      fs.writeFileSync(await headFile(cwd), `${s.sha} ${s.tree} ${CHAIN_DEPTH_CAP}\n`);
      return s;
    };
    const one = await full("1\n");
    // A git killed mid-write leaves the ref's lock behind.
    fs.mkdirSync(path.join(cwd, ".git", REPLACED_REF_PREFIX), { recursive: true });
    write(path.join(cwd, ".git", REPLACED_REF_PREFIX), `${one.sha}.lock`, "");
    await expect(snap(cwd, "2\n", { restart: true })).rejects.toThrow();
    const two = await snap(cwd, "2\n");
    expect([two.prev, two.depth]).toEqual([one.sha, CHAIN_DEPTH_CAP + 1]);
    const three = await snap(cwd, "3\n");
    expect([three.prev, three.depth]).toEqual([undefined, 1]);
    expect(kept(cwd)).toEqual({ [CHECKOUT]: three.sha, ...replaced(two.sha) });
  });

  test("a chain whose newest snapshot is gone begins anew with one line for the log", async () => {
    const { cwd } = repo();
    const gone = await snap(cwd, "1\n");
    dropRefs(cwd);
    loseObject(cwd, gone.sha);
    const next = await snap(cwd, "2\n");
    expect([next.prev, next.depth]).toEqual([undefined, 1]);
    expect(next.notes).toEqual(["its last snapshot is gone from git; a new chain begins"]);
    expect((await snap(cwd, "3\n")).notes).toEqual([]);
    expect(Object.keys(kept(cwd))).toEqual([CHECKOUT]);
  });

  for (const lost of ["sha", "tree"] as const) test(`a chain with a ${lost === "sha" ? "commit" : "file listing"} missing in the middle gets no ref and one line, and git goes on working`, async () => {
    const { cwd } = repo();
    const one = await snap(cwd, "1\n");
    const two = await snap(cwd, "2\n");
    dropRefs(cwd);
    loseObject(cwd, one[lost]);
    const three = await snap(cwd, "3\n");
    expect(three.prev).toBe(two.sha);
    expect(three.notes).toEqual(["part of the snapshot chain is gone from git, so it gets no ref"]);
    const four = await snap(cwd, "4\n");
    expect([four.prev, four.notes]).toEqual([three.sha, []]);
    expect((await createTurnSnapshot(cwd))!.notes).toEqual([]);
    const fresh = await snap(cwd, "5\n", { restart: true });
    expect(fresh.notes).toHaveLength(1);
    expect(kept(cwd)).toEqual({ [CHECKOUT]: fresh.sha });
    git(cwd, "gc", "-q");
    git(cwd, "fetch", "-q", "origin");
    git(cwd, "repack", "-adq");
  });

  test("a ref already over a chain does not vouch for it once a piece is lost", async () => {
    const { cwd } = repo();
    const one = await snap(cwd, "1\n");
    const two = await snap(cwd, "2\n");
    expect(kept(cwd)).toEqual({ [CHECKOUT]: two.sha });
    loseObject(cwd, one.sha);
    const fresh = await snap(cwd, "3\n", { restart: true });
    expect(fresh.notes).toEqual(["part of the snapshot chain is gone from git, so it gets no ref"]);
    expect(kept(cwd)).toEqual({ [CHECKOUT]: fresh.sha });
  });

  // `mirror` alone, without a value, is true to git, as is any number but 0; of several lines the last one counts.
  const settings: [lines: string[], takes: "push" | "fetch" | null][] = [
    [["mirror = true"], "push"], [["mirror"], "push"], [["mirror = 2"], "push"], [["mirror = false", "mirror"], "push"],
    [["mirror = false"], null], [["mirror ="], null], [["mirror = 00"], null], [["mirror", "mirror = Off"], null],
    [["push = +refs/*:refs/*"], "push"], [["push = refs/codecast/*:refs/codecast/*"], "push"], [["push = refs/c*:refs/c*"], "push"], [["push = refs/codecast/wip-h*"], "push"],
    [["push = refs/heads/*:refs/heads/*"], null], [["push = refs/cc*:refs/cc*"], null],
    [["fetch = +refs/*:refs/*"], "fetch"], [["fetch = +refs/c*:refs/c*"], "fetch"],
  ];
  for (const [config, takes] of settings) test(`${takes ? "no" : "a"} ref where a remote has ${config.join(", then ")}, and git push does as expected`, async () => {
    const { cwd, bare } = repo();
    fs.appendFileSync(path.join(cwd, ".git", "config"), `[remote "origin"]\n${config.map((l) => `\t${l}\n`).join("")}`);
    const one = await snap(cwd, "1\n");
    expect(one.notes).toHaveLength(takes ? 1 : 0);
    const two = await snap(cwd, "2\n", { restart: true });
    expect(kept(cwd)).toEqual(takes ? {} : { [CHECKOUT]: two.sha, ...replaced(one.sha) });
    git(cwd, "update-ref", `${HEAD_REF_PREFIX}probe`, "HEAD");
    git(cwd, "-c", "push.default=current", "push", "-q", "origin");
    expect(lines(git(bare, "for-each-ref", "--format=%(refname)", "refs/codecast/"))).toEqual(takes === "push" ? [`${HEAD_REF_PREFIX}probe`] : []);
  });

  test("a fetched snapshot whose chain was replaced since leaves the one fetched before; one that only grew does not", async () => {
    const { cwd, bare } = repo();
    const reader = path.join(tmpdir("reader"), "clone");
    execFileSync("git", ["clone", "-q", bare, reader]);
    const fetched = async (text: string, restart: boolean) => {
      const { sha } = await snap(cwd, text, { restart });
      git(cwd, "push", "-q", "--force", "origin", `${sha}:${wipRef("conv")}`);
      await fetchWipRef(reader, "origin", "conv");
      expect(git(reader, "rev-parse", wipRef("conv"))).toBe(sha);
      return sha;
    };
    await fetched("1\n", false);
    const two = await fetched("2\n", false);
    expect(kept(reader)).toEqual({});
    const three = await fetched("3\n", true);
    const four = await fetched("4\n", true);
    expect(kept(reader)).toEqual(replaced(two, three));

    // The old tip cannot be kept (a git killed mid-write left the lock): the session's ref stays on it, and the fetch says so.
    const lock = path.join(reader, ".git", REPLACED_REF_PREFIX, `${four}.lock`);
    fs.writeFileSync(lock, "");
    const { sha: five } = await snap(cwd, "5\n", { restart: true });
    git(cwd, "push", "-q", "--force", "origin", `${five}:${wipRef("conv")}`);
    await expect(fetchWipRef(reader, "origin", "conv")).rejects.toThrow();
    expect(git(reader, "rev-parse", wipRef("conv"))).toBe(four);
    git(reader, "gc", "-q", "--prune=now");
    expect((await listChain(reader, four)).length).toBeGreaterThan(0);
    // Once it can be, the next fetch moves on and keeps it. No fetch leaves a ref of its own behind.
    fs.rmSync(lock);
    await fetchWipRef(reader, "origin", "conv");
    expect(git(reader, "rev-parse", wipRef("conv"))).toBe(five);
    expect(kept(reader)).toEqual(replaced(two, three, four));
    expect(git(reader, "for-each-ref", "refs/codecast/wip-incoming/")).toBe("");
  });

  test("two fetches of one session at once both end on the new snapshot, and the old one is kept", async () => {
    const { cwd, bare } = repo();
    const reader = path.join(tmpdir("reader"), "clone");
    execFileSync("git", ["clone", "-q", bare, reader]);
    const push = async (text: string) => {
      const { sha } = await snap(cwd, text, { restart: true });
      git(cwd, "push", "-q", "--force", "origin", `${sha}:${wipRef("conv")}`);
      return sha;
    };
    const one = await push("1\n");
    await fetchWipRef(reader, "origin", "conv");
    const two = await push("2\n");
    await Promise.all([1, 2, 3].map(() => fetchWipRef(reader, "origin", "conv")));
    expect(git(reader, "rev-parse", wipRef("conv"))).toBe(two);
    expect(kept(reader)).toEqual(replaced(one));
  });
});

describe("chains already here as the daemon starts", () => {
  test("each gets its ref without a snapshot or a look at the working files, a broken or missing one a line", async () => {
    const home = tmpdir("home");
    const whole = repo(path.join(home, "src", "whole")).cwd;
    const tree = path.join(tmpdir("trees"), "w1");
    git(whole, "worktree", "add", "-q", "-b", "w1", tree);
    const broken = repo(path.join(home, "src", "broken")).cwd;
    const missing = repo(path.join(home, "src", "missing")).cwd;
    const never = repo(path.join(home, "src", "never")).cwd;
    const a = await snap(whole, "1\n");
    const b = await snap(tree, "2\n");
    const old = await snap(broken, "1\n");
    await snap(broken, "2\n");
    const gone = await snap(missing, "1\n");
    for (const cwd of [whole, broken, missing]) dropRefs(cwd);
    loseObject(broken, old.sha);
    loseObject(missing, gone.sha);
    // Work since then: a pass that looked at the tree would find it.
    write(whole, "a.txt", "later\n");
    const heads = await Promise.all([whole, tree, broken, missing].map(async (cwd) => fs.readFileSync(await headFile(cwd), "utf8")));

    const trace = path.join(tmpdir("trace"), "t");
    process.env.GIT_TRACE2_EVENT = trace;
    const log: string[] = [];
    const pass = () => holdExistingHeads({ roots: [whole, path.join(whole, ".git"), tree, broken, missing, never, home, path.join(home, "no")], log: (l) => log.push(l), pauseMs: 0 });
    try { await pass(); } finally { delete process.env.GIT_TRACE2_EVENT; }

    expect(kept(whole)).toEqual({ [CHECKOUT]: a.sha, [`${HEAD_REF_PREFIX}worktrees/w1`]: b.sha });
    for (const cwd of [broken, missing, never]) expect(kept(cwd)).toEqual({});
    expect(log).toEqual([
      "[WIP] broken: part of the snapshot chain is gone from git, so it gets no ref",
      "[WIP] missing: its last snapshot is gone from git; the next one begins a new chain",
      "[WIP] 2 snapshot chain(s) held by a ref",
    ]);
    expect(await Promise.all([whole, tree, broken, missing].map(async (cwd) => fs.readFileSync(await headFile(cwd), "utf8")))).toEqual(heads);
    const ran = lines(fs.readFileSync(trace, "utf8")).map((l) => JSON.parse(l)).filter((e) => e.event === "cmd_name").map((e) => e.name);
    expect([...new Set(ran)].sort()).toEqual(["config", "rev-list", "rev-parse", "update-ref"]);

    // A second start finds them held and writes nothing.
    const was = kept(whole);
    await pass();
    expect(kept(whole)).toEqual(was);
  });

  test("on a machine or a repository that is kept they are only counted: no git runs, no ref is written", async () => {
    const home = tmpdir("home");
    const a = repo(path.join(home, "a")).cwd;
    const b = repo(path.join(home, "b")).cwd;
    for (const cwd of [a, b]) await snap(cwd, "1\n");
    for (const cwd of [a, b]) dropRefs(cwd);
    const was = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = tmpdir("state");
    const pass = async (hold: string) => {
      fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), hold);
      const trace = (process.env.GIT_TRACE2_EVENT = path.join(tmpdir("trace"), "t"));
      const log: string[] = [];
      try { await holdExistingHeads({ roots: [a, b], log: (l) => log.push(l), pauseMs: 0 }); } finally { delete process.env.GIT_TRACE2_EVENT; }
      return { log, ran: fs.existsSync(trace) };
    };
    try {
      const counted = (n: number) => `[WIP] ${n} snapshot chain(s) on this machine's never-touch list, left without a new ref`;
      // A list that cannot be read holds everything.
      for (const hold of [JSON.stringify({ hold: { host: "kept" } }), "{ torn"]) expect(await pass(hold)).toEqual({ log: [counted(2)], ran: false });
      expect([kept(a), kept(b)]).toEqual([{}, {}]);
      expect((await pass(JSON.stringify({ hold: { paths: [a] } }))).log).toEqual(["[WIP] 1 snapshot chain(s) held by a ref", counted(1)]);
      expect([Object.keys(kept(a)), Object.keys(kept(b))]).toEqual([[], [CHECKOUT]]);
    } finally {
      if (was === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = was;
    }
  });

  test("in a partial clone a missing snapshot is not asked for from the remote", async () => {
    const { cwd } = repo();
    for (const [k, v] of [["core.repositoryformatversion", "1"], ["extensions.partialClone", "origin"], ["remote.origin.promisor", "true"]]) git(cwd, "config", k!, v!);
    const one = await snap(cwd, "1\n");
    await snap(cwd, "2\n");
    const trace = path.join(tmpdir("trace"), "t");
    const log: string[] = [];
    const pass = async () => {
      process.env.GIT_TRACE2_EVENT = trace;
      try { await holdExistingHeads({ roots: [cwd], log: (l) => log.push(l), pauseMs: 0 }); } finally { delete process.env.GIT_TRACE2_EVENT; }
    };
    dropRefs(cwd);
    await pass();
    expect(Object.keys(kept(cwd))).toEqual([CHECKOUT]);
    // The ref's own commit gone, then one behind it.
    const sha = git(cwd, "rev-parse", CHECKOUT);
    const lost = fs.readFileSync(path.join(cwd, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
    dropRefs(cwd);
    loseObject(cwd, sha);
    await pass();
    fs.writeFileSync(path.join(cwd, ".git", "objects", sha.slice(0, 2), sha.slice(2)), lost);
    loseObject(cwd, one.sha);
    await pass();
    expect(kept(cwd)).toEqual({});
    expect(log.length).toBe(3);
    expect(fs.readFileSync(trace, "utf8")).not.toMatch(/"fetch/);
  });

  test("the daemon runs it whether snapshots are on or not", () => {
    const daemon = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const at = daemon.indexOf("holdExistingHeads({");
    const block = daemon.slice(daemon.lastIndexOf("setTimeout(", at), at);
    expect(at).toBeGreaterThan(0);
    expect(block).not.toMatch(/rewindEnabled|wip_snapshots_enabled/);
    // At the daemon's start itself, two spaces in: not inside a branch of it.
    expect(daemon.slice(0, daemon.lastIndexOf("setTimeout(", at))).toEndWith("\n  ");
  });
});
