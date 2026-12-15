// A deploy step runs the files of the commit it sends (deployAtCommit.ts). A checkout whose HEAD does not hold that
// commit on the default branch runs the step from a clean worktree at it: dp-5517 ran main's deploy.sh in a checkout
// 287 commits behind, where the ci-verdict.sh it calls did not exist yet, and dp-3789 ran a behind checkout's own send
// script, which refused while a release was in flight where main's waits.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stepCheckout } from "./deployAtCommit";
import { deployProfileFor, runDeployStep } from "./lineDeploy";
import { stopSteps } from "./workflow/mergeScratch";
import { pollUntil } from "./test-helpers/pollUntil";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: os.tmpdir() };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: ENV, encoding: "utf8" }).trim();
const write = (root: string, rel: string, text: string, mode = 0o644) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text, { mode }); };

const TARGETS = (run: string) => `[[target]]\nname = "cli"\nrun = "${run}"\npolicy = "release"\n`;
// The commit's send calls a helper only that commit has, as main's deploy.sh calls ci-verdict.sh.
// It says which directory a `cast` command in it would read: CODECAST_CWD when it inherits one, else its own.
const NEW_SEND = '#!/bin/bash\n. scripts/ci-verdict.sh\necho "new send from $0 for $1 at $CAST_DEPLOY_SHA, verdict $VERDICT, in $PWD, cast reads ${CODECAST_CWD:-its own directory}"\n';
const T = { timeout: 180_000 };
let dir = "", checkout = "", other = "", old = "", landed = "";
beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-deploy-at-")));
  checkout = path.join(dir, "checkout");
  fs.mkdirSync(checkout);
  git(checkout, "init", "-q", "-b", "main");
  write(checkout, "scripts/send.sh", "#!/bin/bash\necho \"old send from $0 for $1\"\nexit 1\n", 0o755);
  write(checkout, "notes.md", "notes\n");
  write(checkout, ".codecast/deploy.toml", TARGETS("scripts/send.sh"));
  // As a real repository has it: codecast's worktrees, and the trash a released one waits in, are not the checkout's.
  write(checkout, ".gitignore", ".codecast/*\n!.codecast/deploy.toml\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-qm", "base");
  old = git(checkout, "rev-parse", "HEAD");
  // main moves on elsewhere; the checkout fetches it but stays where it is (others' edits keep it from levelling).
  other = path.join(dir, "other");
  git(dir, "clone", "-q", checkout, other);
  git(checkout, "remote", "add", "origin", other);
  write(other, "scripts/send.sh", NEW_SEND, 0o755);
  write(other, "scripts/ci-verdict.sh", "VERDICT=green\n");
  write(other, ".codecast/deploy.toml", TARGETS("scripts/send.sh $sha"));
  git(other, "add", "-A");
  git(other, "commit", "-qm", "send reads CI's verdict");
  landed = git(other, "rev-parse", "HEAD");
  git(checkout, "fetch", "-q", "origin");
  // Another session's work in the shared checkout, which a deploy must neither run nor touch.
  write(checkout, "notes.md", "notes, edited by another session\n");
  write(checkout, "draft.txt", "a draft\n");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const row = (sha: string) => ({ short_id: "dp-9", status: "running", target: "cli", sha, started_by: { name: "t" } });
async function send(root: string, sha: string, extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  // The deploy runner names the directory it started from (daemon.ts sets it to the target's root); the step's command
  // must not inherit it.
  const was = process.env.CODECAST_CWD;
  process.env.CODECAST_CWD = root;
  try {
    const r = await runDeployStep({ step: "send", deploy: "dp-9", root, profile: { command: "scripts/send.sh $sha" }, read: async () => row(sha), post: async () => ({}), log: (l) => out.push(l), ...extra });
    return { ...r, out: out.join("") };
  } finally {
    if (was === undefined) delete process.env.CODECAST_CWD;
    else process.env.CODECAST_CWD = was;
  }
}
const status = (root: string) => git(root, "status", "--porcelain", "--untracked-files=all");
const leftOver = (root: string) => ({
  branches: git(root, "branch", "--list", "codecast/merge-scratch-*"),
  worktrees: git(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length,
});

describe("where a deploy step runs", () => {
  test("a checkout whose HEAD holds the commit on the default branch runs the step in place", async () => {
    // `old` is main's first commit, which the checkout's HEAD is.
    const at = await stepCheckout(checkout, old, "scripts/send.sh $sha");
    expect(at).toMatchObject({ cwd: checkout, said: null });
    expect("onChild" in at ? at.onChild : undefined).toBeUndefined();
  });

  test("a checkout behind the commit sends from a clean worktree at it: the commit's script and what it calls, the checkout untouched, the tree gone after", async () => {
    // dp-5517 on the Main Mac, in small.
    const before = status(checkout);
    const r = await send(checkout, landed);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`This checkout (at ${old.slice(0, 7)}) is behind ${landed.slice(0, 7)}: running from a clean worktree at ${landed.slice(0, 7)}.`);
    const line = r.out.split("\n").find((l) => l.startsWith("new send"))!;
    expect(line).toContain(`new send from scripts/send.sh for ${landed} at ${landed}, verdict green, in `);
    expect(line.endsWith(", cast reads its own directory")).toBe(true);
    const [, ran] = line.match(/ in (\S+), cast reads/)!;
    expect(ran.startsWith(path.join(checkout, ".codecast", "worktrees", "merge-scratch-"))).toBe(true);
    expect(fs.existsSync(ran)).toBe(false);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(old);
    expect(status(checkout)).toBe(before);
    expect(fs.readFileSync(path.join(checkout, "notes.md"), "utf8")).toBe("notes, edited by another session\n");
    expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 1 });
  }, T);

  test("a checkout at a commit the default branch lacks (a CI runner's tree left at a branch) also sends from a clean worktree", async () => {
    // Union's production target is published from its CI runner's worktree, which holds main's commit under the branch it tested.
    const runner = path.join(dir, "runner");
    git(checkout, "worktree", "add", "-q", "--detach", runner, landed);
    try {
      write(runner, "scripts/send.sh", "#!/bin/bash\necho branch send\n", 0o755);
      git(runner, "commit", "-qam", "a branch CI tested");
      const r = await send(runner, landed);
      expect(r.code).toBe(0);
      expect(r.out).toContain("holds commits the default branch does not have: running from a clean worktree at");
      expect(r.out).toContain("verdict green");
      expect(r.out).not.toContain("branch send");
      expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 2 });
    } finally {
      git(checkout, "worktree", "remove", "--force", runner);
    }
  }, T);

  test("a step that only follows the deploy (its CI, its run, its live reader) runs where it is, with no tree made", async () => {
    for (const command of ["cast line deploy await-live $deploy", "cast line deploy await-live $deploy --workflow deploy.yml", "cast line deploy ci", "cast line deploy follow --jobs gate"]) {
      expect(await stepCheckout(checkout, landed, command)).toEqual({ cwd: checkout, said: null, release: expect.any(Function) });
    }
    let ran: { cwd: string; castCwd?: string } | null = null;
    const r = await runDeployStep({ step: "live", deploy: "dp-9", root: checkout, profile: { live: "cast line deploy await-live $deploy" }, read: async () => row(landed), post: async () => ({}), log: () => {},
      exec: async (_cmd, env, cwd) => { ran = { cwd, castCwd: env.CODECAST_CWD }; return 0; } });
    expect(r.code).toBe(0);
    expect(ran!).toEqual({ cwd: checkout, castCwd: undefined });
    // A `cast` command that reads the repository's files is the repository's own command, run at the commit.
    const publish = await stepCheckout(checkout, landed, "cast flow publish line/land.cast", { tree: async () => { throw new Error("no tree here"); }, wait: () => {} });
    expect("error" in publish).toBe(true);
  });

  test("a commit origin lacks leaves the checkout's own files, and says so", async () => {
    const at = await stepCheckout(checkout, "e".repeat(40), "scripts/send.sh $sha");
    // No tree: the checkout's files are all there is.
    expect(at).toMatchObject({ cwd: checkout });
    expect("said" in at ? at.said : "").toContain("cannot fetch it from origin");
  });

  test("a tree that cannot be made fails the step after its tries, and runs nothing", async () => {
    // The checkout's files are not the commit's, so running them instead would be dp-5517 again.
    const logged: string[] = [];
    const refused = async () => { throw new Error("workspace 'x' has an operation in progress (pid 1)"); };
    const at = await stepCheckout(checkout, landed, "scripts/send.sh $sha", { tree: refused, wait: () => {}, log: (l) => logged.push(l) });
    const short = landed.slice(0, 7);
    expect(at).toEqual({ error: `This checkout (at ${old.slice(0, 7)}) is behind ${short}, and could not make a worktree at ${short} to run from after 3 tries: workspace 'x' has an operation in progress (pid 1)` });
    expect(logged).toEqual([1, 2].map((n) => `could not make a worktree at ${short} to run from (try ${n} of 3): workspace 'x' has an operation in progress (pid 1); trying again in 10s\n`));
    let ran = false;
    const r = await send(checkout, landed, { checkout: async () => at, exec: async () => { ran = true; return 0; } });
    expect(r).toMatchObject({ code: 1, note: (at as { error: string }).error });
    expect(ran).toBe(false);
  });

  test("a stop while the step runs in its tree ends the whole command, then the tree goes", async () => {
    // What a station's SIGTERM runs through acquiredTree's handler before it releases the tree.
    const out: string[] = [];
    const done = runDeployStep({ step: "send", deploy: "dp-9", root: checkout, profile: { command: 'sleep 60 & echo "child $! in $PWD"; wait' }, read: async () => row(landed), post: async () => ({}), log: (l) => out.push(l) });
    await pollUntil(() => /child \d+ in \S+/.test(out.join("")), "the step's command to start", { ms: 120_000, progress: () => out.join("").length });
    const [, pid, ran] = out.join("").match(/child (\d+) in (\S+)/)!;
    expect(fs.existsSync(ran)).toBe(true);
    expect(await stopSteps(10_000)).toBe(true);
    const r = await done;
    expect(r.code).not.toBe(0);
    expect(() => process.kill(Number(pid), 0)).toThrow();
    expect(fs.existsSync(ran)).toBe(false);
    expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 1 });
  }, T);
});

describe("the targets a deploy reads", () => {
  test("a deploy that names no commit yet reads the target as origin's head declares it", async () => {
    // The commit renamed nothing here, but its run line differs from the checkout's: origin's head is the authority.
    expect((await deployProfileFor({ target: "cli", action: "deploy", sha: null }, checkout)).profile?.command).toBe("scripts/send.sh $sha");
  });

  test("the send reads the target from the commit's deploy.toml and runs the commit's script", async () => {
    const { profile } = await deployProfileFor({ target: "cli", action: "deploy", sha: landed }, checkout);
    expect(profile?.command).toBe("scripts/send.sh $sha");
    expect((await deployProfileFor({ target: "cli", action: "deploy", sha: old }, checkout)).profile?.command).toBe("scripts/send.sh");
    const r = await send(checkout, landed, { profile });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`new send from scripts/send.sh for ${landed} at ${landed}, verdict green`);
  }, T);
});
