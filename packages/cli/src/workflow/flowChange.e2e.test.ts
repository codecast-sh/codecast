// End to end (flows.md FL4): a session's change in a shared checkout, made
// partly with the Edit tool and partly through Bash (sed -i, a python
// heredoc, a cat redirect), beside another session's work, frozen into a
// commit of its own and run through a flow. Real git, fake transcripts in an
// isolated CODECAST_DIR and HOME. The worst failure here is a run that
// silently leaves out some of the session's edits.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { freezeCheckoutChange, freezeSessionChange, frozenChangeContext, NoSessionChange, previewCheckoutChange, previewSessionChange, putChangeInWorktree, refreezeSessionChange, snapshotRunTree, writeFrozenChange } from "./flowChange";
import { behindWords, readFrozenChange } from "./flowChangeFile";
import { checkEarlierTree } from "./freezeChecks";
import { acquireWorkspace } from "../workspace/lifecycle";
import { readState } from "../workspace/contract";
import { parseWorkflowSource } from "./parser";
import { lineRunDir, runSlug, runWorkflow } from "./runner";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const saved: Record<string, string | undefined> = {};
let sandbox = "";

beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-flow-e2e-")));
  for (const [k, v] of Object.entries({ ...ENV, HOME: sandbox, CODECAST_DIR: path.join(sandbox, ".codecast") })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// The base commit is an hour old, so the transcripts' writes (seconds ago) come after it.
const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: HOUR_AGO, GIT_COMMITTER_DATE: HOUR_AGO } }).replace(/\n$/, "");
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };

// Each test its own state dir: the sync ledger store is cached per path.
let worlds = 0;
const freshState = () => { process.env.CODECAST_DIR = path.join(sandbox, `.codecast-${++worlds}`); };

function transcript(sessionId: string, conversationId: string, lines: object[]) {
  const dir = path.join(sandbox, ".claude", "projects", "-sandbox");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const ledgerFile = path.join(process.env.CODECAST_DIR!, "sync-ledger.json");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, "utf-8")) : {};
  ledger[file] = { lastSyncedAt: Date.now(), lastSyncedPosition: 0, messageCount: lines.length, conversationId, sourceGeneration: { client: "claude", sessionId, dev: 0, ino: 0, birthtimeMs: 0, unit: "bytes", watermark: 0, prefixProven: true } };
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger));
}
const at = (ms: number) => new Date(Date.now() - ms).toISOString();
const tool = (cwd: string, name: string, input: object, ms: number) => ({ type: "assistant", timestamp: at(ms), cwd, message: { role: "assistant", content: [{ type: "tool_use", id: `t${Math.random()}`, name, input }] } });

describe("a session's change runs through a flow", () => {
  test("every file the session wrote, by Edit or by Bash, is in the frozen commit; others' files and credentials stay out", async () => {
    freshState();
    const root = path.join(sandbox, "shared");
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    for (const [f, t] of Object.entries({ "src/api.ts": "export const api = 1;\n", "src/util.ts": "export const u = 1;\n", "src/page.tsx": "export const page = 1;\n", "src/both.ts": "export const both = 1;\n", "docs/notes.md": "# notes\n" })) write(root, f, t);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");

    // Session A: one Edit, then Bash for the rest.
    write(root, "src/api.ts", "export const api = 2;\n");
    write(root, "src/util.ts", "export const u = 2;\n");
    write(root, "src/new-helper.ts", "export const helper = 1;\n");
    write(root, "docs/notes.md", "# notes\n\nA line written by a heredoc.\n");
    write(root, "src/both.ts", "export const both = 2; // A\nexport const alsoB = 1; // B\n");
    write(root, ".env.local", "SECRET=sk-ant-REDACTEDREDACTEDREDACTEDREDACTED\n");
    // Session B: its own page, and a later line in the file A also changed.
    write(root, "src/page.tsx", "export const page = 2;\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [
      tool(root, "Edit", { file_path: path.join(root, "src/api.ts"), old_string: "1", new_string: "2" }, 90_000),
      tool(root, "Bash", { command: `cd ${root}/src && sed -i '' 's/u = 1/u = 2/' util.ts` }, 80_000),
      tool(root, "Bash", { command: `cat > src/new-helper.ts <<'EOF'\nexport const helper = 1;\nEOF` }, 70_000),
      tool(root, "Bash", { command: `cd ${root} && python3 - <<'EOF'\np='docs/notes.md'\nopen(p,'a').write('A line written by a heredoc.')\nEOF` }, 60_000),
      tool(root, "Edit", { file_path: path.join(root, "src/both.ts"), old_string: "1", new_string: "2" }, 50_000),
      tool(root, "Bash", { command: `printf 'SECRET=x' > .env.local` }, 45_000),
    ]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [
      tool(root, "Edit", { file_path: path.join(root, "src/page.tsx"), old_string: "1", new_string: "2" }, 40_000),
      tool(root, "Edit", { file_path: path.join(root, "src/both.ts"), old_string: "", new_string: "export const alsoB = 1;" }, 30_000),
    ]);
    const statusBefore = git(root, "status", "--porcelain");
    const headBefore = git(root, "rev-parse", "HEAD");

    const change = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/change-ct-1", worktree: "change-ct-1", title: "Speed up the api" });

    // All five of A's files, though B wrote both.ts last; B's page and the credential stay out.
    expect(change.paths).toEqual(["docs/notes.md", "src/api.ts", "src/both.ts", "src/new-helper.ts", "src/util.ts"]);
    expect(change.shared).toEqual([{ path: "src/both.ts", also: ["jx7bbbb"], why: "jx7aaaa's lines were changed again since" }]);
    expect(change.paths).not.toContain(".env.local");
    expect(change.session).toBe("jx7aaaa");

    // The commit holds exactly that content, on its own branch, on top of HEAD (no remote, so nothing to replay onto).
    expect(git(root, "rev-parse", "codecast/change-ct-1")).toBe(change.tip);
    expect(git(root, "rev-parse", `${change.tip}^`)).toBe(headBefore);
    expect(change.base).toBe(headBefore);
    expect(change.behind).toBeUndefined();
    expect(git(root, "diff", "--name-only", headBefore, change.tip).split("\n").sort()).toEqual(change.paths);
    expect(git(root, "show", `${change.tip}:src/util.ts`)).toBe("export const u = 2;");
    expect(git(root, "show", `${change.tip}:docs/notes.md`)).toContain("A line written by a heredoc.");
    expect(git(root, "show", `${change.tip}:src/new-helper.ts`)).toBe("export const helper = 1;");
    expect(git(root, "show", `${change.tip}:src/page.tsx`)).toBe("export const page = 1;");
    expect(() => git(root, "cat-file", "-e", `${change.tip}:.env.local`)).toThrow();
    expect(git(root, "log", "-1", "--format=%s", change.tip)).toBe("feat(src): speed up the api");

    // Nothing in the shared tree moved.
    expect(git(root, "status", "--porcelain")).toBe(statusBefore);
    expect(git(root, "rev-parse", "HEAD")).toBe(headBefore);

    // The run starts on the change: its stations read $branch and $worktree from the run's files.
    const flow = parseWorkflowSource(`digraph change {
      start [shape=Mdiamond]
      look [label="Look", shape=parallelogram, script="git -C $project_path show --stat --format=%s $branch > $run_dir/seen.txt && echo diff_base=$diff_base >> $run_dir/seen.txt && echo $worktree >> $run_dir/seen.txt"]
      done [shape=Msquare]
      start -> look -> done
    }`);
    const runDir = lineRunDir(root, runSlug(flow, { task_id: "ct-1" }, "run"));
    writeFrozenChange(runDir, change);
    expect(frozenChangeContext(runDir)).toMatchObject({ branch: "codecast/change-ct-1", worktree: "change-ct-1", change_session: "jx7aaaa" });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      expect(await runWorkflow(flow, { cwd: root, taskId: "ct-1" })).toBe("completed");
    } finally {
      console.log = orig;
    }
    const seen = fs.readFileSync(path.join(runDir, "seen.txt"), "utf-8");
    expect(seen).toContain("feat(src): speed up the api");
    for (const p of change.paths) expect(seen).toContain(p);
    // A reviewer's diff starts where the change was cut: HEAD here, with no upstream.
    expect(seen).toContain(`diff_base=${headBefore}`);
    expect(seen.trim().endsWith("change-ct-1")).toBe(true);
  }, 60_000);

  test("an Edit recorded through a symlinked path still counts (/tmp is /private/tmp on macOS)", async () => {
    freshState();
    const real = path.join(sandbox, "real");
    fs.mkdirSync(path.join(real, "repo"), { recursive: true });
    fs.symlinkSync(real, path.join(sandbox, "link"));
    const root = path.join(real, "repo");
    const typed = path.join(sandbox, "link", "repo");
    git(root, "init", "-q", "-b", "main");
    write(root, "a.ts", "export const a = 1;\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    write(root, "a.ts", "export const a = 2;\n");
    transcript("sess-d", "jx7ddddddddddddddddddddddddddddd", [tool(typed, "Edit", { file_path: path.join(typed, "a.ts"), old_string: "1", new_string: "2" }, 10_000)]);
    const change = await freezeSessionChange(root, "jx7dddd", { branch: "codecast/link", worktree: "link" });
    expect(change.paths).toEqual(["a.ts"]);
  });

  test("a session with nothing changed here says so", async () => {
    freshState();
    const root = path.join(sandbox, "quiet");
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    write(root, "a.txt", "a\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    write(root, "a.txt", "b\n");
    transcript("sess-c", "jx7ccccccccccccccccccccccccccccc", [tool(root, "Edit", { file_path: path.join(root, "a.txt"), old_string: "a", new_string: "b" }, 10_000)]);
    const refused = freezeSessionChange(root, "jx7zzzz", { branch: "codecast/x", worktree: "x" });
    await expect(refused).rejects.toThrow(/No uncommitted change/);
    await expect(refused).rejects.toBeInstanceOf(NoSessionChange);
  });
});

describe("a named branch's fix comes back to the run", () => {
  // A run started over ssh on another machine (ct-98831): the session fixes the branch there and pushes it.
  test("a fix pushed from another machine moves the run's change; one committed here does too", async () => {
    const origin = path.join(sandbox, "origin.git");
    const here = path.join(sandbox, "here");
    const there = path.join(sandbox, "there");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "--quiet", origin, here], { env: { ...process.env, ...ENV } });
    write(here, "a.txt", "a\n");
    git(here, "add", "a.txt");
    git(here, "commit", "--quiet", "-m", "base");
    git(here, "push", "--quiet", "origin", "HEAD:main", "HEAD:refs/heads/feat");
    git(here, "fetch", "--quiet", "origin");
    git(here, "branch", "feat", "origin/feat");
    const worktree = path.join(sandbox, "run-wt");
    git(here, "worktree", "add", "--quiet", worktree, "feat");
    const base = git(here, "rev-parse", "feat");
    const runDir = path.join(sandbox, "run-dir");
    fs.mkdirSync(runDir, { recursive: true });
    writeFrozenChange(runDir, { source: "branch", session: "jx7aaaa", base, tip: base, remote_tip: base, branch: "feat", worktree: "run-wt", paths: [], shared: [], held: [] } as any);

    execFileSync("git", ["clone", "--quiet", "--branch", "feat", origin, there], { env: { ...process.env, ...ENV } });
    write(there, "a.txt", "fixed there\n");
    git(there, "commit", "--quiet", "-am", "fix there");
    git(there, "push", "--quiet", "origin", "feat");
    const pushed = git(there, "rev-parse", "HEAD");

    const away = await refreezeSessionChange(here, runDir, worktree);
    expect(away.moved).toBe(true);
    expect(away.change.tip).toBe(pushed);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(pushed);

    write(worktree, "a.txt", "fixed here\n");
    git(worktree, "commit", "--quiet", "-am", "fix here");
    const local = git(worktree, "rev-parse", "HEAD");
    const home = await refreezeSessionChange(here, runDir, worktree);
    expect(home.change.tip).toBe(local);

    // The session pushes it: origin now holds what the run froze, and nothing moved.
    git(worktree, "push", "--quiet", "origin", "feat");
    const still = await refreezeSessionChange(here, runDir, worktree);
    expect(still.moved).toBe(false);
    expect(still.change.tip).toBe(local);

    // The conflict fix: rebuilt there on an older base and force-pushed. Origin held all the run froze, so nothing
    // of it is replayed: the force-push replaces it.
    git(there, "fetch", "--quiet", "origin");
    git(there, "reset", "--quiet", "--hard", base);
    write(there, "a.txt", "rebased there\n");
    git(there, "commit", "--quiet", "-am", "fix rebased there");
    git(there, "push", "--quiet", "--force", "origin", "feat");
    const rebased = git(there, "rev-parse", "HEAD");
    const forced = await refreezeSessionChange(here, runDir, worktree);
    expect(forced.moved).toBe(true);
    expect(forced.change.tip).toBe(rebased);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(rebased);
  }, 180_000);

  // Rebased here before the run, while origin still holds the push from before it: that older copy is not a fix.
  test("a branch rebased here keeps its tip when origin holds the copy from before the rebase and nothing was fixed", async () => {
    const origin = path.join(sandbox, "origin-stale.git");
    const here = path.join(sandbox, "here-stale");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "--quiet", origin, here], { env: { ...process.env, ...ENV } });
    write(here, "a.txt", "v1\n");
    git(here, "add", "a.txt");
    git(here, "commit", "--quiet", "-m", "v1");
    git(here, "push", "--quiet", "origin", "HEAD:main", "HEAD:refs/heads/feat");
    const pushed = git(here, "rev-parse", "HEAD");
    write(here, "a.txt", "v2\n");
    git(here, "commit", "--quiet", "--amend", "-am", "v2");
    const amended = git(here, "rev-parse", "HEAD");
    git(here, "branch", "feat", amended);
    git(here, "fetch", "--quiet", "origin");
    const worktree = path.join(sandbox, "run-wt-stale");
    git(here, "worktree", "add", "--quiet", worktree, "feat");
    const runDir = path.join(sandbox, "run-dir-stale");
    fs.mkdirSync(runDir, { recursive: true });
    writeFrozenChange(runDir, { source: "branch", session: "jx7aaaa", base: amended, tip: amended, remote_tip: pushed, branch: "feat", worktree: "run-wt-stale", paths: [], shared: [], held: [] } as any);

    const again = await refreezeSessionChange(here, runDir, worktree);
    expect(again.moved).toBe(false);
    expect(again.change.tip).toBe(amended);
    expect(fs.readFileSync(path.join(worktree, "a.txt"), "utf-8")).toBe("v2\n");
  }, 180_000);

  // ct-101654 on Nov 26: the run's worktree, named per flow and task, still held the first run's -ledger branch when a
  // second run on the task brought -checks, and the refreeze stopped the run on the mismatch (ct-101845). Each run here
  // puts its change in the workspace as `cast flow run` does: acquire on the change's branch, then the earlier tree.
  test("each run on the task with a new branch gets the workspace on that branch, its record agreeing, and the old branch keeps its work", async () => {
    const here = path.join(sandbox, "here-reused");
    fs.mkdirSync(here);
    git(here, "init", "-q", "-b", "main");
    write(here, ".codecast/workspace.toml", "[setup]\ninstall = []\n");
    write(here, ".gitignore", ".codecast/worktrees/\n.codecast/workspaces/\n.codecast/logs/\n");
    write(here, "a.txt", "base\n");
    git(here, "add", "-A");
    git(here, "commit", "-qm", "base");
    const tips: Record<string, string> = {};
    for (const b of ["ledger", "checks", "model"]) {
      git(here, "switch", "-qc", `ct-1-${b}`, "main");
      write(here, `${b}.txt`, `${b}\n`);
      git(here, "add", "-A");
      git(here, "commit", "-qm", b);
      tips[b] = git(here, "rev-parse", "HEAD");
    }
    git(here, "switch", "-q", "main");
    const slug = "change-ct-1";
    freshState();
    const hands = { live: async () => [], stop: async () => {}, taskSessions: async (task: string) => (task === "ct-1" ? ["jx7hand0000"] : []) };
    const run = async (b: string) => {
      const earlier = readState(here, slug)?.path;
      await putChangeInWorktree(here, slug, earlier && fs.existsSync(earlier) ? earlier : null, { branch: `ct-1-${b}`, tip: tips[b] }, "ct-1", async () => {
        await acquireWorkspace(here, slug, { branch: `ct-1-${b}`, skipPool: true });
      }, hands);
      const tree = readState(here, slug)!.path;
      expect(readState(here, slug)!.branch).toBe(`ct-1-${b}`);
      expect(git(tree, "symbolic-ref", "--short", "HEAD")).toBe(`ct-1-${b}`);
      expect(git(tree, "rev-parse", "HEAD")).toBe(tips[b]);
      return tree;
    };

    // The first run leaves work it never committed.
    const first = await run("ledger");
    write(first, "ledger.txt", "ledger, unfinished\n");
    write(first, "notes.md", "left behind\n");
    transcript("hand-of-ct-1", "jx7hand0000", [
      tool(first, "Write", { file_path: path.join(first, "ledger.txt"), content: "ledger, unfinished\n" }, 2_000),
      tool(first, "Write", { file_path: path.join(first, "notes.md"), content: "left behind\n" }, 1_000),
    ]);
    const second = await run("checks");
    // The old branch only gained its leftovers, on top of where it was.
    expect(git(here, "rev-parse", "ct-1-ledger^")).toBe(tips.ledger);
    expect(git(here, "show", "ct-1-ledger:ledger.txt")).toBe("ledger, unfinished");
    expect(git(here, "show", "ct-1-ledger:notes.md")).toBe("left behind");
    expect(git(second, "status", "--porcelain")).toBe("");
    const third = await run("model");
    expect(git(here, "rev-parse", "ct-1-checks")).toBe(tips.checks);

    const runDir = path.join(sandbox, "run-dir-reused");
    writeFrozenChange(runDir, { source: "branch", session: "jx7aaaa", base: tips.model, tip: tips.model, branch: "ct-1-model", worktree: slug, paths: ["model.txt"], shared: [], held: [] });
    const refrozen = await refreezeSessionChange(here, runDir, third);
    expect(refrozen.moved).toBe(false);
    expect(refrozen.change.tip).toBe(tips.model);
  }, 120_000);
});

// ct-119251, Dec 26: a start committed all 2,442 files somebody had saved uncommitted in a task's worktree, on that
// worktree's own branch, and only then found the worktree on the host's never-touch list and refused.
describe("an earlier run's worktree on another branch, taken over by a new run", () => {
  const slug = "change-ct-1";
  const hands = { live: async () => [], stop: async () => {}, taskSessions: async () => ["jx7hand0000"] };

  /** A repo whose workspace for the task sits on `other`, holding one staged, one unstaged and one untracked file. */
  async function world(name: string) {
    freshState();
    const here = path.join(sandbox, name);
    fs.mkdirSync(here);
    git(here, "init", "-q", "-b", "main");
    write(here, ".codecast/workspace.toml", "[setup]\ninstall = []\n");
    write(here, ".gitignore", ".codecast/worktrees/\n.codecast/workspaces/\n.codecast/logs/\n");
    for (const f of ["a.txt", "b.txt"]) write(here, f, "base\n");
    git(here, "add", "-A");
    git(here, "commit", "-qm", "base");
    git(here, "branch", "other");
    git(here, "branch", "wanted");
    await acquireWorkspace(here, slug, { branch: "other", skipPool: true });
    const tree = readState(here, slug)!.path;
    write(tree, "a.txt", "staged\n");
    git(tree, "add", "a.txt");
    write(tree, "b.txt", "not staged\n");
    write(tree, "c.txt", "new\n");
    const index = git(tree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const seen = () => ({ refs: git(here, "for-each-ref"), index: fs.readFileSync(index).toString("base64"), status: execFileSync("git", ["-C", tree, "status", "--porcelain"], { encoding: "utf-8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }) });
    let acquired = 0;
    const takeOver = () => putChangeInWorktree(here, slug, tree, { branch: "wanted", tip: git(here, "rev-parse", "wanted") }, "ct-1", async () => { acquired++; await acquireWorkspace(here, slug, { branch: "wanted", skipPool: true }); }, hands);
    const check = () => checkEarlierTree(slug, tree, "wanted", [], "ct-1", here, hands);
    const wrote = (who: string, ...files: string[]) => transcript(`${name}-${who}`, who, files.map((f) => tool(tree, "Write", { file_path: path.join(tree, f), content: fs.readFileSync(path.join(tree, f), "utf-8") }, 1_000)));
    return { here, tree, seen, takeOver, check, wrote, acquired: () => acquired };
  }

  async function refuses(w: Awaited<ReturnType<typeof world>>, words: RegExp) {
    const before = w.seen();
    await expect(w.check()).rejects.toThrow(words);
    await expect(w.takeOver()).rejects.toThrow(words);
    expect(w.seen()).toEqual(before);
    expect(w.acquired()).toBe(0);
  }

  test("on the host's never-touch list it is refused with nothing committed, index included", async () => {
    const w = await world("held");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { paths: [{ path: w.tree, reason: "saved work" }] } }));
    await refuses(w, /never-touch list: saved work/);
  });

  test("files no session of the task wrote are refused by name, and nothing is committed", async () => {
    const w = await world("strangers");
    w.wrote("jx7hand0000", "a.txt");
    w.wrote("jx7else0000", "b.txt");
    await refuses(w, /b\.txt, c\.txt/);
  });

  test("a file another session wrote too is not the task's alone", async () => {
    const w = await world("both");
    w.wrote("jx7else0000", "b.txt");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    await refuses(w, /\(b\.txt\)/);
  });

  test("a release that fails puts the branch back, index and files as they were", async () => {
    const w = await world("fails");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    const before = w.seen();
    const lifecycle = await import("../workspace/lifecycle");
    const release = spyOn(lifecycle, "releaseWorkspace").mockImplementation(async () => { throw new Error("no room"); });
    try { await expect(w.takeOver()).rejects.toThrow("no room"); } finally { release.mockRestore(); }
    expect(w.seen()).toEqual(before);
  });

  test("the task's own leftovers are committed on that branch and the run gets its worktree", async () => {
    const w = await world("own");
    w.wrote("jx7hand0000", "a.txt", "b.txt", "c.txt");
    await w.check();
    await w.takeOver();
    expect(git(w.here, "show", "--name-only", "--format=%s", "other").split("\n").filter(Boolean)).toEqual(["Left uncommitted by an earlier run on ct-1", "a.txt", "b.txt", "c.txt"]);
    expect(git(readState(w.here, slug)!.path, "symbolic-ref", "--short", "HEAD")).toBe("wanted");
  });
});

// A shared checkout whose HEAD lags its upstream: the change is cut on HEAD,
// then replayed onto the freshly fetched upstream, so Check and Review test it
// on what it would land on. Only the branch ref moves.
describe("a session's change is cut on fresh upstream", () => {
  function lagging(name: string) {
    freshState();
    const dir = path.join(sandbox, name);
    const origin = path.join(dir, "origin.git");
    const seed = path.join(dir, "seed");
    const root = path.join(dir, "shared");
    fs.mkdirSync(seed, { recursive: true });
    git(dir, "init", "-q", "--bare", "-b", "main", origin);
    git(seed, "init", "-q", "-b", "main");
    write(seed, "a.ts", "export const a = 1;\n");
    write(seed, "b.ts", "export const b = 1;\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "base");
    git(seed, "push", "-q", origin, "main");
    git(dir, "clone", "-q", origin, root);
    // Upstream moves on without the shared checkout fetching it.
    const upstream = (file: string, text: string) => {
      write(seed, file, text);
      git(seed, "commit", "-qam", `upstream ${file}`);
      git(seed, "push", "-q", origin, "main");
      return git(origin, "rev-parse", "main");
    };
    // The session edits a.ts in the shared checkout.
    write(root, "a.ts", "export const a = 2;\n");
    transcript(`sess-${name}`, `jx7${name}`.padEnd(32, "0"), [tool(root, "Edit", { file_path: path.join(root, "a.ts"), old_string: "1", new_string: "2" }, 10_000)]);
    const shared = () => ({ head: git(root, "rev-parse", "HEAD"), status: git(root, "status", "--porcelain"), index: git(root, "ls-files", "-s"), a: fs.readFileSync(path.join(root, "a.ts"), "utf-8") });
    return { root, upstream, shared, session: `jx7${name}`.slice(0, 7) };
  }

  test("upstream changed another file: the branch sits on fresh upstream and holds both", async () => {
    const { root, upstream, shared, session } = lagging("upaa");
    const before = shared();

    // HEAD already holds upstream: the change sits on HEAD.
    const first = await freezeSessionChange(root, session, { branch: "codecast/fresh", worktree: "fresh" });
    expect(git(root, "rev-parse", `${first.tip}^`)).toBe(before.head);

    const fresh = upstream("b.ts", "export const b = 2;\n");
    const change = await freezeSessionChange(root, session, { branch: "codecast/fresh", worktree: "fresh" });
    expect(change.paths).toEqual(["a.ts"]);
    expect(git(root, "rev-parse", "codecast/fresh")).toBe(change.tip);
    expect(git(root, "rev-parse", `${change.tip}^`)).toBe(fresh);
    expect(change.base).toBe(fresh);
    expect(change.behind).toBeUndefined();
    expect(git(root, "show", `${change.tip}:a.ts`)).toBe("export const a = 2;");
    expect(git(root, "show", `${change.tip}:b.ts`)).toBe("export const b = 2;");
    expect(git(root, "diff", "--name-only", fresh, change.tip)).toBe("a.ts");
    // The local main lags, so a reviewer diffs from where the change was cut: from main it would show upstream's b.ts too.
    const runDir = path.join(root, ".git", "run-fresh");
    writeFrozenChange(runDir, change);
    expect(frozenChangeContext(runDir).diff_base).toBe(fresh);
    expect(git(root, "diff", "--name-only", `${frozenChangeContext(runDir).diff_base}...codecast/fresh`)).toBe("a.ts");
    expect(git(root, "diff", "--name-only", "main...codecast/fresh").split("\n").sort()).toEqual(["a.ts", "b.ts"]);
    // The fetch moved the remote-tracking ref, nothing else.
    expect(git(root, "rev-parse", "origin/main")).toBe(fresh);
    expect(shared()).toEqual(before);
  }, 180_000);

  test("a run with no frozen change diffs from the default branch", async () => {
    freshState();
    const root = path.join(sandbox, "plain");
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    write(root, "a.txt", "a\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const flow = parseWorkflowSource(`digraph plain {
      start [shape=Mdiamond]
      look [label="Look", shape=parallelogram, script="mkdir -p $run_dir && echo $diff_base > $run_dir/base.txt"]
      done [shape=Msquare]
      start -> look -> done
    }`);
    const runDir = lineRunDir(root, runSlug(flow, { task_id: "ct-2" }, "run"));
    const orig = console.log;
    console.log = () => {};
    try {
      expect(await runWorkflow(flow, { cwd: root, taskId: "ct-2" })).toBe("completed");
    } finally {
      console.log = orig;
    }
    expect(fs.readFileSync(path.join(runDir, "base.txt"), "utf-8").trim()).toBe("main");
  }, 180_000);

  test("upstream changed the same lines: the branch stays on HEAD and the conflict is recorded", async () => {
    const { root, upstream, shared, session } = lagging("upbb");
    const before = shared();
    const fresh = upstream("a.ts", "export const a = 3;\n");
    const change = await freezeSessionChange(root, session, { branch: "codecast/stale", worktree: "stale" });
    expect(git(root, "rev-parse", `${change.tip}^`)).toBe(before.head);
    expect(change.base).toBe(before.head);
    expect(change.behind).toMatchObject({ upstream: fresh, why: "conflict", conflicts: ["a.ts"] });
    expect(change.behind!.reason).toContain("a.ts");
    expect(behindWords(change)).toMatch(/conflicts with upstream \w+ in a\.ts/);
    expect(git(root, "show", `${change.tip}:a.ts`)).toBe("export const a = 2;");
    expect(shared()).toEqual(before);

    // The checkout's change is cut the same way.
    const pass = await freezeCheckoutChange(root, { branch: "codecast/stale-pass", worktree: "stale-pass" });
    expect(pass.base).toBe(before.head);
    expect(pass.behind).toMatchObject({ upstream: fresh, why: "conflict", conflicts: ["a.ts"] });
    expect(shared()).toEqual(before);
  }, 180_000);

  test("a merge commit in the checkout's own history cannot be replayed: the change stays on HEAD and says why", async () => {
    const { root, upstream, shared, session } = lagging("upcc");
    git(root, "checkout", "-qb", "side");
    write(root, "c.ts", "export const c = 1;\n");
    git(root, "add", "c.ts");
    git(root, "commit", "-qm", "side");
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    const before = shared();
    const fresh = upstream("b.ts", "export const b = 2;\n");
    const change = await freezeSessionChange(root, session, { branch: "codecast/merged", worktree: "merged" });
    expect(git(root, "rev-parse", `${change.tip}^`)).toBe(before.head);
    expect(change.behind).toMatchObject({ upstream: fresh, why: "unreplayable", conflicts: [] });
    expect(change.behind!.reason).toContain("merge commit");
    expect(behindWords(change)).toMatch(/could not be replayed onto upstream \w+ \(.*merge commit/);
    expect(shared()).toEqual(before);
  }, 180_000);

  test("a freeze told its preview just fetched does not fetch again", async () => {
    const { root, upstream, shared, session } = lagging("updd");
    const before = shared();
    const stale = git(root, "rev-parse", "origin/main");
    const fresh = upstream("b.ts", "export const b = 2;\n");
    const unfetched = await freezeSessionChange(root, session, { branch: "codecast/once", worktree: "once", fetched: true });
    expect(git(root, "rev-parse", "origin/main")).toBe(stale);
    expect(unfetched.base).toBe(before.head);
    const pass = await freezeCheckoutChange(root, { branch: "codecast/once-pass", worktree: "once-pass", fetched: true });
    expect(git(root, "rev-parse", "origin/main")).toBe(stale);
    expect(pass.base).toBe(before.head);
    // Left to itself, it fetches.
    const fetched = await freezeSessionChange(root, session, { branch: "codecast/once", worktree: "once" });
    expect(fetched.base).toBe(fresh);
  }, 180_000);

  test("a change upstream already holds is reported as landed, by the preview and by a refreeze", async () => {
    const { root, upstream, session } = lagging("upee");
    const change = await freezeSessionChange(root, session, { branch: "codecast/landed", worktree: "landed" });
    expect(change.landed).toBeUndefined();
    const runDir = path.join(root, ".git", "run-landed");
    writeFrozenChange(runDir, change);

    // Someone lands the same edit upstream.
    const fresh = upstream("a.ts", "export const a = 2;\n");
    expect((await previewSessionChange(root, session)).landed).toBe(fresh);
    expect((await previewCheckoutChange(root)).landed).toBe(fresh);
    const pass = await freezeCheckoutChange(root, { branch: "codecast/landed-pass", worktree: "landed-pass" });
    expect(pass.landed).toBe(fresh);
    expect(pass.tip).toBe(fresh);

    const { change: again } = await refreezeSessionChange(root, runDir, null);
    expect(again.landed).toBe(fresh);
    expect(again.tip).toBe(fresh);
    expect(readFrozenChange(runDir)?.landed).toBe(fresh);

    // The level sweep then pulls it in: the session has nothing uncommitted left, and the refreeze still reads landed.
    writeFrozenChange(runDir, change);
    git(root, "fetch", "-q", "origin");
    git(root, "reset", "-q", "--hard", "origin/main");
    await expect(previewSessionChange(root, session)).rejects.toBeInstanceOf(NoSessionChange);
    const { change: levelled, moved } = await refreezeSessionChange(root, runDir, null);
    expect(levelled.landed).toBe(fresh);
    expect(levelled.tip).toBe(change.tip);
    expect(moved).toBe(false);
  }, 180_000);

  test("a landed refreeze with nothing new in the run's worktree keeps the change as it was; landed only once upstream holds what the worktree carried (ct-99118)", async () => {
    const { root, upstream, session } = lagging("upff");
    const runDir = path.join(root, ".git", "run-landed-carry");
    writeFrozenChange(runDir, await freezeSessionChange(root, session, { branch: "codecast/landed-carry", worktree: "landed-carry" }));
    const tree = path.join(sandbox, "upff-wt");
    git(root, "worktree", "add", "--quiet", tree, "codecast/landed-carry");
    await snapshotRunTree(tree, runDir);
    write(tree, "b.ts", "export const b = 'from the worktree';\n");
    const carried = (await refreezeSessionChange(root, runDir, tree)).change;
    expect(carried.carried).toEqual(["b.ts"]);
    const level = () => { git(root, "fetch", "-q", "origin"); git(root, "reset", "-q", "--hard", "origin/main"); };

    // Upstream lands the session's a.ts and the checkout levels with it, but upstream lacks the worktree's b.ts.
    upstream("a.ts", "export const a = 2;\n");
    level();
    await snapshotRunTree(tree, runDir);
    const kept = await refreezeSessionChange(root, runDir, tree);
    expect(kept.change.landed).toBeUndefined();
    expect(kept.change.tip).toBe(carried.tip);
    expect(kept.moved).toBe(false);

    // Once upstream holds b.ts too, the change has landed, as it was.
    const all = upstream("b.ts", "export const b = 'from the worktree';\n");
    level();
    await snapshotRunTree(tree, runDir);
    const landed = await refreezeSessionChange(root, runDir, tree);
    expect(landed.change.landed).toBe(all);
    expect(landed.change.tip).toBe(carried.tip);
    expect(landed.change.carried).toEqual(["b.ts"]);
  }, 180_000);
});

// Two sessions in one file (ct-98915): the Quick run on a fix carried another session's unfinished lines in
// tasks.ts and workflow_runs.ts, and its reviewer sent it back for them.
describe("a file two sessions changed", () => {
  const BASE = "one\ntwo\nthree\nfour\n";
  const failed = (id: string, ms: number) => ({ type: "user", timestamp: at(ms), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "String to replace not found" }] } });
  function world(): string {
    freshState();
    const root = path.join(sandbox, `two-${worlds}`);
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    write(root, "src/shared.ts", BASE);
    write(root, "src/other.ts", "x\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    return root;
  }

  test("each session's change holds only its own lines, and a failed edit is no part of it", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n");
    const missed = { ...tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "nope", new_string: "x" }, 95_000), message: { role: "assistant", content: [{ type: "tool_use", id: "miss-1", name: "Edit", input: { file_path: path.join(root, "src/shared.ts"), old_string: "nope", new_string: "x" } }] } };
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [missed, failed("miss-1", 94_000), tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "MultiEdit", { file_path: path.join(root, "src/shared.ts"), edits: [{ old_string: "four", new_string: "FOUR" }] }, 50_000)]);
    const statusBefore = git(root, "status", "--porcelain");

    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout one" });
    expect(a.paths).toEqual(["src/shared.ts"]);
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE\ntwo\nthree\nfour");

    const b = await freezeSessionChange(root, "jx7bbbb", { branch: "codecast/b", worktree: "b", title: "Shout four" });
    expect(b.shared).toEqual([]);
    expect(git(root, "show", `${b.tip}:src/shared.ts`)).toBe("one\ntwo\nthree\nFOUR");

    expect(git(root, "status", "--porcelain")).toBe(statusBefore);
    expect(fs.readFileSync(path.join(root, "src/shared.ts"), "utf-8")).toBe("ONE\ntwo\nthree\nFOUR\n");
  });

  test("a file the session also wrote through the shell goes in whole, named as shared", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE\nTWO\nthree\nFOUR\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [
      tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000),
      tool(root, "Bash", { command: `sed -i 's/two/TWO/' src/shared.ts` }, 80_000),
    ]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared).toEqual([{ path: "src/shared.ts", also: ["jx7bbbb"], why: "jx7aaaa's edits do not replay: a shell command wrote it" }]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE\nTWO\nthree\nFOUR");
  });

  test("lines the other session changed again on top of this session's go in whole", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE!\ntwo\nthree\nfour\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "ONE", new_string: "ONE!" }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared).toEqual([{ path: "src/shared.ts", also: ["jx7bbbb"], why: "jx7aaaa's lines were changed again since" }]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE!\ntwo\nthree\nfour");
  });

  // The reviewer's case: a commit after the session's first edit changed another line of the file. Replayed from
  // that commit alone the first edit is lost; replayed from the commit before it, both of the session's lines are its.
  test("a line of the session's own from before the file's last commit is still in its cut", async () => {
    const root = world();
    const lines = (...up: number[]) => Array.from({ length: 14 }, (_, i) => (up.includes(i + 1) ? `LINE${i + 1}` : `line${i + 1}`)).join("\n") + "\n";
    write(root, "src/shared.ts", lines());
    git(root, "commit", "-qam", "fourteen lines");
    write(root, "src/shared.ts", lines(14));
    const halfHour = new Date(Date.now() - 1_800_000).toISOString();
    execFileSync("git", ["-C", root, "commit", "-qam", "line 14 only"], { env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: halfHour, GIT_COMMITTER_DATE: halfHour } });
    write(root, "src/shared.ts", lines(1, 5, 10, 14));
    const edit = (from: string, to: string, ms: number) => tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: from, new_string: to }, ms);
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [edit("line1\n", "LINE1\n", 2_400_000), edit("line5\n", "LINE5\n", 600_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [edit("line10\n", "LINE10\n", 1_200_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe(lines(1, 5, 14).trimEnd());
  });

  // jx71y4z wrote a test file through the shell while jx7azn0 edited it, and jx7azn0's ship took both, whole (Dec 13).
  test("lines another session wrote through the shell stay out of this session's cut", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Bash", { command: `sed -i '' 's/four/FOUR/' ${root}/src/shared.ts` }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.paths).toEqual(["src/shared.ts"]);
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE\ntwo\nthree\nfour");
    expect(fs.readFileSync(path.join(root, "src/shared.ts"), "utf-8")).toBe("ONE\ntwo\nthree\nFOUR\n");
  });

  // Another session's change landed on the file after this session's edit (its commit is newer than the edit), and the
  // file fell out of this session's change while its line sat uncommitted in the checkout (Dec 13, seven files).
  test("a file another change landed on after this session's edit is still this session's, with only its lines", async () => {
    const root = world();
    write(root, "src/shared.ts", "one\ntwo\nthree\nFOUR\n");
    const tenMin = new Date(Date.now() - 600_000).toISOString();
    execFileSync("git", ["-C", root, "commit", "-qam", "b lands four"], { env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: tenMin, GIT_COMMITTER_DATE: tenMin } });
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 1_200_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 900_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.paths).toEqual(["src/shared.ts"]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE\ntwo\nthree\nFOUR");
    // Beside a line no replay explains it cannot be cut: held with why, never dropped unsaid as daemon.ts was (ct-112387).
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n// formatted\n");
    const held = await previewSessionChange(root, "jx7aaaa", null, { fetch: false });
    expect([held.paths, held.held.map((h) => [h.path, h.why.includes("it holds lines no session's edits account for")])]).toEqual([[], [["src/shared.ts", true]]]);
  });

  // The snooze session's lines in prioritiesList.ts predated another change's landing, so the freeze neither saw it
  // as a writer nor kept its lines out (Dec 13).
  test("another session's uncommitted lines from before the file's last commit stay out", async () => {
    const root = world();
    write(root, "src/shared.ts", "one\nTWO\nthree\nfour\n");
    const tenMin = new Date(Date.now() - 600_000).toISOString();
    execFileSync("git", ["-C", root, "commit", "-qam", "c lands two"], { env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: tenMin, GIT_COMMITTER_DATE: tenMin } });
    write(root, "src/shared.ts", "ONE\nTWO\nthree\nFOUR\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 60_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 1_200_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE\nTWO\nthree\nfour");
  });

  test("a line no session's edits explain (a formatter's) keeps the file whole", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n// formatted\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared.map((x) => x.path)).toEqual(["src/shared.ts"]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toContain("// formatted");
  });

  test("a session's own failed last edit does not keep the file whole", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n");
    const miss = { type: "assistant", timestamp: at(60_000), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", id: "miss-2", name: "Edit", input: { file_path: path.join(root, "src/shared.ts"), old_string: "nope", new_string: "x" } }] } };
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000), miss, failed("miss-2", 59_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:src/shared.ts`)).toBe("ONE\ntwo\nthree\nfour");
  });

  test("a file that is not UTF-8 goes in whole, its bytes as they are", async () => {
    const root = world();
    fs.writeFileSync(path.join(root, "src/shared.ts"), Buffer.concat([Buffer.from("one\ncaf"), Buffer.from([0xe9]), Buffer.from("\nthree\nfour\n")]));
    git(root, "commit", "-qam", "latin-1");
    const edited = Buffer.concat([Buffer.from("ONE\ncaf"), Buffer.from([0xe9]), Buffer.from("\nthree\nFOUR\n")]);
    fs.writeFileSync(path.join(root, "src/shared.ts"), edited);
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    expect(a.shared).toEqual([{ path: "src/shared.ts", also: ["jx7bbbb"], why: "it is not UTF-8 text" }]);
    expect(execFileSync("git", ["-C", root, "show", `${a.tip}:src/shared.ts`])).toEqual(edited);
  });

  test("a subject whose cut file landed has no other work, though the checkout still holds the other session's lines", async () => {
    const root = world();
    write(root, "src/shared.ts", "ONE\ntwo\nthree\nFOUR\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "one", new_string: "ONE" }, 90_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [tool(root, "Edit", { file_path: path.join(root, "src/shared.ts"), old_string: "four", new_string: "FOUR" }, 50_000)]);
    const a = await freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "Shout" });
    const { subjectOtherWork } = await import("./subjectPark");
    expect(await subjectOtherWork(root, { conversationId: "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", shortId: "jx7aaaa" }, a.tip, "HEAD")).toBeNull();
  });
});

// Writers replayed from before the file's last commit (ownLines.ts replayWriter): an edit a commit already carries must
// not apply twice, and a session's own uncommitted line must never be left to another writer. Found by review.
describe("a file two sessions changed across commits", () => {
  const BASE = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";
  const F = "src/shared.ts";
  const MIN = 60_000;
  function world(): string {
    freshState();
    const root = path.join(sandbox, `across-${worlds}`);
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    write(root, F, BASE);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    return root;
  }
  const commitAt = (root: string, ms: number, msg: string) => {
    const d = new Date(Date.now() - ms).toISOString();
    execFileSync("git", ["-C", root, "commit", "-qam", msg], { env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d } });
  };
  const ed = (root: string, o: string, n: string, ms: number) => tool(root, "Edit", { file_path: path.join(root, F), old_string: o, new_string: n }, ms);
  const sh = (root: string, cmd: string, ms: number) => tool(root, "Bash", { command: cmd }, ms);
  const freeze = (root: string) => freezeSessionChange(root, "jx7aaaa", { branch: "codecast/a", worktree: "a", title: "t" });

  test("a line the session inserted and already shipped is not inserted twice", async () => {
    const root = world();
    write(root, F, BASE.replace("one\n", "one\nA1\n"));
    commitAt(root, 40 * MIN, "A ships A1");
    write(root, F, BASE.replace("one\n", "one\nA1\n").replace("three", "THREE").replace("six", "SIX"));
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [ed(root, "one\n", "one\nA1\n", 50 * MIN), ed(root, "three", "THREE", 5 * MIN)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [ed(root, "six", "SIX", 3 * MIN)]);
    const a = await freeze(root);
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:${F}`)).toBe(BASE.replace("one\n", "one\nA1\n").replace("three", "THREE").trimEnd());
  });

  test("another writer's shipped insertion does not cost the cut", async () => {
    const root = world();
    write(root, F, BASE.replace("one\n", "one\nB1\n"));
    commitAt(root, 40 * MIN, "B ships B1");
    write(root, F, BASE.replace("one\n", "one\nB1\n").replace("three", "THREE").replace("six", "SIX"));
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [ed(root, "three", "THREE", 5 * MIN)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [ed(root, "one\n", "one\nB1\n", 50 * MIN), ed(root, "six", "SIX", 3 * MIN)]);
    const a = await freeze(root);
    expect(a.shared).toEqual([]);
    expect(git(root, "show", `${a.tip}:${F}`)).not.toContain("SIX");
  });

  test("a writer whose lines are all committed does not make the file shared", async () => {
    const root = world();
    write(root, F, BASE.replace("one\n", "one\nB1\n"));
    commitAt(root, 40 * MIN, "B ships B1");
    write(root, F, BASE.replace("one\n", "one\nB1\n").replace("three", "THREE"));
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [ed(root, "three", "THREE", 5 * MIN)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [ed(root, "one\n", "one\nB1\n", 50 * MIN)]);
    const a = await freeze(root);
    expect(a.shared).toEqual([]);
  });

  for (const [name, first] of [["shell", "sed"], ["Write tool", "write"]] as const) {
    test(`the session's own ${name} write from before a commit keeps the file whole beside a writer no replay follows`, async () => {
      const root = world();
      write(root, F, BASE.replace("eight", "EIGHT"));
      commitAt(root, 40 * MIN, "C lands EIGHT");
      write(root, F, BASE.replace("eight", "EIGHT").replace("one", "ONE").replace("three", "THREE").replace("six", "SIX"));
      const early = first === "sed"
        ? sh(root, `sed -i '' 's/one/ONE/' ${root}/${F}`, 50 * MIN)
        : tool(root, "Write", { file_path: path.join(root, F), content: BASE.replace("one", "ONE") }, 50 * MIN);
      transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [early, ed(root, "three", "THREE", 10 * MIN)]);
      transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [sh(root, `sed -i '' 's/six/SIX/' ${root}/${F}`, 3 * MIN)]);
      const a = await freeze(root);
      expect(a.shared.map((x) => x.path)).toEqual([F]);
      expect(git(root, "show", `${a.tip}:${F}`)).toContain("ONE");
    });
  }

  // The deletion's old text held another session's uncommitted line, so it is missing from the committed file without
  // the deletion ever having been committed.
  test("the session's deletion across another session's uncommitted line keeps the file whole", async () => {
    const root = world();
    write(root, F, BASE.replace("eight", "EIGHT"));
    commitAt(root, 30 * MIN, "C lands EIGHT");
    write(root, F, BASE.replace("eight", "EIGHT").replace("two\nthree\n", "").replace("seven", "SEVEN").replace("five", "FIVE"));
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [sh(root, `sed -i '' 's/two/two\\nBx/' ${root}/${F}`, 55 * MIN), sh(root, `sed -i '' 's/five/FIVE/' ${root}/${F}`, 3 * MIN)]);
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [ed(root, "two\nBx\nthree\n", "", 50 * MIN), ed(root, "seven", "SEVEN", 10 * MIN)]);
    const a = await freeze(root);
    expect(a.shared.map((x) => x.path)).toEqual([F]);
    expect(git(root, "show", `${a.tip}:${F}`)).not.toContain("three");
  });

  test("the session's edit from before the file's last three commits is still in its cut", async () => {
    const root = world();
    let cur = BASE;
    for (const [w, m] of [["five", 40], ["seven", 30], ["eight", 20]] as const) {
      cur = cur.replace(w, w.toUpperCase());
      write(root, F, cur);
      commitAt(root, m * MIN, `C lands ${w}`);
    }
    write(root, F, cur.replace("one", "ONE").replace("three", "THREE").replace("six", "SIX"));
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [ed(root, "one", "ONE", 50 * MIN), ed(root, "three", "THREE", 10 * MIN)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [sh(root, `sed -i '' 's/six/SIX/' ${root}/${F}`, 3 * MIN)]);
    const a = await freeze(root);
    const out = git(root, "show", `${a.tip}:${F}`);
    expect(out).toContain("ONE");
    expect(out).toContain("THREE");
    expect(out).not.toContain("SIX");
  });
});
