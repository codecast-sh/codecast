// `cast flow run --task ct-N` from a session whose work on the task is already committed found no branch and fell back
// to the session's edits, which were none, so workers passed --branch by hand (ct-112973). A task named alone now runs
// on the local branch tied to it, by its own commits ahead of upstream naming it or by its name; never on a guess.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { committedTaskBranch, taskChange } from "./flowRunSubject";

let tmp: string;
let top: string;
const git = (...args: string[]) => {
  const r = spawnSync("git", ["-C", top, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const commit = (file: string, message: string) => {
  fs.writeFileSync(path.join(top, file), message);
  git("add", file);
  git("commit", "-q", "-m", message);
};
const noEdits = async () => false;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-task-branch-")));
  const origin = path.join(tmp, "origin.git");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  top = path.join(tmp, "app");
  spawnSync("git", ["init", "-q", "-b", "main", top]);
  commit("README.md", "base");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("fetch", "-q", "origin");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("a task named alone, its work already committed", () => {
  test("runs on the branch whose commits ahead of upstream name the task", async () => {
    git("checkout", "-q", "-b", "codecast/sidebar");
    commit("a.ts", "fix(web): the sidebar keeps its place (ct-4102)");
    git("checkout", "-q", "-b", "codecast/other", "main");
    commit("b.ts", "fix(web): another task (ct-41020)");
    expect(await taskChange(top, "change-ct-4102", "ct-4102", "jx7abc1", noEdits)).toEqual({ branch: "codecast/sidebar", found: "its commits ahead of origin/main name ct-4102" });
  });

  // ct-114124: the newest of two was another worker's backup branch naming the same task; five runs started on it.
  test("names every branch tied to the task when there are several and the checkout is on none, rather than take the newest", async () => {
    git("checkout", "-q", "-b", "codecast/polish-matching");
    commit("a.ts", "fix(web): matching polish (ct-4102)");
    git("checkout", "-q", "-b", "polish-backup-r5", "main");
    commit("b.ts", "wip: backup of the polish (ct-4102)");
    git("checkout", "-q", "main");
    const several = await committedTaskBranch(top, "ct-4102");
    expect(several && "several" in several ? [...several.several].sort() : several).toEqual(["codecast/polish-matching", "polish-backup-r5"]);
    git("checkout", "-q", "codecast/polish-matching");
    expect(await committedTaskBranch(top, "ct-4102")).toEqual({ branch: "codecast/polish-matching", found: "its commits ahead of origin/main name ct-4102" });
  });

  test("never takes a branch nothing ties to the task, though the checkout is on it and it is ahead", async () => {
    git("checkout", "-q", "-b", "codecast/flowtask");
    commit("a.ts", "fix(web): another task's work (ct-999)");
    expect(await committedTaskBranch(top, "ct-4102")).toBeNull();
    expect(await taskChange(top, "change-ct-4102", "ct-4102", undefined, noEdits)).toBeNull();
  });

  test("takes a branch whose name carries the task's id, while it holds commits of its own", async () => {
    git("checkout", "-q", "-b", "codecast/ct-4102-sidebar");
    expect(await committedTaskBranch(top, "ct-4102")).toBeNull();
    commit("a.ts", "fix(web): the sidebar keeps its place");
    expect(await committedTaskBranch(top, "ct-4102")).toEqual({ branch: "codecast/ct-4102-sidebar", found: "its name carries ct-4102" });
  });

  test("leaves out a branch whose task commits already landed upstream under other shas", async () => {
    git("checkout", "-q", "-b", "codecast/sidebar");
    commit("a.ts", "fix(web): the sidebar (ct-4102)");
    // The same change lands on main by rebase: a new sha, the same patch.
    git("checkout", "-q", "main");
    commit("z.ts", "someone else's change first");
    git("cherry-pick", "codecast/sidebar");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(await committedTaskBranch(top, "ct-4102")).toBeNull();
  });

  test("the session's own uncommitted edits still come first, and upstream's own branch is never the task's", async () => {
    git("checkout", "-q", "-b", "codecast/sidebar");
    commit("a.ts", "fix(web): the sidebar (ct-4102)");
    expect(await taskChange(top, "change-ct-4102", "ct-4102", "jx7abc1", async () => true)).toEqual({ session: "jx7abc1" });
    git("checkout", "-q", "main");
    git("branch", "-q", "-D", "codecast/sidebar");
    commit("c.ts", "local main (ct-4102)");
    expect(await committedTaskBranch(top, "ct-4102")).toBeNull();
    expect(await taskChange(top, "change-ct-4102", "ct-4102", "jx7abc1", noEdits)).toEqual({ session: "jx7abc1" });
  });
});
