import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// `cast line deploy --target X --queue` outside a GitHub checkout sent
// repository: undefined and printed the server's validator error with exit 0.
test("deploy --target --queue outside a checkout names the missing repository and exits 1", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-queue-"));
  try {
    const run = Bun.spawnSync(["bun", path.join(import.meta.dir, "index.ts"), "line", "deploy", "--target", "production", "--queue"], {
      cwd: dir,
      env: { ...process.env, CODECAST_CWD: dir, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.stderr.toString()).toContain("No GitHub repository here");
    expect(run.exitCode).toBe(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
