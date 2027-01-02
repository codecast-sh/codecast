// A deploy step runs the files of the commit it sends (deployAtCommit.ts). A checkout whose HEAD does not hold that
// commit on the default branch runs the step from the target's kept worktree, moved to it: dp-5517 ran main's deploy.sh
// in a checkout 287 commits behind, where the ci-verdict.sh it calls did not exist yet, and dp-3789 ran a behind
// checkout's own send script, which refused while a release was in flight where main's waits. The tree is kept between
// deploys, so a send on a busy machine does not wait to make a checkout and an install (dp-5914 to dp-6201).
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as fetches from "./gitFetch";
import { hasCommit, keptTree, stepCheckout, warmKeptTrees } from "./deployAtCommit";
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
const kept = () => path.join(checkout, ".codecast", "worktrees", "deploy-cli");
const setUpAt = () => fs.readFileSync(path.join(checkout, ".git", "codecast", "deploy-cli.setup"), "utf8").trim();
const ranIn = (out: string) => out.split("\n").find((l) => l.startsWith("new send"))!.match(/ in (\S+), cast reads/)![1];
/** main moves on by one commit writing `files`, and the checkout fetches it. */
function land(files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) write(other, rel, text);
  git(other, "add", "-A");
  git(other, "commit", "-qm", `touch ${Object.keys(files).join(", ")}`);
  git(checkout, "fetch", "-q", "origin");
  return git(other, "rev-parse", "HEAD");
}

describe("where a deploy step runs", () => {
  test("a checkout whose HEAD holds the commit on the default branch runs the step in place", async () => {
    // `old` is main's first commit, which the checkout's HEAD is.
    const at = await stepCheckout(checkout, old, "scripts/send.sh $sha", { target: "cli" });
    expect(at).toMatchObject({ cwd: checkout, said: null });
    expect("onChild" in at ? at.onChild : undefined).toBeUndefined();
  });

  test("a checkout behind the commit sends from the target's tree at it: the commit's script and what it calls, the checkout untouched, the tree kept", async () => {
    // dp-5517 on the Main Mac, in small.
    const before = status(checkout);
    const r = await send(checkout, landed);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`This checkout (at ${old.slice(0, 7)}) is behind ${landed.slice(0, 7)}: running from deploy-cli, its worktree at ${landed.slice(0, 7)}.`);
    const line = r.out.split("\n").find((l) => l.startsWith("new send"))!;
    expect(line).toContain(`new send from scripts/send.sh for ${landed} at ${landed}, verdict green, in ${kept()}`);
    expect(line.endsWith(", cast reads its own directory")).toBe(true);
    expect(git(kept(), "rev-parse", "HEAD")).toBe(landed);
    expect(setUpAt()).toBe(landed);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(old);
    expect(status(checkout)).toBe(before);
    expect(fs.readFileSync(path.join(checkout, "notes.md"), "utf8")).toBe("notes, edited by another session\n");
    expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 2 });
  }, T);

  test("the next deploy moves the same tree to its commit, setting it up again only when a setup input changed", async () => {
    // What a step left in the tree is gone at the next one; ignored files (its env and install) stay.
    write(kept(), "scripts/send.sh", "#!/bin/bash\necho edited by a step\n", 0o755);
    write(kept(), "stray.txt", "left by a step\n");
    write(kept(), ".codecast/installed", "node_modules stand-in\n");
    const notes = land({ "notes.md": "notes on main\n" });
    const r = await send(checkout, notes);
    expect(r.code).toBe(0);
    expect(ranIn(r.out)).toBe(kept());
    expect(r.out).toContain(`verdict green`);
    expect(git(kept(), "rev-parse", "HEAD")).toBe(notes);
    expect(fs.existsSync(path.join(kept(), "stray.txt"))).toBe(false);
    expect(fs.existsSync(path.join(kept(), ".codecast", "installed"))).toBe(true);
    // notes.md is no setup input: the tree keeps the setup it had.
    expect(setUpAt()).toBe(landed);
    const lock = land({ "go.sum": "example.com/x v1.0.0 h1:abc=\n" });
    expect((await send(checkout, lock)).code).toBe(0);
    expect(setUpAt()).toBe(lock);
    expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 2 });
  }, T);

  test("a deploy's start reads the target's kept tree ahead of its steps, only when the checkout lacks the commit", async () => {
    expect(await warmKeptTrees(checkout, "cli", landed)).toEqual([kept()]);
    // A commit the checkout has not fetched yet is one its HEAD lacks.
    expect(await warmKeptTrees(checkout, "cli", "e".repeat(40))).toEqual([kept()]);
    expect(await warmKeptTrees(checkout, "cli", old)).toEqual([]);
    expect(await warmKeptTrees(checkout, "web", landed)).toEqual([]);
  }, T);

  test("each step copies the checkout's env files again, and a manifest that sets up differently makes the tree again", async () => {
    const read = (rel: string) => fs.readFileSync(path.join(kept(), rel), "utf8");
    const manifest = (install: string) => write(checkout, ".codecast/workspace.toml", `[setup]\ncopy = [".env.deploy"]\ninstall = ["echo ${install} >> .codecast/installs"]\n`);
    try {
      manifest("one");
      write(checkout, ".env.deploy", "KEY=old\n");
      expect((await send(checkout, landed)).code).toBe(0);
      expect([read(".env.deploy"), read(".codecast/installs")]).toEqual(["KEY=old\n", "one\n"]);
      // A rotated key reaches the next send; the install does not run again.
      write(checkout, ".env.deploy", "KEY=rotated\n");
      expect((await send(checkout, landed)).code).toBe(0);
      expect([read(".env.deploy"), read(".codecast/installs")]).toEqual(["KEY=rotated\n", "one\n"]);
      // A changed install command runs, in a tree made with the manifest that names it.
      manifest("two");
      expect((await send(checkout, landed)).code).toBe(0);
      expect(read(".codecast/installs")).toBe("two\n");
    } finally {
      fs.rmSync(path.join(checkout, ".codecast", "workspace.toml"), { force: true });
      fs.rmSync(path.join(checkout, ".env.deploy"), { force: true });
    }
  }, T);

  test("a tree that went from under the target is made again", async () => {
    git(checkout, "worktree", "remove", "--force", kept());
    const r = await send(checkout, landed);
    expect(r.code).toBe(0);
    expect(ranIn(r.out)).toBe(kept());
    expect(git(kept(), "rev-parse", "HEAD")).toBe(landed);
    expect(setUpAt()).toBe(landed);
  }, T);

  test("a checkout at a commit the default branch lacks (a CI runner's tree left at a branch) also sends from the target's tree", async () => {
    // Union's production target is published from its CI runner's worktree, which holds main's commit under the branch it tested.
    const runner = path.join(dir, "runner");
    git(checkout, "worktree", "add", "-q", "--detach", runner, landed);
    try {
      write(runner, "scripts/send.sh", "#!/bin/bash\necho branch send\n", 0o755);
      git(runner, "commit", "-qam", "a branch CI tested");
      const r = await send(runner, landed);
      expect(r.code).toBe(0);
      expect(r.out).toContain("holds commits the default branch does not have: running from deploy-cli, its worktree at");
      expect(r.out).toContain("verdict green");
      expect(r.out).not.toContain("branch send");
      expect(ranIn(r.out)).toBe(kept());
      expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 3 });
    } finally {
      git(checkout, "worktree", "remove", "--force", runner);
    }
  }, T);

  test("a step that only follows the deploy (its CI, its run, its live reader) runs where it is, with no tree made", async () => {
    for (const command of ["cast line deploy await-live $deploy", "cast line deploy await-live $deploy --workflow deploy.yml", "cast line deploy ci", "cast line deploy follow --jobs gate"]) {
      expect(await stepCheckout(checkout, landed, command, { target: "cli" })).toEqual({ cwd: checkout, said: null, release: expect.any(Function) });
    }
    let ran: { cwd: string; castCwd?: string } | null = null;
    const r = await runDeployStep({ step: "live", deploy: "dp-9", root: checkout, profile: { live: "cast line deploy await-live $deploy" }, read: async () => row(landed), post: async () => ({}), log: () => {},
      exec: async (_cmd, env, cwd) => { ran = { cwd, castCwd: env.CODECAST_CWD }; return 0; } });
    expect(r.code).toBe(0);
    expect(ran!).toEqual({ cwd: checkout, castCwd: undefined });
    // A `cast` command that reads the repository's files is the repository's own command, run at the commit.
    const publish = await stepCheckout(checkout, landed, "cast flow publish line/land.cast", { target: "cli", tree: async () => { throw new Error("no tree here"); }, wait: () => {} });
    expect("error" in publish).toBe(true);
  });

  test("a commit origin lacks leaves the checkout's own files, and says so", async () => {
    const at = await stepCheckout(checkout, "e".repeat(40), "scripts/send.sh $sha", { target: "cli" });
    // No tree: the checkout's files are all there is.
    expect(at).toMatchObject({ cwd: checkout });
    expect("said" in at ? at.said : "").toContain("cannot fetch it from origin");
  });

  test("a tree that cannot be made fails the step after its tries, and runs nothing", async () => {
    // The checkout's files are not the commit's, so running them instead would be dp-5517 again.
    const logged: string[] = [];
    const refused = async () => { throw new Error("workspace 'x' has an operation in progress (pid 1)"); };
    const at = await stepCheckout(checkout, landed, "scripts/send.sh $sha", { target: "cli", tree: refused, wait: () => {}, log: (l) => logged.push(l) });
    const short = landed.slice(0, 7);
    expect(at).toEqual({ error: `This checkout (at ${old.slice(0, 7)}) is behind ${short}, and could not make a worktree at ${short} to run from after 3 tries: workspace 'x' has an operation in progress (pid 1)` });
    expect(logged).toEqual([1, 2].map((n) => `could not make a worktree at ${short} to run from (try ${n} of 3): workspace 'x' has an operation in progress (pid 1); trying again in 10s\n`));
    let ran = false;
    const r = await send(checkout, landed, { checkout: async () => at, exec: async () => { ran = true; return 0; } });
    expect(r).toMatchObject({ code: 1, note: (at as { error: string }).error });
    expect(ran).toBe(false);
  });

  test("a stop while the step runs in the tree ends the whole command; the tree stays and the next step takes it", async () => {
    // What a station's SIGTERM runs through keptTree's handler before it lets the tree go.
    const out: string[] = [];
    const done = runDeployStep({ step: "send", deploy: "dp-9", root: checkout, profile: { command: 'sleep 60 & echo "child $! in $PWD"; wait' }, read: async () => row(landed), post: async () => ({}), log: (l) => out.push(l) });
    await pollUntil(() => /child \d+ in \S+/.test(out.join("")), "the step's command to start", { ms: 120_000, progress: () => out.join("").length });
    const [, pid, ran] = out.join("").match(/child (\d+) in (\S+)/)!;
    expect(ran).toBe(kept());
    expect(await stopSteps(10_000)).toBe(true);
    const r = await done;
    expect(r.code).not.toBe(0);
    expect(() => process.kill(Number(pid), 0)).toThrow();
    expect(fs.existsSync(ran)).toBe(true);
    expect((await send(checkout, landed)).code).toBe(0);
    expect(leftOver(checkout)).toEqual({ branches: "", worktrees: 2 });
  }, T);

  test("a kept tree that lost its .git link is made again, and the checkout around it keeps its edits and its branch", async () => {
    expect((await send(checkout, landed)).code).toBe(0);
    fs.rmSync(path.join(kept(), ".git"));
    const before = [git(checkout, "status", "--porcelain"), git(checkout, "symbolic-ref", "HEAD"), git(checkout, "rev-parse", "HEAD")];
    expect((await send(checkout, landed)).code).toBe(0);
    expect([git(checkout, "status", "--porcelain"), git(checkout, "symbolic-ref", "HEAD"), git(checkout, "rev-parse", "HEAD")]).toEqual(before);
    expect(fs.readFileSync(path.join(checkout, "notes.md"), "utf8")).toBe("notes, edited by another session\n");
    expect(fs.existsSync(path.join(checkout, "draft.txt"))).toBe(true);
    expect(git(kept(), "rev-parse", "--show-toplevel")).toBe(kept());
    expect(git(kept(), "rev-parse", "HEAD")).toBe(landed);
  }, T);

  test("one step at a time holds the tree: another waits for it", async () => {
    const first = await stepCheckout(checkout, landed, "scripts/send.sh $sha", { target: "cli" });
    if ("error" in first) throw new Error(first.error);
    let second: Awaited<ReturnType<typeof stepCheckout>> | null = null;
    const waiting = stepCheckout(checkout, landed, "scripts/send.sh $sha", { target: "cli" }).then((at) => { second = at; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(second).toBeNull();
    await first.release();
    await waiting;
    expect(second!).toMatchObject({ cwd: kept() });
    await (second! as { release: () => Promise<void> }).release();
  }, T);

  test("a step that finds the tree held for long takes one of its own, and a later one takes the first again", async () => {
    // The CLI's next cut, while the Mac's step for the one before it still waits for Linux to publish.
    const out: string[] = [];
    const take = async () => {
      const at = await stepCheckout(checkout, landed, "scripts/send.sh $sha", { target: "cli", tree: keptTree("cli", (l) => out.push(l), 200) });
      if ("error" in at) throw new Error(at.error);
      return at;
    };
    const first = await take();
    const second = await take();
    expect([first.cwd, second.cwd]).toEqual([kept(), `${kept()}-2`]);
    expect(git(second.cwd, "rev-parse", "HEAD")).toBe(landed);
    expect(out).toEqual(["Another deploy step is in deploy-cli, so this one takes deploy-cli-2."]);
    await first.release();
    const third = await take();
    expect(third.cwd).toBe(kept());
    await third.release();
    await second.release();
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

test("Send bounds a missing commit's silent origin and never starts publication", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "send-silent-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "--allow-empty", "-qm", "local");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120,
    fetch: () => new Promise<Response>(() => {}) });
  git(root, "remote", "add", "origin", String(server.url));
  const reports: any[] = [];
  let started = false, timer: ReturnType<typeof setTimeout> | undefined;
  const began = Date.now();
  const send = runDeployStep({ step: "send", deploy: "dp-9", root, profile: { command: "./send.sh" },
    read: async () => row("a".repeat(40)), post: async (_route, body) => { reports.push(structuredClone(body)); return {}; },
    log: () => {}, exec: async () => { started = true; return 0; } });
  try {
    const result = await Promise.race([send, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Send still waiting after 95s on a silent origin")), 95_000);
    })]);
    expect(Date.now() - began).toBeLessThan(95_000);
    expect(result.code).toBe(1);
    expect(result.note).toContain("device cannot fetch commit:");
    expect(result.note).toContain("origin");
    expect(started).toBe(false);
    expect(reports.some(body => body.sent)).toBe(false);
  } finally {
    clearTimeout(timer);
    server.stop(true);
    await send;
  }
}, 110_000);

// Scale only the caller's wait by 100: the old 90s becomes 900ms, the fetch
// limit becomes 12s. Real Git reads a local dumb-HTTP remote steadily for >900ms.
for (const mode of ["missing commit", "HEAD not yet on origin/main"]) {
  test(`a steady fetch outlasts the old caller limit: ${mode}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "send-steady-"));
    const source = path.join(root, "source"), checkout = path.join(root, "checkout"), remote = path.join(root, "remote.git");
    fs.mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    git(source, "commit", "--allow-empty", "-qm", "old");
    const old = git(source, "rev-parse", "HEAD");
    git(root, "clone", "-q", "--bare", source, remote);
    git(root, "clone", "-q", remote, checkout);
    git(source, "commit", "--allow-empty", "-qm", "new");
    const sha = git(source, "rev-parse", "HEAD");
    git(source, "push", "-q", remote, "main");
    git(remote, "update-server-info");
    if (mode !== "missing commit") {
      git(checkout, "fetch", "-q", remote);
      git(checkout, "checkout", "-q", "--detach", sha);
      git(checkout, "update-ref", "refs/remotes/origin/main", old);
    }
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(req) {
        const name = new URL(req.url).pathname.slice(1);
        if (name !== "info/refs") return new Response(Bun.file(path.join(remote, name)));
        const bytes = fs.readFileSync(path.join(remote, name));
        let offset = 0, timer: ReturnType<typeof setInterval>;
        return new Response(new ReadableStream({
          start(controller) {
            timer = setInterval(() => {
              controller.enqueue(bytes.subarray(offset, offset += 5));
              if (offset >= bytes.length) { clearInterval(timer); controller.close(); }
            }, 150);
          },
          cancel() { clearInterval(timer); },
        }), { headers: { "Content-Type": "text/plain" } });
      },
    });
    git(checkout, "remote", "set-url", "origin", String(server.url));
    const wait = fetches.waitAtMost, limits: number[] = [], pending: Promise<unknown>[] = [];
    const scaled = spyOn(fetches, "waitAtMost").mockImplementation((run, ms) => {
      limits.push(ms); pending.push(run); return wait(run, ms / 100);
    });
    const began = Date.now();
    try {
      if (mode === "missing commit") expect(await hasCommit(checkout, sha)).toBe(true);
      else {
        const at = await stepCheckout(checkout, sha, "./send.sh", { target: "cli", requireCommit: true,
          tree: async () => { throw new Error("the fetched HEAD needs no worktree"); }, wait: () => {} });
        expect(at).toMatchObject({ cwd: checkout });
      }
      expect(Date.now() - began).toBeGreaterThan(fetches.MAIN_WAIT_MS / 100);
      expect(limits).toEqual([fetches.FETCH_LIMIT_MS]);
    } finally {
      scaled.mockRestore();
      server.stop(true);
      await Promise.all(pending);
    }
  }, 20_000);
}

test("a missing commit is looked for on the default branch first, and on the others only when it is not there", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "send-branches-"));
  try {
    const source = path.join(root, "source"), checkout = path.join(root, "checkout");
    fs.mkdirSync(source);
    git(source, "init", "-q", "-b", "trunk");
    git(source, "commit", "--allow-empty", "-qm", "old");
    git(root, "clone", "-q", source, checkout);
    git(source, "commit", "--allow-empty", "-qm", "on trunk");
    const onTrunk = git(source, "rev-parse", "HEAD");
    git(source, "checkout", "-q", "-b", "side");
    git(source, "commit", "--allow-empty", "-qm", "on side");
    const onSide = git(source, "rev-parse", "HEAD");
    const branches = () => git(checkout, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/side");
    expect(await hasCommit(checkout, onTrunk)).toBe(true);
    expect(branches()).toBe("");
    expect(await hasCommit(checkout, onSide)).toBe(true);
    expect(branches()).toBe("origin/side");
    expect(await hasCommit(checkout, "e".repeat(40))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
