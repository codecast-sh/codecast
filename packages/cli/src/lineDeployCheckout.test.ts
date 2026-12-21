import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { publishedRoot } from "./pipeline.js";
import { startLineDeploy, type RunCast } from "./lineDeployRunner.js";

// ct-113171: dp-6357 was sent automatically to /home/ubuntu/src/codecast/.codecast/worktrees/flowcheck, the worktree a
// change run landed ct-112974 from. The run's Deploy republished the targets naming that worktree as where their
// deploys run, the worktree was destroyed after landing, and the send failed before its first step with "No checkout at
// ... on this machine". A send runs in the repository's main checkout, never a worktree that can be removed.

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A repository's main checkout and a worktree of it under .codecast/worktrees, as `cast ws acquire` makes one. */
function repoWithWorktree(): { main: string; worktree: string } {
  const main = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deploy-checkout-")));
  made.push(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = path.join(main, ".codecast", "worktrees", "flowcheck");
  git(main, "worktree", "add", "-q", "--detach", worktree);
  return { main, worktree };
}

const quiet = { siteUrl: "http://127.0.0.1:1", token: "t", log: () => {} };

describe("a deploy's checkout is the repository's main checkout (ct-113171)", () => {
  test("a send whose worktree is gone runs in the main checkout", async () => {
    const { main, worktree } = repoWithWorktree();
    git(main, "worktree", "remove", "--force", worktree);
    expect(fs.existsSync(worktree)).toBe(false);
    const calls: Array<{ argv: string[]; cwd: string; env: Record<string, string> }> = [];
    const runCast: RunCast = async (argv, o) => { calls.push({ argv, cwd: o.cwd, env: o.env }); return { code: 0, stderr: "" }; };
    expect(await startLineDeploy(JSON.stringify({ deploy: "dp-6357", root: worktree }), { ...quiet, runCast })).toEqual({ accepted: "dp-6357" });
    await Bun.sleep(0);
    expect(calls).toEqual([{ argv: ["line", "deploy", "run", "dp-6357"], cwd: main, env: { CODECAST_CWD: main } }]);
  });

  test("a send to a worktree that still exists runs in the main checkout too", async () => {
    const { main, worktree } = repoWithWorktree();
    const calls: string[] = [];
    await startLineDeploy(JSON.stringify({ deploy: "dp-1", root: worktree }), { ...quiet, runCast: async (_a, o) => { calls.push(o.cwd); return { code: 0, stderr: "" }; } });
    await Bun.sleep(0);
    expect(calls).toEqual([main]);
  });

  test("a path no repository on this machine holds is still refused", async () => {
    await expect(startLineDeploy(JSON.stringify({ deploy: "dp-2", root: "/nonexistent/ct113171/x" }), { ...quiet, runCast: async () => { throw new Error("must not run"); } })).rejects.toThrow("No checkout at /nonexistent/ct113171/x on this machine");
  });

  test("a change run's republish names the main checkout, not the run's worktree", () => {
    const { main, worktree } = repoWithWorktree();
    const before = process.env.CODECAST_PUBLISH_ROOT;
    try {
      process.env.CODECAST_PUBLISH_ROOT = worktree;
      expect(publishedRoot("/tmp/cast-republish-x")).toBe(main);
      delete process.env.CODECAST_PUBLISH_ROOT;
      expect(publishedRoot(worktree)).toBe(main);
      expect(publishedRoot(main)).toBe(main);
    } finally {
      if (before === undefined) delete process.env.CODECAST_PUBLISH_ROOT;
      else process.env.CODECAST_PUBLISH_ROOT = before;
    }
  });
});
