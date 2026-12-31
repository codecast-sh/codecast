/** `cast spawn --cloud` on a host that cannot be readied exits 1, alone or piped with pipefail. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const processEntry = path.join(import.meta.dir, "main.ts");
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-cloud-exit-"));
  fs.mkdirSync(path.join(home, ".codecast"));
  fs.writeFileSync(path.join(home, ".codecast", "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: "http://127.0.0.1:9", auto_update: false }));
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

test("a cloud host that is not ready is a failed command", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), NO_COLOR: "1", CODECAST_NO_AUTOSTART: "1" };
  for (const key of Object.keys(env)) if (/^(CLAUDE_CODE_|CODECAST_(SESSION|CONVERSATION|MANAGED))/.test(key)) delete env[key];
  const run = (script: string) => spawnSync("bash", ["-c", script, "x", process.execPath, processEntry], { cwd: home, env, encoding: "utf8", timeout: 60_000 });
  const command = '"$1" "$2" spawn --cloud i-none -- "task"';
  const alone = run(command);
  expect(alone.stderr).toContain("Cloud host not ready");
  expect(alone.status).toBe(1);
  expect(run(`set -o pipefail; ${command} 2>&1 | tail -5`).status).toBe(1);
}, 60_000);
