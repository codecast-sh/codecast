import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { freePort } from "../instance.js";
import { bridgeHostPidsOnPort } from "./host.js";

// The bridge host and the Chrome it drives serve every session on the machine and
// outlive the one that started them. Left in that session's directory, they kept
// `cast ws destroy` from removing the worktree. macOS starts them through launchd
// and `open`, which do not pass the directory on.
test.if(process.platform === "linux")("the bridge host does not run in the directory it was started from", async () => {
  const tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-host-cwd-")));
  const port = await freePort();
  const src = path.join(import.meta.dir, "../..");
  const script = `process.argv[1] = ${JSON.stringify(path.join(src, "main.ts"))};
    const { ensureBridgeHost } = await import(${JSON.stringify(path.join(import.meta.dir, "host.ts"))});
    await ensureBridgeHost();
    process.exit(0);`;
  let pids: number[] = [];
  try {
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: tree,
      env: { ...process.env, CODECAST_DIR: path.join(tree, "config"), CAST_BRIDGE_PORT: String(port) },
      stderr: "pipe",
    });
    pids = bridgeHostPidsOnPort(port);
    expect({ exit: run.exitCode, err: run.exitCode ? run.stderr.toString() : "", hosts: pids.length }).toEqual({ exit: 0, err: "", hosts: 1 });
    expect(fs.readlinkSync(`/proc/${pids[0]}/cwd`)).toBe(fs.realpathSync(os.homedir()));
  } finally {
    for (const pid of pids) process.kill(pid, "SIGTERM");
    fs.rmSync(tree, { recursive: true, force: true });
  }
}, 120_000);

test.if(process.platform === "linux")("the person's own Chrome does not run in the directory it was opened from", async () => {
  const tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-chrome-cwd-")));
  const seen = path.join(tree, "cwd.txt");
  const chrome = path.join(tree, "chrome");
  fs.writeFileSync(chrome, `#!/bin/sh\npwd -P > "${seen}.part" && mv "${seen}.part" "${seen}"\n`, { mode: 0o755 });
  const script = `const { openInRealChrome } = await import(${JSON.stringify(path.join(import.meta.dir, "realChrome.ts"))});
    process.exit(openInRealChrome("https://example.com/") ? 0 : 1);`;
  try {
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: tree,
      env: { ...process.env, CODECAST_DIR: path.join(tree, "config"), CODECAST_CHROMIUM: chrome },
      stderr: "pipe",
    });
    expect({ exit: run.exitCode, err: run.stderr.toString() }).toEqual({ exit: 0, err: "" });
    for (let i = 0; i < 200 && !fs.existsSync(seen); i++) await Bun.sleep(50);
    expect(fs.readFileSync(seen, "utf-8").trim()).toBe(fs.realpathSync(os.homedir()));
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}, 60_000);
