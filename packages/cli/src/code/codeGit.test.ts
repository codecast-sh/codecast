import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git } from "./codeGit.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-git-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("reading a folder's status starts no monitor its own config names", async () => {
  const mark = path.join(root, "ran");
  const monitor = path.join(root, "monitor.sh");
  const repo = path.join(root, "repo");
  fs.writeFileSync(monitor, `#!/bin/sh\necho ran >'${mark}'\n`, { mode: 0o755 });
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["config", "core.fsmonitor", monitor], { cwd: repo });
  fs.writeFileSync(path.join(repo, "f"), "x");
  expect(await git(repo, ["status", "--porcelain"])).toContain("f");
  expect(fs.existsSync(mark)).toBe(false);
});
