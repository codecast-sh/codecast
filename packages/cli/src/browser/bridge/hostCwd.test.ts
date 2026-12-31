import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../../test-helpers/pollUntil.js";
import { freePort } from "../instance.js";
import { bridgeHostPidsOnPort } from "./host.js";

// The bridge host and the Chrome it drives serve every session on the machine and
// outlive the one that started them, and so do the ssh processes of a remote
// browser, the engine's daemon and the flight recorder. Left in that session's
// directory, they kept `cast ws destroy` from removing the worktree. macOS starts them through launchd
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
    await pollUntil(() => fs.existsSync(seen), "the stand-in Chrome to start", { ms: 10_000, every: 50 });
    expect(fs.readFileSync(seen, "utf-8").trim()).toBe(fs.realpathSync(os.homedir()));
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}, 60_000);

test("no ssh that lives as long as a remote browser holds the directory it was started from", async () => {
  const tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-ssh-cwd-")));
  const seen = path.join(tree, "seen");
  const bin = path.join(tree, "bin");
  fs.mkdirSync(seen);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh
case "$*" in
  *" -N "*) kind=tunnel ;;
  *" -n "*) kind=launch ;;
  *"uname -s"*) echo Linux; exit ;;
  *"codecast-port-blocks"*) echo single; exit ;;
  *) echo "Google Chrome 1"; exit ;;
esac
{ pwd -P; echo "$*"; } > "${seen}/$kind.part" && mv "${seen}/$kind.part" "${seen}/$kind"
`, { mode: 0o755 });
  const script = `const { startRemoteBrowser } = await import(${JSON.stringify(path.join(import.meta.dir, "../remote.ts"))});
    const cdp = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ Browser: "Chrome/1", webSocketDebuggerUrl: "ws://127.0.0.1/x" }) });
    await startRemoteBrowser({ address: "192.0.2.1", user: "u", keyPath: "/k", remoteBaseDir: "/w", homeDir: "/h" }, { localPort: cdp.port });
    process.exit(0);`;
  try {
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: tree,
      env: { ...process.env, CODECAST_DIR: path.join(tree, "config"), PATH: `${bin}:${process.env.PATH}` },
      stderr: "pipe",
    });
    expect({ exit: run.exitCode, err: run.stderr.toString() }).toEqual({ exit: 0, err: "" });
    for (const kind of ["launch", "tunnel"]) {
      const file = path.join(seen, kind);
      await pollUntil(() => fs.existsSync(file), `the ${kind} ssh to start`, { ms: 10_000, every: 50 });
      const [dir, args] = fs.readFileSync(file, "utf-8").split("\n");
      expect({ kind, dir }).toEqual({ kind, dir: fs.realpathSync(os.homedir()) });
      // The shared connection runs in the directory of whichever command opened it.
      expect(args).not.toMatch(/ControlMaster|ControlPath/);
    }
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}, 60_000);

test("the engine and the flight recorder do not run in the directory they were started from", async () => {
  const tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-engine-cwd-")));
  const standIn = (name: string) => {
    fs.writeFileSync(path.join(tree, name), `#!/bin/sh\ncat > /dev/null\n{ pwd -P; echo "$*"; } > "${tree}/${name}.part" && mv "${tree}/${name}.part" "${tree}/${name}.seen"\n`, { mode: 0o755 });
    return path.join(tree, name);
  };
  const script = `const { runEngine } = await import(${JSON.stringify(path.join(import.meta.dir, "../engine.ts"))});
    const { launchRecorder } = await import(${JSON.stringify(path.join(import.meta.dir, "../flightRecorder.ts"))});
    runEngine(["pdf", "page.pdf"], { cdp: "ws://127.0.0.1:1/x", session: "t" });
    process.argv[1] = ${JSON.stringify(standIn("cast"))};
    await launchRecorder({ sock: ${JSON.stringify(path.join(tree, "none.sock"))} }, ${JSON.stringify(path.join(tree, "log"))}).catch(() => {});
    process.exit(0);`;
  try {
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: tree,
      env: { ...process.env, CODECAST_DIR: path.join(tree, "config"), CAST_BROWSER_ENGINE: standIn("engine"), PATH: `${tree}:${process.env.PATH}` },
      stderr: "pipe",
    });
    expect({ exit: run.exitCode, err: run.stderr.toString() }).toEqual({ exit: 0, err: "" });
    const seen = (name: string) => fs.readFileSync(path.join(tree, `${name}.seen`), "utf-8").split("\n");
    const home = fs.realpathSync(os.homedir());
    expect({ engine: seen("engine")[0], recorder: seen("cast")[0] }).toEqual({ engine: home, recorder: home });
    expect(seen("engine")[1]).toStartWith(`pdf ${path.join(tree, "page.pdf")} `);
    expect(seen("cast")[1]).toBe("browser flight run");
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}, 60_000);
