// End to end (ct-116871): a run placed on another machine takes the fixes its session sends back with
// `cast flow refreeze`. Real git: an origin, the session's checkout and the run's machine. Each refreeze is a new commit
// on the checkout's HEAD, force-pushed over the last, so the run's frozen commit is never under it.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { freezeSessionChange, refreezeSessionChange, snapshotRunTree } from "./flowChange";
import { readFrozenChange, writePlacedChange } from "./flowChangeFile";
import { runLiveVia, type RunLive } from "./liveRuns";
import { lineRunsRoot } from "./runDirs";
import { preparePlacedChange, pushChangeBranch, refreezePlacedChange, type CastRun } from "./placedChange";
import { noteRebase } from "./rebaseRecord";
import { ENV, freshState, git, sandbox, tool, transcript, useSandbox, write } from "./carry.testkit";

useSandbox();

describe("a placed run's refreeze", () => {
  /** A session's change to a.txt frozen in `laptop`, and a run of it started on `box`, whose worktree is `tree`. */
  async function placedWorld(name: string, only?: string[]) {
    freshState();
    const origin = path.join(sandbox, `${name}-origin.git`);
    const laptop = path.join(sandbox, `${name}-laptop`);
    const box = path.join(sandbox, `${name}-box`);
    const clone = (to: string) => execFileSync("git", ["clone", "--quiet", origin, to], { env: { ...process.env, ...ENV } });
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    clone(laptop);
    write(laptop, "a.txt", "one\ntwo\nthree\n");
    write(laptop, "b.txt", "base\n");
    write(laptop, "m.txt", "base\n");
    git(laptop, "add", "-A");
    git(laptop, "commit", "-qm", "base");
    git(laptop, "push", "-q", "origin", "main");
    git(laptop, "fetch", "-q", "origin");
    clone(box);

    const conversation = `jx7${name}`.padEnd(32, "0");
    const edits: object[] = [];
    /** The session writes `text` to `file` in its checkout. */
    const edit = (file: string, text: string) => {
      edits.push(tool(laptop, "Write", { file_path: path.join(laptop, file), content: text }, 10_000 - edits.length));
      write(laptop, file, text);
      transcript(`sess-${name}`, conversation, edits);
    };
    edit("a.txt", "one\nfirst try\nthree\n");
    const slug = `change-${name}`;
    const placed = { ...(await freezeSessionChange(laptop, conversation.slice(0, 10), { branch: `codecast/${slug}`, worktree: slug, only })), conversation, pushed: true };
    expect(pushChangeBranch(laptop, placed)).toBeNull();

    const tree = path.join(sandbox, `${name}-tree`);
    const cast: CastRun = async (args) => {
      if (args[1] === "acquire" && !fs.existsSync(tree)) git(box, "worktree", "add", "-q", tree, args[4]);
      return { code: 0, out: args[1] === "path" && fs.existsSync(tree) ? tree : "{}", err: "" };
    };
    const runDir = path.join(sandbox, `${name}-run`);
    /** A run starts on the box. Its fetch is dated an hour back: checks and a review pass before any fix does. */
    const start = async () => {
      process.env.GIT_COMMITTER_DATE = new Date(Date.now() - 3_600_000).toISOString();
      try { return await preparePlacedChange(box, runDir, placed, cast, `run-${name}`); } finally { delete process.env.GIT_COMMITTER_DATE; }
    };
    const first = (await start()).tip;
    expect(first).toBe(placed.tip);
    const sendBack = async (since?: number) => (await refreezePlacedChange(laptop, placed, since)).tip;
    const onBox = () => git(box, "rev-parse", placed.branch);
    const read = (file: string) => fs.readFileSync(path.join(tree, file), "utf-8");
    /** Main moves on origin by a commit to m.txt; returns it, fetched on the box. */
    const moveMain = () => {
      const main = git(box, "commit-tree", (write(box, "m.txt", "moved\n"), git(box, "add", "m.txt"), git(box, "write-tree")), "-p", "origin/main", "-m", "main moves");
      git(box, "push", "-q", "origin", `${main}:refs/heads/main`);
      return main;
    };
    return { origin, laptop, box, tree, runDir, first, placed, branch: placed.branch, edit, start, sendBack, onBox, read, moveMain };
  }

  test("a fix to the lines the run froze replaces the frozen commit, round after round", async () => {
    const w = await placedWorld("same");
    for (const text of ["one\nfixed\nthree\n", "one\nfixed twice\nthree\n"]) {
      await snapshotRunTree(w.tree, w.runDir);
      w.edit("a.txt", text);
      const fix = await w.sendBack();
      expect(git(w.laptop, "merge-base", fix, w.first)).not.toBe(w.first);
      const { change, moved } = await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect([change.tip, moved]).toEqual([fix, true]);
      expect([w.onBox(), git(w.tree, "rev-parse", "HEAD"), readFrozenChange(w.runDir)?.tip]).toEqual([fix, fix, fix]);
      expect(w.read("a.txt")).toBe(text);
    }
  }, 180_000);

  test("lines a fix takes out of the change stay out", async () => {
    const w = await placedWorld("drop");
    w.edit("b.txt", "fix\n");
    w.edit("a.txt", "one\ntwo\nthree\n");
    const fix = await w.sendBack();
    const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
    expect(change.tip).toBe(fix);
    expect([w.read("a.txt"), w.read("b.txt")]).toEqual(["one\ntwo\nthree\n", "fix\n"]);
  }, 180_000);

  test("a file the fix adds outside --only goes in, that round and the next; one written before the brief stays out", async () => {
    const w = await placedWorld("only", ["a.txt"]);
    w.edit("m.txt", "other work\n");
    // Edits are dated ten seconds back (placedWorld), and so is the brief between these two.
    await Bun.sleep(50);
    const brief = Date.now() - 10_000;
    await Bun.sleep(50);
    w.edit("b.txt", "fix\n");
    const held = (tip: string) => ["a.txt", "b.txt", "m.txt"].map((f) => git(w.laptop, "show", `${tip}:${f}`));
    expect(held(await w.sendBack(brief))).toEqual(["one\nfirst try\nthree", "fix", "base"]);
    w.edit("a.txt", "one\nfixed\nthree\n");
    expect(held(await w.sendBack())).toEqual(["one\nfixed\nthree", "fix", "base"]);
  }, 180_000);

  test("a file no edit is known to have written joins with --add, and stays in the next round", async () => {
    const w = await placedWorld("add");
    write(w.laptop, "b.txt", "generated\n");
    const held = (tip: string) => ["a.txt", "b.txt"].map((f) => git(w.laptop, "show", `${tip}:${f}`));
    expect(held(await w.sendBack())).toEqual(["one\nfirst try\nthree", "base"]);
    const before = git(w.laptop, "rev-parse", w.branch);
    await expect(refreezePlacedChange(w.laptop, w.placed, undefined, undefined, ["m.txt"])).rejects.toThrow("m.txt has no uncommitted change");
    expect(git(w.laptop, "rev-parse", w.branch)).toBe(before);
    expect(held((await refreezePlacedChange(w.laptop, w.placed, undefined, undefined, ["b.txt"])).tip)).toEqual(["one\nfirst try\nthree", "generated"]);
    w.edit("a.txt", "one\nfixed\nthree\n");
    expect(held(await w.sendBack())).toEqual(["one\nfixed\nthree", "generated"]);
  }, 180_000);

  test("a file named with --add that is an old copy of newer work is held, and the newer work survives", async () => {
    const w = await placedWorld("stale");
    write(w.laptop, "b.txt", "newer\n");
    git(w.laptop, "commit", "-qm", "newer b", "--", "b.txt");
    git(w.laptop, "push", "-q", "origin", "HEAD:main");
    git(w.laptop, "fetch", "-q", "origin");
    write(w.laptop, "b.txt", "base\n");
    const old = Date.now() / 1000 - 3 * 86_400;
    fs.utimesSync(path.join(w.laptop, "b.txt"), old, old);
    const sent = await refreezePlacedChange(w.laptop, w.placed, undefined, undefined, ["b.txt"]);
    expect(sent.held.map((h) => h.path)).toEqual(["b.txt"]);
    expect(git(w.laptop, "show", `${sent.tip}:b.txt`)).toBe("newer");
  }, 180_000);

  test("work made in the run's worktree since the freeze, committed or not, goes on top of the fix and of the next one", async () => {
    const w = await placedWorld("carry");
    await snapshotRunTree(w.tree, w.runDir);
    write(w.tree, "b.txt", "committed in the worktree\n");
    git(w.tree, "commit", "-qam", "b, in the worktree");
    write(w.tree, "c.txt", "left in the worktree\n");
    for (const text of ["one\nfixed\nthree\n", "one\nfixed twice\nthree\n"]) {
      w.edit("a.txt", text);
      const fix = await w.sendBack();
      const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect(git(w.box, "rev-list", "--count", `${fix}..${change.tip}`)).toBe("2");
      expect(["a.txt", "b.txt", "c.txt"].map(w.read)).toEqual([text, "committed in the worktree\n", "left in the worktree\n"]);
      await snapshotRunTree(w.tree, w.runDir);
    }
  }, 180_000);

  test("work in the run's worktree that conflicts with the fix stops the run, and nothing of either is lost", async () => {
    const w = await placedWorld("clash");
    await snapshotRunTree(w.tree, w.runDir);
    write(w.tree, "a.txt", "one\nfixed in the worktree\nthree\n");
    w.edit("a.txt", "one\nfixed in the checkout\nthree\n");
    const fix = await w.sendBack();
    // The worktree's edit is what conflicts, not the frozen commit.
    await expect(refreezeSessionChange(w.box, w.runDir, w.tree)).rejects.toThrow(/"Edits left uncommitted in the run's worktree" conflicts with/);
    expect(w.read("a.txt")).toBe("one\nfixed in the worktree\nthree\n");
    expect([w.onBox(), readFrozenChange(w.runDir)?.tip, git(w.origin, "rev-parse", w.branch)]).toEqual([w.first, w.first, fix]);
    // A new run never resets that edit away; once it is cleared, it starts from the fix.
    await expect(w.start()).rejects.toThrow(/holds uncommitted work/);
    expect(w.read("a.txt")).toBe("one\nfixed in the worktree\nthree\n");
    git(w.tree, "checkout", "-q", "--", "a.txt");
    expect((await w.start()).tip).toBe(fix);
  }, 180_000);

  test("a new run starts after a stop that left the frozen commit on the branch, though the stopped run fetched the fix", async () => {
    const w = await placedWorld("again");
    w.edit("a.txt", "one\nfixed\nthree\n");
    await w.sendBack();
    // The stopped run's refreeze had fetched the first fix; the new run freezes and pushes once more.
    git(w.box, "fetch", "-q", "origin");
    w.edit("a.txt", "one\nfixed twice\nthree\n");
    const next = await w.sendBack();
    expect(w.onBox()).toBe(w.first);
    expect((await w.start()).tip).toBe(next);
    expect([git(w.tree, "rev-parse", "HEAD"), w.read("a.txt")]).toEqual([next, "one\nfixed twice\nthree\n"]);
  }, 180_000);

  test("a file the session's other placed run froze stays out of the fix while that run lives, and is said", async () => {
    const w = await placedWorld("two", ["a.txt"]);
    // Edits are dated ten seconds back (placedWorld), and so is the brief before these two.
    const brief = Date.now() - 10_000;
    await Bun.sleep(50);
    w.edit("b.txt", "half done\n");
    w.edit("a.txt", "one\nfixed\nthree\n");
    const other = path.join(lineRunsRoot(w.laptop), "change-other");
    const held = { ...w.placed, branch: "codecast/change-other", worktree: "change-other", only: ["b.txt"], paths: ["b.txt"] };
    const sendBack = (live?: RunLive) => refreezePlacedChange(w.laptop, w.placed, brief, live);
    const b = (tip: string) => git(w.laptop, "show", `${tip}:b.txt`);

    // Placed a moment ago, its run not known yet.
    writePlacedChange(other, held);
    const early = await sendBack();
    expect([early.paths, b(early.tip)]).toEqual([["a.txt"], "base"]);
    expect(early.held).toEqual([{ path: "b.txt", why: "another live run change-other of this session froze it, so it ships there" }]);

    writePlacedChange(other, { ...held, run: "run-b" });
    const asked: string[] = [];
    const during = await sendBack(async (id) => { asked.push(id); return true; });
    expect([during.paths, asked]).toEqual([["a.txt"], ["run-b"]]);
    // The server not answering is no sign that it ended.
    expect((await sendBack(runLiveVia(async () => { throw new Error("offline"); }))).paths).toEqual(["a.txt"]);

    const after = await sendBack(runLiveVia(async () => ({ runs: [{ status: "completed" }] })));
    expect([after.paths, b(after.tip)]).toEqual([["a.txt", "b.txt"], "half done"]);
  }, 180_000);

  test("a fix main already holds is refused with why, and the branch stays as it was", async () => {
    const w = await placedWorld("landed");
    w.edit("a.txt", "one\nfixed\nthree\n");
    git(w.laptop, "commit", "-qam", "the fix, on main");
    git(w.laptop, "push", "-q", "origin", "main");
    git(w.laptop, "fetch", "-q", "origin");
    const main = git(w.laptop, "rev-parse", "origin/main");
    await expect(w.sendBack()).rejects.toThrow(`already on main at ${main.slice(0, 10)}, so nothing was sent`);
    expect(git(w.origin, "rev-parse", w.branch)).toBe(w.first);
  }, 180_000);

  describe("in a worktree the run itself rebased onto main", () => {
    async function rebase(w: Awaited<ReturnType<typeof placedWorld>>) {
      const from = git(w.tree, "rev-parse", "HEAD");
      git(w.tree, "rebase", "-q", w.moveMain());
      const rebased = git(w.tree, "rev-parse", "HEAD");
      expect(rebased).not.toBe(from);
      noteRebase(w.runDir, { from, to: rebased });
      await snapshotRunTree(w.tree, w.runDir);
      return rebased;
    }
    async function rebasedWorld(name: string) {
      const w = await placedWorld(name);
      return { ...w, rebased: await rebase(w) };
    }

    test("the fix replaces the rebased copy", async () => {
      const w = await rebasedWorld("reb");
      w.edit("a.txt", "one\nfixed\nthree\n");
      const fix = await w.sendBack();
      const { change, moved } = await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect([change.tip, moved, w.read("a.txt")]).toEqual([fix, true, "one\nfixed\nthree\n"]);
    }, 180_000);

    test("what was made on top of the rebase goes on the fix", async () => {
      const w = await rebasedWorld("rebtop");
      write(w.tree, "b.txt", "committed in the worktree\n");
      git(w.tree, "commit", "-qam", "b, in the worktree");
      write(w.tree, "c.txt", "left in the worktree\n");
      w.edit("a.txt", "one\nfixed\nthree\n");
      const fix = await w.sendBack();
      const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect(git(w.box, "rev-list", "--count", `${fix}..${change.tip}`)).toBe("2");
      expect(["a.txt", "b.txt", "c.txt"].map(w.read)).toEqual(["one\nfixed\nthree\n", "committed in the worktree\n", "left in the worktree\n"]);
    }, 180_000);

    test("work an earlier round carried stays in the change, under what was made since", async () => {
      const w = await placedWorld("rebcarry");
      await snapshotRunTree(w.tree, w.runDir);
      write(w.tree, "b.txt", "carried in round one\n");
      git(w.tree, "commit", "-qam", "b, in the worktree");
      w.edit("a.txt", "one\nfixed\nthree\n");
      await w.sendBack();
      await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect(w.read("b.txt")).toBe("carried in round one\n");
      // The rebase stays here: origin never held the carried commit.
      await rebase(w);
      write(w.tree, "c.txt", "left after the rebase\n");
      w.edit("a.txt", "one\nfixed twice\nthree\n");
      const fix = await w.sendBack();
      const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect(git(w.box, "rev-list", "--count", `${fix}..${change.tip}`)).toBe("2");
      expect(["a.txt", "b.txt", "c.txt"].map(w.read)).toEqual(["one\nfixed twice\nthree\n", "carried in round one\n", "left after the rebase\n"]);
      expect([w.onBox(), readFrozenChange(w.runDir)?.tip]).toEqual([change.tip, change.tip]);
    }, 180_000);

    for (const pushed of [true, false]) {
      for (const committed of [true, false]) {
        test(`an edit to a line main changed, ${committed ? "committed" : "left uncommitted"} on a rebase ${pushed ? "" : "never "}pushed, goes on a fix cut on that main`, async () => {
          const w = await rebasedWorld(`cut${Number(pushed)}${Number(committed)}`);
          if (pushed) git(w.tree, "push", "-q", "--force", "origin", `HEAD:refs/heads/${w.branch}`);
          write(w.tree, "m.txt", "suits the new main\n");
          if (committed) git(w.tree, "commit", "-qam", "adapt");
          git(w.laptop, "pull", "-q", "--autostash", "--rebase", "origin", "main");
          w.edit("a.txt", "one\nfixed\nthree\n");
          const fix = await w.sendBack();
          expect(git(w.laptop, "show", `${fix}:m.txt`)).toBe("moved");
          const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
          expect(git(w.box, "rev-parse", `${change.tip}^`)).toBe(fix);
          expect(["a.txt", "m.txt"].map(w.read)).toEqual(["one\nfixed\nthree\n", "suits the new main\n"]);
        }, 180_000);
      }
    }

    describe("and pushed", () => {
      /** The run's rebase is on origin's branch too, as the PR and Merge stations push it. `m.txt` is what main moved. */
      async function pushedWorld(name: string) {
        const w = await rebasedWorld(name);
        git(w.tree, "push", "-q", "--force", "origin", `HEAD:refs/heads/${w.branch}`);
        /** The session's fix to a.txt, pushed on the rebase from another checkout. */
        const pushFix = () => {
          git(w.laptop, "fetch", "-q", "origin", w.branch);
          const there = path.join(sandbox, `${name}-there`);
          git(w.laptop, "worktree", "add", "-q", "--detach", there, "FETCH_HEAD");
          write(there, "a.txt", "one\nfixed\nthree\n");
          git(there, "commit", "-qam", "the fix");
          git(there, "push", "-q", "origin", `HEAD:refs/heads/${w.branch}`);
          return git(there, "rev-parse", "HEAD");
        };
        return { ...w, pushFix };
      }

      test("a fix to a line main changed, committed in the worktree and pushed, is the change", async () => {
        const w = await pushedWorld("pushown");
        write(w.tree, "m.txt", "suits the new main\n");
        git(w.tree, "commit", "-qam", "adapt");
        git(w.tree, "push", "-q", "origin", `HEAD:refs/heads/${w.branch}`);
        const adapted = git(w.tree, "rev-parse", "HEAD");
        const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
        expect([change.tip, w.onBox(), w.read("m.txt")]).toEqual([adapted, adapted, "suits the new main\n"]);
      }, 180_000);

      for (const committed of [false, true]) {
        test(`an edit to a line main changed, ${committed ? "committed" : "left uncommitted"} in the worktree, goes on a fix pushed from elsewhere`, async () => {
          const w = await pushedWorld(committed ? "pushcom" : "pushun");
          write(w.tree, "m.txt", "suits the new main\n");
          if (committed) git(w.tree, "commit", "-qam", "adapt");
          const fix = w.pushFix();
          const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
          expect(git(w.box, "rev-parse", `${change.tip}^`)).toBe(fix);
          expect(["a.txt", "m.txt"].map(w.read)).toEqual(["one\nfixed\nthree\n", "suits the new main\n"]);
        }, 180_000);
      }

      for (const how of ["dropped", "amended"]) {
        test(`a pushed commit ${how} by a force-push from elsewhere is taken as origin has it now`, async () => {
          const w = await pushedWorld(`push${how}`);
          write(w.tree, "b.txt", "v1\n");
          git(w.tree, "commit", "-qam", "b v1");
          git(w.tree, "push", "-q", "origin", `HEAD:refs/heads/${w.branch}`);
          write(w.tree, "c.txt", "left in the worktree\n");
          const there = path.join(sandbox, `push${how}-elsewhere`);
          git(w.laptop, "fetch", "-q", "origin", w.branch);
          git(w.laptop, "worktree", "add", "-q", "--detach", there, "FETCH_HEAD^");
          write(there, "a.txt", "one\nfixed\nthree\n");
          if (how === "amended") write(there, "b.txt", "v2\n");
          git(there, "commit", "-qam", "rewritten");
          git(there, "push", "-q", "--force", "origin", `HEAD:refs/heads/${w.branch}`);
          const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
          expect(git(w.box, "rev-parse", `${change.tip}^`)).toBe(git(there, "rev-parse", "HEAD"));
          expect(["a.txt", "b.txt", "c.txt"].map(w.read)).toEqual(["one\nfixed\nthree\n", how === "amended" ? "v2\n" : "base\n", "left in the worktree\n"]);
        }, 180_000);
      }

      test("a pushed commit the session then drops in the worktree stays dropped", async () => {
        const w = await pushedWorld("pushdrop");
        write(w.tree, "b.txt", "dropped later\n");
        git(w.tree, "commit", "-qam", "dropped later");
        git(w.tree, "push", "-q", "origin", `HEAD:refs/heads/${w.branch}`);
        git(w.tree, "reset", "-q", "--hard", w.rebased);
        const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
        expect([change.tip, w.read("b.txt")]).toEqual([w.rebased, "base\n"]);
      }, 180_000);
    });

    test("it stays as it is when the session sends nothing back", async () => {
      const w = await rebasedWorld("rebnone");
      const { change } = await refreezeSessionChange(w.box, w.runDir, w.tree);
      expect([change.tip, w.onBox()]).toEqual([w.rebased, w.rebased]);
    }, 180_000);
  });
});
