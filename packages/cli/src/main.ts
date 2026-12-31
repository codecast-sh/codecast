#!/usr/bin/env node
import "./bunIsolation.js";
import "./accessHeadersBoot.js";
// Process entry for `cast` / `codecast`: the compiled binary, dist, and
// from-source wrapper scripts all start here. Hot-path verbs run from
// fastPath.ts's small graph; everything else loads the full CLI. The dynamic
// import() is load-bearing: it keeps index.js lazy in the compiled bundle.
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";
import { spawnSync } from "./proc.js";
import { runFastPath } from "./fastPath.js";
import { installSyncStdio } from "./syncStdio.js";

// Before anything can touch process.stdout: a large write into a pipe must
// arrive whole (syncStdio.ts).
installSyncStdio();

let workerArgs: string[] = [];

/** The command runs after the server it talks to is chosen (serverSelectBoot.ts), which only a servers.json or `--server` makes a difference to. */
function start(): void {
  workerArgs = process.argv.slice(verbAt);
  // A prompt dry run (scripts/prompt-dry-run.ts) gives its agent an empty state
  // directory and answers every `cast` through a guard, which hands the real CLI
  // the real state directory back. Started with that empty directory, this CLI
  // was reached around the guard (an absolute path, a profile's PATH), so the
  // call goes to the guard too and the run stays in its world. The guard runs
  // with DRY_RUN_GUARD cleared, so there is never a second hop.
  const dryRunGuard = process.env.DRY_RUN_GUARD;
  if (dryRunGuard && process.env.CODECAST_DIR && process.env.CODECAST_DIR === process.env.DRY_RUN_EMPTY_CODECAST_DIR) {
    const guarded = spawnSync(dryRunGuard, workerArgs, { stdio: "inherit", env: { ...process.env, DRY_RUN_GUARD: "" } });
    process.exit(guarded.status ?? 1);
  } else if (workerArgs[0] === "_worker") {
    if (workerArgs[1] === "keychain-status") {
      import("./keychainStatus.js").then(m => process.exit(m.keychainStatusExitCode())).catch(() => process.exit(1));
      return;
    }
    import("./workers/runtime.js").then(({ runWorker }) => runWorker(workerArgs.length === 2 ? workerArgs[1] : "")).catch(() => {
      process.stderr.write("worker startup failed\n");
      process.exit(64);
    });
  } else if (process.env.CODECAST_WORKER === "1") {
    process.stderr.write("worker CLI recursion refused\n");
    process.exit(64);
  } else if (!runFastPath(process.argv)) {
    runInteractiveIfClamped().then((ran) => ran || import("./index.js")).catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  }
}

// The daemon, its watchdog and its workers are the machine, not a command for one server: a CODECAST_SERVER in their environment is dropped and never chooses (or refuses) anything.
const verb = process.argv[process.argv[2] === "--" ? 3 : 2];
const isMachineProcess = verb === "_daemon" || verb === "_watchdog" || verb === "_worker";
// The compiled binary runs itself again as `cast -- <verb> …` (selfExec.ts). Left there, the `--` makes commander read
// every option after it as a plain word and drop it without a sound (ct-122920). A machine process keeps its own argv,
// which its launcher must match and a daemon replacing itself repeats.
if (process.argv[2] === "--" && !isMachineProcess) process.argv.splice(2, 1);
const verbAt = process.argv[2] === "--" ? 3 : 2;
if (isMachineProcess) delete process.env.CODECAST_SERVER;
// A `cast` inside a session follows the server the session is pinned to, which only the ledger (session-servers.jsonl, LEDGER_FILE in servers/ledger.ts) knows.
const inSession = process.env.CODECAST_CONVERSATION_ID || process.env.CODECAST_SESSION_ID || process.env.CODECAST_MANAGED_SESSION;
const needsServerSelection = !isMachineProcess && (process.env.CODECAST_SERVER || process.argv.some((t) => t === "--server" || t.startsWith("--server=")) || fs.existsSync(path.join(defaultConfigDir(), "servers.json")) || (inSession && fs.existsSync(path.join(defaultConfigDir(), "session-servers.jsonl"))));
if (needsServerSelection) {
  import("./serverSelectBoot.js").then(start, (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else {
  start();
}

/**
 * Heavy cloud verbs started from an agent's shell re-run themselves at
 * Interactive priority (interactiveJob.ts), or they starve for tens of
 * minutes looking hung. A prompt given on stdin travels in a file.
 */
async function runInteractiveIfClamped(): Promise<boolean> {
  const { priorityClamped, runAsInteractiveJob, wantsInteractivePriority } = await import("./interactiveJob.js");
  if (!wantsInteractivePriority(workerArgs) || !priorityClamped()) return false;
  const { selfExecArgv } = await import("./selfExec.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  let stdin: string | undefined;
  if (!process.stdin.isTTY && workerArgs.includes("-")) {
    stdin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cast-stdin-")), "in");
    fs.writeFileSync(stdin, fs.readFileSync(0));
  }
  const code = await runAsInteractiveJob(selfExecArgv(...workerArgs), { stdin });
  if (stdin) fs.rmSync(path.dirname(stdin), { recursive: true, force: true });
  process.exit(code);
}
