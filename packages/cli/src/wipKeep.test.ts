// In a held repository a session's snapshot ref moves on and what it would drop keeps a name. Real git, a bare origin.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir";
import { ownReservationIs } from "./test-helpers/ownReservation";
import { fetchWipRef, keptWipRef, WIP_KEPT_PREFIX, type WipPush } from "./wipKeep";
import { orphanWipPushes } from "./wipPush";
import { createWipSnapshot, pushWipSnapshot, WIP_REF_PREFIX, wipRef } from "./wipSnapshot";

setDefaultTimeout(60_000);
let dir: string, cwd: string, origin: string, state: IsolatedCodecastDir, savedPath: string | undefined;
const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const there = () => Object.fromEntries(git(origin, "for-each-ref", "--format=%(refname) %(objectname)", "refs/codecast").split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]));
const write = (text: string) => fs.writeFileSync(path.join(cwd, "work.txt"), text);
const snap = async (text: string) => { write(text); return (await createWipSnapshot(cwd))!.sha; };
/** A snapshot with `parent` behind it, as the turn snapshots chain. */
const onto = async (text: string, parent: string) => { write(text); return git(cwd, "commit-tree", "-m", "chained", "-p", parent, `${(await createWipSnapshot(cwd))!.tree}`); };
const push = (sha: string, ids = ["s1"]): Promise<WipPush> => pushWipSnapshot(cwd, { remote: "origin", conversationIds: ids, sha });
const hold = () => ownReservationIs("records, until further notice");
/** A commit only origin has. */
const elsewhere = (ref: string, message = "elsewhere") => { const oid = git(origin, "commit-tree", "-m", message, "main^{tree}"); git(origin, "update-ref", ref, oid); return oid; };
/** Run `script` before a git command whose arguments match; it sees $N, how often that happened. */
const around = (match: string, script: string) => {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${match} "*) echo x >> ${dir}/calls; N=$(wc -l < ${dir}/calls | tr -d ' '); ${script} ;; esac\nexec ${Bun.which("git", { PATH: savedPath })} "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
};

beforeEach(() => {
  state = isolateCodecastDir();
  ownReservationIs(null);
  savedPath = process.env.PATH;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wip-keep-"));
  cwd = path.join(dir, "work");
  origin = path.join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  git(origin, "config", "user.email", "t@t");
  git(origin, "config", "user.name", "t");
  write("base");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "remote", "add", "origin", origin);
  git(cwd, "push", "-q", "origin", "main");
});
afterEach(() => {
  process.env.PATH = savedPath;
  state.restore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("pushing a snapshot from a held repository", () => {
  test("a chain that goes on only moves the ref", async () => {
    hold();
    const one = await snap("one");
    expect(await push(one)).toEqual({ ok: true });
    const two = await onto("two", one);
    expect(await push(two)).toEqual({ ok: true });
    expect(await push(two)).toEqual({ ok: true });
    expect(there()).toEqual({ [wipRef("s1")]: two });
  });

  test("a chain that starts anew names the one before, held by label, by a reservation never read, by list or by a list that cannot be read", async () => {
    const list = path.join(process.env.CODECAST_DIR!, "host-trees.json");
    const shas = [await snap("zero")];
    await push(shas[0]);
    for (const [i, held] of [hold, () => ownReservationIs("unread"), () => fs.writeFileSync(list, JSON.stringify({ hold: { paths: [cwd] } })), () => fs.writeFileSync(list, "{ not json")].entries()) {
      ownReservationIs(null);
      held();
      shas.push(await snap(`text ${i}`));
      expect(await push(shas.at(-1)!)).toEqual({ ok: true });
    }
    expect(there()).toEqual({ [wipRef("s1")]: shas.at(-1)!, ...Object.fromEntries(shas.slice(0, -1).map((s) => [keptWipRef("s1", s), s])) });
  });

  test("an amended and a reset commit stay reachable at origin through the kept name", async () => {
    hold();
    for (const undo of [["commit", "-q", "--amend", "-m", "amended"], ["reset", "-q", "--hard", "HEAD^"]]) {
      write(`committed before ${undo[0]}`);
      git(cwd, "commit", "-qam", "work");
      const [work, before] = [git(cwd, "rev-parse", "HEAD"), await snap(`unsaved before ${undo[0]}`)];
      await push(before);
      git(cwd, "checkout", "-q", "--", ".");
      git(cwd, ...undo);
      const after = await snap(`unsaved after ${undo[0]}`);
      expect(await push(after)).toEqual({ ok: true });
      expect(there()).toMatchObject({ [wipRef("s1")]: after, [keptWipRef("s1", before)]: before });
      expect(git(origin, "merge-base", "--is-ancestor", work, keptWipRef("s1", before))).toBe("");
      git(cwd, "checkout", "-q", "--", ".");
    }
  });

  test("two sessions in one checkout: each keeps what its own ref held", async () => {
    hold();
    const [a, b] = [await snap("a"), await snap("b")];
    await push(a, ["s1"]);
    await push(b, ["s2"]);
    const next = await onto("next", b);
    expect(await push(next, ["s1", "s2", "s3"])).toEqual({ ok: true });
    expect(there()).toEqual({ [wipRef("s1")]: next, [wipRef("s2")]: next, [wipRef("s3")]: next, [keptWipRef("s1", a)]: a });
  });

  test("a snapshot origin holds that is not here: its ref stays, the new one goes out beside it, and the other session's moves", async () => {
    hold();
    const theirs = elsewhere(wipRef("s1"));
    const mine = await snap("mine");
    expect(await push(mine, ["s1", "s2"])).toEqual({ ok: true, aside: expect.stringContaining("not on this machine") });
    expect(there()).toEqual({ [wipRef("s1")]: theirs, [wipRef("s2")]: mine, [keptWipRef("s1", mine)]: mine });
  });

  test("the ref moves between the question and the push: asked again, and both snapshots before it are kept", async () => {
    hold();
    const [one, two, three] = [await snap("one"), await snap("two"), await snap("three")];
    await push(one);
    git(cwd, "push", "-q", "origin", `${two}:refs/heads/other`);
    around("push", `[ $N = 1 ] && command git -C ${origin} update-ref ${wipRef("s1")} ${two}`);
    expect(await push(three)).toEqual({ ok: true });
    expect(there()).toEqual({ [wipRef("s1")]: three, [keptWipRef("s1", two)]: two });
    // `one` was dropped by whoever moved the ref, before this push; nothing of ours named it, as the push went whole or not at all.
  });

  test("a ref that never stops moving is left alone, and the new snapshot goes out beside it", async () => {
    hold();
    await push(await snap("one"));
    around("--atomic", `oid=$(command git -C ${origin} commit-tree -m "move $N" "main^{tree}"); command git -C ${origin} update-ref ${wipRef("s1")} $oid; command git -C ${cwd} fetch -q origin ${wipRef("s1")}`);
    const mine = await snap("mine");
    expect(await push(mine)).toEqual({ ok: true, aside: "the ref kept moving" });
    expect(there()[wipRef("s1")]).not.toBe(mine);
    expect(there()[keptWipRef("s1", mine)]).toBe(mine);
  });

  test("an origin that does not say what it holds: the ref stays and the new snapshot is not lost", async () => {
    hold();
    const one = await snap("one");
    await push(one);
    around("ls-remote", "exit 128");
    const two = await snap("two");
    expect(await push(two)).toEqual({ ok: true, aside: "origin did not say what it holds" });
    expect(there()).toEqual({ [wipRef("s1")]: one, [keptWipRef("s1", two)]: two });
  });

  test("an origin that refuses the move takes the new snapshot beside it", async () => {
    hold();
    const one = await snap("one");
    await push(one);
    fs.writeFileSync(path.join(origin, "hooks", "update"), `#!/bin/sh\ncase "$1" in ${WIP_REF_PREFIX}/*) exit 1;; esac\n`, { mode: 0o755 });
    const two = await snap("two");
    expect(await push(two)).toEqual({ ok: true, aside: expect.stringContaining("did not take the move") });
    expect(there()).toEqual({ [wipRef("s1")]: one, [keptWipRef("s1", two)]: two });
  });

  test("an origin that is gone is a failure, tried again later", async () => {
    hold();
    fs.renameSync(origin, `${origin}.away`);
    expect(await push(await snap("one"))).toMatchObject({ ok: false });
  });

  test("not held: the ref moves as before and nothing gets a name", async () => {
    await push(await snap("one"));
    const two = await snap("two");
    expect(await push(two)).toEqual({ ok: true });
    expect(there()).toEqual({ [wipRef("s1")]: two });
  });
});

test("fetching a snapshot names the one it would drop here, only where the repository is held", async () => {
  const local = () => git(cwd, "for-each-ref", "--format=%(refname) %(objectname)", WIP_REF_PREFIX, WIP_KEPT_PREFIX).split("\n");
  const one = await snap("one");
  git(cwd, "update-ref", wipRef("s1"), one);
  const two = elsewhere(wipRef("s1"));
  hold();
  await fetchWipRef(cwd, "origin", "s1");
  expect(local()).toEqual([`${keptWipRef("s1", one)} ${one}`, `${wipRef("s1")} ${two}`].sort());
  await fetchWipRef(cwd, "origin", "s1");
  expect(local()).toHaveLength(2);
  ownReservationIs(null);
  const three = elsewhere(wipRef("s1"), "later");
  await fetchWipRef(cwd, "origin", "s1");
  expect(local()).toEqual([`${keptWipRef("s1", one)} ${one}`, `${wipRef("s1")} ${three}`].sort());
});

test("a kept name is outside every session's live ref, and a push of one left by a dead daemon is still ended", () => {
  expect(WIP_KEPT_PREFIX.startsWith(`${WIP_REF_PREFIX}/`)).toBe(false);
  const sha = "a".repeat(40);
  const row = (command: string) => ({ pid: 9, ppid: 1, uid: 7, command }) as any;
  expect(orphanWipPushes([row(`git -C /x push --no-follow-tags origin ${sha}:${keptWipRef("s1", sha)}`), row(`git -C /x push origin ${sha}:refs/heads/main`)], 7)).toHaveLength(1);
});
