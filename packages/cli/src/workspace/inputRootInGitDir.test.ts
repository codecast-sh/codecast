// Local CI makes its copy from a manifest kept beside the repository, inside .git (local_ci.sh, ct-120026), so that none of
// the checkout's env files are copied into it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace } from "./lifecycle";

// Each case runs many git commands, which take longer on a loaded machine.
setDefaultTimeout(60_000);

let root = "";
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

test("a copy made from a manifest inside .git holds no env file and is clean", async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "input-root-")));
  const git = (at: string, ...args: string[]) => {
    const r = spawnSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  git(root, "init", "-q", "-b", "main");
  const manifest = '[setup]\ncopy = [".env"]\ninstall = ["echo installed > node_modules.txt; command rm node_modules.txt"]\n';
  fs.mkdirSync(path.join(root, ".codecast"));
  fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), manifest);
  fs.writeFileSync(path.join(root, ".gitignore"), ".env\n.codecast/*\n!.codecast/workspace.toml\nCLAUDE.local.md\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  fs.writeFileSync(path.join(root, ".env"), "KEY=1");
  fs.writeFileSync(path.join(root, "CLAUDE.local.md"), "mine");
  const inputRoot = path.join(root, ".git/codecast/local-ci-scratch/copy.input");
  fs.mkdirSync(path.join(inputRoot, ".codecast"), { recursive: true });
  fs.writeFileSync(path.join(inputRoot, ".codecast/workspace.toml"), manifest);
  const { workspace, created } = await acquireWorkspace(root, "copy", { branch: "codecast/copy", noPorts: true, inputRoot });
  expect(created).toBe(true);
  expect(git(workspace.path, "status", "--porcelain", "--ignored")).toBe("!! .codecast/logs/");
});
