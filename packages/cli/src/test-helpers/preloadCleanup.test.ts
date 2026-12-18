import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "preload-cleanup-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// Two files, because --parallel loads the preload again for each file a worker takes.
const USES_BOTH = `
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
test("uses both", () => {
  expect(execFileSync("git", ["config", "--global", "user.name"], { env: { ...process.env }, encoding: "utf8" })).toBe("test\\n");
  appendFileSync(process.env.CODECAST_HARNESS_LEDGER!, "{}\\n");
});
`;

test.each([["one process", []], ["one worker for both files", ["--parallel=1"]], ["parallel workers", ["--parallel=2"]]])(
  "the preloaded helpers leave nothing in the temp directory: %s",
  (_how, flags) => {
    const cwd = fs.mkdtempSync(path.join(dir, "run-"));
    const tmp = path.join(cwd, "tmp");
    fs.mkdirSync(tmp);
    for (const name of ["a", "b"]) fs.writeFileSync(path.join(cwd, `${name}.test.ts`), USES_BOTH);
    const { GIT_CONFIG_GLOBAL: _git, CODECAST_HARNESS_LEDGER: _ledger, ...env } = process.env;
    const preloads = ["gitIdentity.ts", "sandboxHarnessLedger.ts"].flatMap((f) => ["--preload", path.join(import.meta.dir, f)]);
    const run = spawnSync(process.execPath, ["test", ...preloads, ...flags], { cwd, env: { ...env, TMPDIR: tmp }, encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toContain(" 2 pass");
    expect(run.status).toBe(0);
    expect(fs.readdirSync(tmp)).toEqual([]);
  },
  90_000,
);
